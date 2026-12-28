import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { computeContextPlan, computeLedgerContextPlan } from '../src/context-plan.js';
import {
  getOrRefreshStaticPrefix,
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
} from '../src/compiler.js';
import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { createArcLedgerController } from '../index.js';
import { createStorageAdapter } from '../src/storage-adapter.js';

describe('computeContextPlan & Coverage Invariant', () => {
  it('forces static refresh when snapshot is empty but lastArchivedFloor >= 0 (Review Focus #1)', () => {
    const plan = computeContextPlan({
      chatLength: 4,
      lastArchivedFloor: 2,
      snapshot: { text: '', checkpointFloor: -1, tokenEstimate: 0 },
      recentWindow: 12,
      autoHideArchivedFloors: false,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 2,
      postCheckpointObsTokens: 120,
    });
    assert.equal(plan.needsStaticRefresh, true);
    assert.ok(plan.refreshReasons.includes('empty_snapshot'));
    assert.equal(plan.effectiveCheckpointFloor, 2);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('prevents auto-hide sliding-window black hole after 4+ turns (Review Focus #2)', () => {
    const plan = computeContextPlan({
      chatLength: 42,
      lastArchivedFloor: 40,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 32, tokenEstimate: 2000 },
      recentWindow: 12,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 8,
      postCheckpointObsTokens: 600,
    });
    // Desired hide cutoff is min(40, 41 - 16) = 25, which exceeds old staticObsCutoff (32 - 12 = 20)
    assert.equal(plan.needsStaticRefresh, true);
    assert.ok(plan.refreshReasons.includes('auto_hide_boundary'));
    assert.equal(plan.effectiveCheckpointFloor, 40);
    assert.equal(plan.staticObsCutoff, 28);
    assert.equal(plan.maxHideFloor, 25);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('clamps maxHideFloor <= staticObsCutoff when recentWindow > keepRecentVisibleFloors (Review Focus #3)', () => {
    const plan = computeContextPlan({
      chatLength: 60,
      lastArchivedFloor: 58,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 58, tokenEstimate: 3000 },
      recentWindow: 30,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 0,
      postCheckpointObsTokens: 0,
    });
    // staticObsCutoff = 58 - 30 = 28; naive hide would be 59 - 16 = 43 -> must clamp to 28
    assert.equal(plan.staticObsCutoff, 28);
    assert.equal(plan.maxHideFloor, 28);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('triggers static refresh when @D1 postCheckpointObs exceeds token or count cap (Review Focus #4)', () => {
    const plan = computeContextPlan({
      chatLength: 40,
      lastArchivedFloor: 38,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 20, tokenEstimate: 3000 },
      recentWindow: 12,
      autoHideArchivedFloors: false,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 10,
      postCheckpointObsTokens: 2600,
    });
    assert.equal(plan.needsStaticRefresh, true);
    assert.ok(plan.refreshReasons.includes('dynamic_post_checkpoint_cap'));
    assert.equal(plan.effectiveCheckpointFloor, 38);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('keeps staticPrefixSnapshot frozen (KV cache hit) when no threshold is breached', () => {
    const plan = computeContextPlan({
      chatLength: 36,
      lastArchivedFloor: 34,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 32, tokenEstimate: 3000 },
      recentWindow: 12,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 2,
      postCheckpointObsTokens: 180,
    });
    // Desired hide = min(34, 35 - 16) = 19 <= staticObsCutoff (32 - 12 = 20) -> no refresh needed!
    assert.equal(plan.needsStaticRefresh, false);
    assert.deepEqual(plan.refreshReasons, []);
    assert.equal(plan.effectiveCheckpointFloor, 32);
    assert.equal(plan.maxHideFloor, 19);
    assert.equal(plan.dynamicMinFloor, 33);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('computeLedgerContextPlan reads ledger state and guarantees zero uncovered floors', () => {
    const ledger = {
      lastArchivedFloor: 5,
      staticPrefixSnapshot: { text: '', checkpointFloor: -1, tokenEstimate: 0 },
      observations: [
        { id: 'o1', sourceFloor: 1, fact: '事实一', archived: false },
        { id: 'o2', sourceFloor: 4, fact: '事实二', archived: false },
      ],
    };
    const plan = computeLedgerContextPlan(ledger, { chatLength: 7, recentWindow: 12 });
    assert.equal(plan.needsStaticRefresh, true);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });
});

describe('Compiler Guardrails (Task 2)', () => {
  it('getOrRefreshStaticPrefix refuses to reuse an empty snapshot when ledger has content', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_empty_guard', boundChatId: 'chat_eg' });
    // Simulate Turn 1 caching an empty snapshot before any floor is archived
    const first = getOrRefreshStaticPrefix(ledger, { budgetTokens: 4000, recentWindow: 12 });
    assert.equal(first.snapshot.text, '');
    assert.equal(first.snapshot.checkpointFloor, -1);

    // Floor 0 archives
    applyObserverDelta(ledger, 0, {
      frame: 'present',
      peerSignals: [{ id: 'peer_su', name: '苏婉', tier: 'core', summary: '主角盟友' }],
      observations: [{ id: 'obs_0', fact: '苏婉在书房交出密信。', visibility: 'spoken', knownBy: ['user', 'peer_su'] }],
    });

    // Without forceRefresh, getOrRefreshStaticPrefix MUST rebuild instead of reusing ''
    const second = getOrRefreshStaticPrefix(ledger, { budgetTokens: 4000, recentWindow: 12 });
    assert.equal(second.rebuilt, true);
    assert.ok(second.snapshot.text.includes('苏婉'), 'rebuilt static prefix must contain archived peer');
    assert.equal(second.snapshot.checkpointFloor, 0);
  });

  it('compileStaticPrefixSnapshot preserves armed threads & enabled clocks ahead of mundane observations under tight budget (Review Focus #5)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_prio', boundChatId: 'chat_prio' });
    ledger.lastArchivedFloor = 60;
    for (let i = 1; i <= 35; i++) {
      ledger.observations.push({
        id: `obs_mundane_${i}`,
        sourceFloor: i,
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: `第${i}楼日常流水账：集市上人来人往买了些米面菜蔬并聊了些家常琐事。`,
        priority: 'normal',
        pinned: false,
        archived: false,
      });
    }
    ledger.threads.push({
      id: 'th_armed_secret',
      type: 'plot_mystery',
      title: '城西军械库走私案',
      detail: '必须在三日内查明幕后主使',
      status: 'armed',
      involvedPeers: ['user'],
      knownBy: ['user'],
    });
    ledger.worldState.clocks.push({
      id: 'clk_siege',
      name: '叛军夜袭倒计时',
      owner: '敌军',
      current: 3,
      max: 4,
      status: 'active',
      triggerEffect: '西门失守',
    });

    const snap = compileStaticPrefixSnapshot(ledger, {
      budgetTokens: 450,
      recentWindow: 12,
      progressClocksEnabled: true,
      progressClocksRevealActive: true,
    });
    assert.ok(snap.tokenEstimate <= 450, `tokenEstimate ${snap.tokenEstimate} must fit 450`);
    assert.ok(snap.text.includes('城西军械库走私案'), 'armed thread must survive ahead of mundane observations');
    assert.ok(snap.text.includes('叛军夜袭倒计时'), 'enabled active clock must survive ahead of mundane observations');
    assert.ok(!snap.text.includes('西门失守'), 'active clock triggerEffect must stay hidden even when revealActive is true');
  });

  it('compileDynamicInjection honors options.dynamicMinFloor and caps standalone postCheckpointObs lines', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_dyn_gap', boundChatId: 'chat_dyn' });
    ledger.lastArchivedFloor = 50;
    ledger.staticPrefixSnapshot = { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 40, tokenEstimate: 100 };
    for (let f = 35; f <= 50; f++) {
      ledger.observations.push({
        id: `obs_f_${f}`,
        sourceFloor: f,
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: `第${f}楼事件记录`,
        archived: false,
      });
    }

    // Bridge gap starting at floor 38 (below checkpointFloor 40) with cap of 5 lines
    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '继续',
      mode: 'hybrid_subagent',
      options: {
        dynamicMinFloor: 38,
        maxPostCheckpointLines: 5,
        enableRawFloorRecall: false,
        enableConsistencyLinter: false,
      },
    });
    const postLines = dyn.text.split('\n').filter(l => l.includes('[快照后新增|'));
    assert.equal(postLines.length, 5, 'standalone postCheckpointObs must be capped to maxPostCheckpointLines');
    assert.ok(postLines[postLines.length - 1].includes('#50楼'), 'cap must retain newest floors');

    // Verify dynamicMinFloor below checkpointFloor actually includes floor 38 when uncapped
    const dynFull = compileDynamicInjection({
      ledger,
      latestUserText: '继续',
      mode: 'hybrid_subagent',
      options: {
        dynamicMinFloor: 38,
        maxPostCheckpointLines: 40,
        enableRawFloorRecall: false,
        enableConsistencyLinter: false,
      },
    });
    assert.ok(dynFull.text.includes('#38楼'), 'dynamicMinFloor=38 must bridge floor 38 even though checkpointFloor=40');
    assert.ok(!dynFull.text.includes('#37楼'), 'floor 37 below dynamicMinFloor must not be included');
  });
});

