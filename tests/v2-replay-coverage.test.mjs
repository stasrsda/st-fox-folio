import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { computeLedgerContextPlan } from '../src/context-plan.js';
import {
  getOrRefreshStaticPrefix,
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
} from '../src/compiler.js';

describe('Offline Multi-Turn Coverage Replay & 200-Floor Scale Fixture (Task 4)', () => {
  it('60-turn default-config replay guarantees zero uncovered floors, non-empty static prefix, KV-cache reuse, and bounded @D1', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_replay_60', boundChatId: 'chat_replay_60' });
    const chat = [];
    const recentWindow = 12;
    const keepRecentVisibleFloors = 16;

    let rebuildCount = 0;
    let reuseCount = 0;
    let maxDynamicPostLines = 0;

    // Simulate 60 turns (each turn adds a user floor + AI floor; skipLatestFloor archives up to chat.length - 2)
    for (let turn = 0; turn < 60; turn++) {
      const floor = turn;
      chat.push({
        name: floor % 2 === 0 ? '苏婉' : '陆沉',
        is_user: floor % 2 === 1,
        mes: `第${floor}楼剧情：两人在和济堂商议账目与暗线进展。`,
      });

      // Turn 0 before any floor is archived caches an empty snapshot (exact fresh-chat Turn 1 sequence)
      if (floor >= 1) {
        const archiveFloor = floor - 1;
        applyObserverDelta(ledger, archiveFloor, {
          frame: 'present',
          peerSignals: archiveFloor === 0 ? [{ id: 'peer_su', name: '苏婉', tier: 'core', summary: '和济堂掌柜' }] : [],
          observations: [
            {
              id: `obs_replay_${archiveFloor}`,
              fact: `第${archiveFloor}楼事件：苏婉在账房核对第${archiveFloor}批药材出入清单。`,
              visibility: 'spoken',
              knownBy: ['user', 'peer_su'],
            },
          ],
        });
      }

      const plan = computeLedgerContextPlan(ledger, {
        chatLength: chat.length,
        recentWindow,
        autoHideArchivedFloors: true,
        keepRecentVisibleFloors,
      });

      assert.deepEqual(
        plan.uncoveredArchivedFloors,
        [],
        `Turn ${turn}: must have zero uncovered archived floors`,
      );

      const { snapshot, rebuilt } = getOrRefreshStaticPrefix(ledger, {
        budgetTokens: 18000,
        recentWindow,
        ...(plan.needsStaticRefresh ? { forceRefresh: true } : {}),
      });
      if (rebuilt) rebuildCount += 1;
      else reuseCount += 1;

      if (ledger.lastArchivedFloor >= 0) {
        assert.ok(snapshot.text.length > 0, `Turn ${turn}: static prefix must be non-empty once floor 0 archived`);
      }

      const dyn = compileDynamicInjection({
        ledger,
        latestUserText: chat[chat.length - 1].mes,
        currentChatLength: chat.length,
        mode: 'hybrid_subagent',
        options: {
          recentWindow,
          dynamicMinFloor: plan.dynamicMinFloor,
          enableRawFloorRecall: false,
          enableConsistencyLinter: false,
        },
      });

      const postLines = dyn.text.split('\n').filter(l => l.includes('[快照后新增|'));
      if (postLines.length > maxDynamicPostLines) maxDynamicPostLines = postLines.length;

      // Verify actual rendered prompt coverage for every archived floor 1..lastArchivedFloor
      for (let f = 1; f <= ledger.lastArchivedFloor; f++) {
        const inRawChat = f > plan.maxHideFloor;
        const inStatic = snapshot.text.includes(`#${f}楼`);
        const inDynamic = dyn.text.includes(`#${f}楼`);
        assert.ok(
          inRawChat || inStatic || inDynamic,
          `Turn ${turn}: archived floor #${f} vanished from raw chat, static prefix, AND @D1! (maxHide=${plan.maxHideFloor}, ckpt=${snapshot.checkpointFloor})`,
        );
      }
    }

    assert.ok(reuseCount > 0, `Expected KV-cache snapshot reuse across quiet turns, got reuseCount=${reuseCount}`);
    assert.ok(rebuildCount < 60, `Expected periodic refreshes rather than every-turn rebuild, got rebuildCount=${rebuildCount}`);
    assert.ok(maxDynamicPostLines <= 25, `Expected bounded @D1 postCheckpointObs lines, got max=${maxDynamicPostLines}`);
  });

  it('200-floor real-shape scale fixture (12 epochs, 150 threads, 117 peers, 80 active obs) preserves armed threads under 8000t budget', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_scale_200', boundChatId: 'chat_scale_200' });
    ledger.lastArchivedFloor = 203;

    for (let e = 1; e <= 12; e++) {
      ledger.epochs.push({
        id: `ep_${e}`,
        title: `第${e}章：风云变幻`,
        startFloor: (e - 1) * 15,
        endFloor: e * 15 - 1,
        summary: `第${e}阶段概括：主角与各方势力周旋并查明部分线索。`,
        keyTurns: [`转折${e}`],
        consequences: [`后果${e}`],
      });
    }

    for (let p = 1; p <= 117; p++) {
      ledger.peers[`peer_${p}`] = {
        id: `peer_${p}`,
        name: `人物${p}`,
        tier: p <= 10 ? 'core' : (p <= 40 ? 'recurring' : 'transient'),
        status: p <= 90 ? 'active' : 'dormant',
        lastSeenFloor: 200 - p,
        summary: `人物${p}的简要定位与背景。`,
      };
    }

    for (let i = 1; i <= 80; i++) {
      ledger.observations.push({
        id: `obs_scale_${i}`,
        sourceFloor: 100 + i,
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'peer_1'],
        fact: `第${100 + i}楼详细经过：众人在客栈中商讨粮草调配、城防布署与商路税银等繁杂事务。`,
        priority: 'normal',
        pinned: false,
        archived: false,
      });
    }

    for (let t = 1; t <= 150; t++) {
      ledger.threads.push({
        id: `th_${t}`,
        type: 'plot_mystery',
        title: t === 1 ? '【关键伏笔】锦衣卫暗桩身份曝光危机' : `支线线索_${t}`,
        detail: `线索${t}的推进情况`,
        status: t <= 5 ? 'armed' : (t <= 40 ? 'open' : 'resolved'),
        involvedPeers: ['user', 'peer_1'],
        knownBy: ['user', 'peer_1'],
      });
    }

    const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 8000, recentWindow: 12 });
    assert.ok(snap.tokenEstimate > 0 && snap.tokenEstimate <= 8000, `Expected (0, 8000]t, got ${snap.tokenEstimate}t`);
    assert.ok(snap.text.includes('锦衣卫暗桩身份曝光危机'), 'armed thread must survive in 200-floor scale fixture under 8000t budget');
  });
});