describe('Host & Store ContextPlan Wiring (Task 3)', () => {
  it('applyObserverDelta invalidates staticPrefixSnapshot when a transient peer promotes to recurring', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_promo', boundChatId: 'chat_promo' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [{ id: 'peer_new', name: '张掌柜', tier: 'transient' }],
    });
    assert.equal(ledger.peers.peer_new.tier, 'transient');
    ledger.staticPrefixSnapshot = { text: '<arc_ledger_static>old</arc_ledger_static>', checkpointFloor: 1, tokenEstimate: 100 };

    // Second interaction promotes transient -> recurring
    applyObserverDelta(ledger, 2, {
      frame: 'present',
      peerSignals: [{ id: 'peer_new', name: '张掌柜' }],
    });
    assert.equal(ledger.peers.peer_new.tier, 'recurring');
    assert.equal(ledger.staticPrefixSnapshot, null, 'promotion must invalidate staticPrefixSnapshot');
  });

  it('onGenerateInterceptor enforces ContextPlan: refreshes empty snapshot and clamps auto-hide <= staticObsCutoff', async () => {
    const chat = Array.from({ length: 30 }, (_, i) => ({
      name: i % 2 === 0 ? '苏婉' : '陆沉',
      is_user: i % 2 === 1,
      mes: `第${i}楼剧情正文内容，记录了双方在药铺里的对话与行动。`,
    }));
    const prompts = new Map();
    const ctx = {
      chatId: 'chat_cp_wire',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '苏婉',
      maxContext: 32000,
      characters: [{ name: '苏婉', description: '药铺掌柜' }],
      extensionSettings: {},
      chatMetadata: {},
      chat,
      setExtensionPrompt(key, value, position, depth, scan, role) {
        prompts.set(key, { value, position, depth, scan, role });
      },
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });
    const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
    controller.updateSettings({
      readMode: 'pure_wide_prefix',
      autoArchiveEnabled: false,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      recentWindow: 20, // Deliberately > keepRecentVisibleFloors (Review Focus #3)
      rawFloorRecallEnabled: false,
    });
    await controller.onChatChanged();
    const ledger = controller.getActiveLedger();
    for (let f = 0; f <= 26; f++) {
      applyObserverDelta(ledger, f, {
        frame: 'present',
        peerSignals: f === 0 ? [{ id: 'peer_su', name: '苏婉', tier: 'core' }] : [],
        observations: [{ id: `obs_${f}`, fact: `第${f}楼事件`, visibility: 'spoken', knownBy: ['user', 'peer_su'] }],
      });
    }
    // Simulate frozen empty snapshot from Turn 1
    ledger.staticPrefixSnapshot = { text: '', checkpointFloor: -1, tokenEstimate: 0 };

    await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');

    const staticPrompt = prompts.get('arc_ledger_static')?.value || '';
    assert.ok(staticPrompt.includes('苏婉'), 'empty snapshot must be refreshed into non-empty static prefix');
    assert.equal(ledger.staticPrefixSnapshot.checkpointFloor, 26);

    // staticObsCutoff = 26 - 20 = 6. Naive hide would be min(26, 29 - 16) = 13.
    // ContextPlan must clamp hidden floors strictly to <= 6!
    const hiddenFloors = chat
      .map((m, idx) => (m.is_system && m.extra?.foxfolioAutoHidden ? idx : -1))
      .filter(idx => idx >= 0);
    assert.ok(hiddenFloors.length > 0, 'floors 1..6 should be hidden');
    assert.equal(Math.max(...hiddenFloors), 6, 'auto-hide must clamp to staticObsCutoff (6), never creating a black hole');
  });

  it('Review Fix #1 & #2: direct syncAutoHiddenFloors refreshes stale snapshot for non-normal fast path, and empty-by-window snapshots do not thrash KV cache', async () => {
    // Case A: floors 0..2 with recentWindow=12 legitimately produce empty static text -> must NOT rebuild on quiet turn
    const quietLedger = createEmptyLedger({ ledgerId: 'lg_quiet_empty', boundChatId: 'chat_qe' });
    applyObserverDelta(quietLedger, 0, {
      frame: 'present',
      observations: [{ id: 'obs_q0', fact: '开场无核心人物的普通观察', visibility: 'spoken', knownBy: ['user'] }],
    });
    const r1 = getOrRefreshStaticPrefix(quietLedger, { budgetTokens: 4000, recentWindow: 12 });
    assert.equal(r1.rebuilt, true);
    assert.equal(r1.snapshot.checkpointFloor, 0);
    // Quiet turn at same lastArchivedFloor=0 must reuse snapshot (rebuilt: false)
    const r2 = getOrRefreshStaticPrefix(quietLedger, { budgetTokens: 4000, recentWindow: 12 });
    assert.equal(r2.rebuilt, false);
    const quietPlan = computeLedgerContextPlan(quietLedger, { chatLength: 2, recentWindow: 12 });
    assert.equal(quietPlan.needsStaticRefresh, false);

    // Case B: direct syncAutoHiddenFloors + non-normal fast path ('swipe') never leaves floors 9..18 uncovered
    const chat = Array.from({ length: 35 }, (_, i) => ({
      name: i % 2 === 0 ? '苏婉' : '陆沉',
      is_user: i % 2 === 1,
      mes: `第${i}楼剧情`,
    }));
    const prompts = new Map();
    const ctx = {
      chatId: 'chat_fastpath_fix',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '苏婉',
      maxContext: 32000,
      characters: [{ name: '苏婉', description: '掌柜' }],
      extensionSettings: {},
      chatMetadata: {},
      chat,
      setExtensionPrompt(key, value) { prompts.set(key, value); },
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });
    const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
    controller.updateSettings({
      readMode: 'pure_wide_prefix',
      autoArchiveEnabled: false,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      recentWindow: 12,
      rawFloorRecallEnabled: false,
    });
    await controller.onChatChanged();
    const ledger = controller.getActiveLedger();
    for (let f = 0; f <= 30; f++) {
      applyObserverDelta(ledger, f, {
        frame: 'present',
        observations: [{ id: `obs_fp_${f}`, fact: `第${f}楼关键事件`, visibility: 'spoken', knownBy: ['user'] }],
      });
    }
    // Stale snapshot frozen at checkpointFloor 20 (oldStaticCutoff = 8)
    ledger.staticPrefixSnapshot = { text: '<arc_ledger_static>stale</arc_ledger_static>', checkpointFloor: 20, tokenEstimate: 100 };

    // User toggles/calls syncAutoHiddenFloors directly, then triggers non-normal 'swipe'
    controller.syncAutoHiddenFloors();
    await controller.onGenerateInterceptor(chat, 32000, () => {}, 'swipe');

    const staticText = prompts.get('arc_ledger_static') || '';
    const dynText = prompts.get('arc_ledger_dynamic') || '';
    assert.equal(ledger.staticPrefixSnapshot.checkpointFloor, 30, 'stale snapshot must be refreshed to match hidden cutoff');
    for (let f = 9; f <= 18; f++) {
      assert.ok(staticText.includes(`#${f}楼`) || dynText.includes(`#${f}楼`), `floor #${f} must remain covered after direct hide + swipe`);
    }
  });
});
