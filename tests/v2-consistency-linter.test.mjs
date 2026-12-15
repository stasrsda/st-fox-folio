import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runConsistencyLinter } from '../src/consistency-linter.js';
import { compileDynamicInjection, getOrRefreshStaticPrefix } from '../src/compiler.js';

function makeBaseLedger(overrides = {}) {
  return {
    schemaVersion: 2,
    lastArchivedFloor: 20,
    peers: {
      peer_alice: {
        id: 'peer_alice',
        name: '林雾',
        aliases: ['阿雾'],
        status: 'active',
        tier: 'core',
        currentLocationId: 'loc_tavern',
      },
      peer_bob: {
        id: 'peer_bob',
        name: '沈墨',
        aliases: ['老沈'],
        status: 'active',
        tier: 'major',
        currentLocationId: 'loc_dock',
      },
      peer_dead: {
        id: 'peer_dead',
        name: '陆沉舟',
        aliases: ['陆大人'],
        status: 'deceased',
        tier: 'major',
        currentLocationId: 'loc_grave',
      },
      peer_merged: {
        id: 'peer_merged',
        name: '已合并分身',
        status: 'merged',
        mergedInto: 'peer_alice',
      },
    },
    worldState: {
      sceneState: {
        location: '城南酒馆',
        presentPeers: ['peer_alice'],
        storyTime: '夜雨',
      },
      locations: [
        { id: 'loc_tavern', name: '城南酒馆' },
        { id: 'loc_dock', name: '北港码头' },
        { id: 'loc_grave', name: '城外荒冢' },
      ],
      items: [
        { id: 'item_sword', name: '青霜剑', status: 'destroyed', holder: 'user' },
        { id: 'item_key', name: '青铜钥匙', status: 'intact', holder: 'peer_bob' },
        { id: 'item_pouch', name: '赤狐香囊', status: 'intact', holder: 'user' },
        { id: 'item_fan', name: '折扇', status: 'intact', holder: 'peer_alice' },
      ],
    },
    threads: [
      {
        id: 'th_promise_old',
        type: 'promise',
        status: 'open',
        title: '归还玉佩',
        involvedPeers: ['peer_alice'],
        sourceFloor: 5,
      },
      {
        id: 'th_promise_recent',
        type: 'promise',
        status: 'open',
        title: '明天买桂花糕',
        involvedPeers: ['peer_alice'],
        sourceFloor: 18,
      },
      {
        id: 'th_promise_resolved',
        type: 'promise',
        status: 'resolved',
        title: '已完成的约定',
        involvedPeers: ['peer_alice'],
        sourceFloor: 1,
      },
    ],
    observations: [
      {
        id: 'obs_1',
        sourceFloor: 5,
        fact: '林雾在城南酒馆与你定下归还玉佩之约',
        knownBy: ['user', 'peer_alice'],
      },
    ],
    relations: [],
    ...overrides,
  };
}

describe('Deterministic <2ms Consistency Linter (v2.6 Task 3)', () => {
  it('1. detects deceased_mention when a deceased peer is mentioned or in presentPeers', () => {
    const ledger = makeBaseLedger();

    // Mentioned by name in latestUserText
    const byName = runConsistencyLinter({
      ledger,
      latestUserText: '我转头问陆沉舟今天怎么来了',
      currentFloor: 21,
    });
    const deadWarn = byName.find(w => w.kind === 'deceased_mention');
    assert.ok(deadWarn, 'expected deceased_mention warning on name mention');
    assert.equal(deadWarn.severity, 'high');
    assert.ok(deadWarn.message.includes('陆沉舟'));
    assert.ok(deadWarn.message.includes('已故'));
    assert.deepEqual(deadWarn.entityIds, ['peer_dead']);

    // Mentioned by alias
    const byAlias = runConsistencyLinter({
      ledger,
      latestUserText: '陆大人喝口茶吧',
      currentFloor: 21,
    });
    assert.ok(byAlias.some(w => w.kind === 'deceased_mention' && w.entityIds.includes('peer_dead')));

    // Present in presentPeers even with empty user text
    const ledgerWithDeadPresent = makeBaseLedger({
      worldState: {
        ...ledger.worldState,
        sceneState: {
          location: '城南酒馆',
          presentPeers: ['peer_alice', 'peer_dead'],
        },
      },
    });
    const byPresent = runConsistencyLinter({
      ledger: ledgerWithDeadPresent,
      latestUserText: '',
      currentFloor: 21,
    });
    assert.ok(byPresent.some(w => w.kind === 'deceased_mention' && w.entityIds.includes('peer_dead')));
  });

  it('2. detects location_mismatch for off-scene peer at different location, and ZERO false positives when present or at same location', () => {
    const ledger = makeBaseLedger();

    // Off-scene peer_bob is at 北港码头, current scene is 城南酒馆
    const mismatch = runConsistencyLinter({
      ledger,
      latestUserText: '我拍了拍沈墨的肩膀',
      currentFloor: 21,
    });
    const locWarn = mismatch.find(w => w.kind === 'location_mismatch');
    assert.ok(locWarn, 'expected location_mismatch warning');
    assert.equal(locWarn.severity, 'high');
    assert.ok(locWarn.message.includes('沈墨'));
    assert.ok(locWarn.message.includes('北港码头'));
    assert.ok(locWarn.message.includes('城南酒馆'));
    assert.deepEqual(locWarn.entityIds, ['peer_bob']);

    // ZERO false positive when peer is already in presentPeers (peer_alice)
    const presentMention = runConsistencyLinter({
      ledger,
      latestUserText: '我给林雾倒了一杯热茶',
      currentFloor: 21,
    });
    assert.equal(
      presentMention.filter(w => w.kind === 'location_mismatch').length,
      0,
      'must not flag location_mismatch for present peer',
    );

    // ZERO false positive when off-scene peer is at the SAME location
    const sameLocLedger = makeBaseLedger({
      peers: {
        ...ledger.peers,
        peer_bob: {
          ...ledger.peers.peer_bob,
          currentLocationId: 'loc_tavern',
        },
      },
    });
    const sameLoc = runConsistencyLinter({
      ledger: sameLocLedger,
      latestUserText: '我招手叫沈墨过来坐',
      currentFloor: 21,
    });
    assert.equal(
      sameLoc.filter(w => w.kind === 'location_mismatch').length,
      0,
      'must not flag location_mismatch when peer is at same location',
    );
  });

  it('3. detects item_holder_conflict for destroyed/lost items and off-scene held items, ZERO false positives for user or present peer items', () => {
    const ledger = makeBaseLedger();

    // Destroyed item
    const destroyed = runConsistencyLinter({
      ledger,
      latestUserText: '我拔出青霜剑迎敌',
      currentFloor: 21,
    });
    const swordWarn = destroyed.find(w => w.kind === 'item_holder_conflict');
    assert.ok(swordWarn, 'expected item_holder_conflict for destroyed item');
    assert.equal(swordWarn.severity, 'medium');
    assert.ok(swordWarn.message.includes('青霜剑'));
    assert.ok(swordWarn.message.includes('destroyed'));

    // Item held by off-scene peer (peer_bob)
    const offSceneItem = runConsistencyLinter({
      ledger,
      latestUserText: '我掏出青铜钥匙打开暗门',
      currentFloor: 21,
    });
    const keyWarn = offSceneItem.find(w => w.kind === 'item_holder_conflict');
    assert.ok(keyWarn, 'expected item_holder_conflict for off-scene holder');
    assert.equal(keyWarn.severity, 'medium');
    assert.ok(keyWarn.message.includes('青铜钥匙'));
    assert.ok(keyWarn.message.includes('沈墨'));

    // ZERO false positives for items held by 'user' or present peer (peer_alice)
    const cleanItems = runConsistencyLinter({
      ledger,
      latestUserText: '我摸了摸赤狐香囊，又看向林雾手里的折扇',
      currentFloor: 21,
    });
    assert.equal(
      cleanItems.filter(w => w.kind === 'item_holder_conflict').length,
      0,
      'must not flag items held by user or present peer',
    );
  });

  it('4. detects overdue_promise when a present peer has an unfulfilled promise >= 15 floors old', () => {
    const ledger = makeBaseLedger();

    // Floor 20: 20 - 5 = 15 >= 15 -> triggers for th_promise_old, NOT for th_promise_recent (20 - 18 = 2) or resolved
    const warnings = runConsistencyLinter({
      ledger,
      latestUserText: '我们聊聊近况',
      currentFloor: 20,
    });
    const promiseWarnings = warnings.filter(w => w.kind === 'overdue_promise');
    assert.equal(promiseWarnings.length, 1);
    assert.equal(promiseWarnings[0].severity, 'medium');
    assert.ok(promiseWarnings[0].message.includes('归还玉佩'));
    assert.ok(promiseWarnings[0].message.includes('#5楼'));

    // Floor 19: 19 - 5 = 14 < 15 -> should NOT trigger
    const tooEarly = runConsistencyLinter({
      ledger,
      latestUserText: '我们聊聊近况',
      currentFloor: 19,
    });
    assert.equal(tooEarly.filter(w => w.kind === 'overdue_promise').length, 0);
  });

  it('5. compileDynamicInjection renders 【防吃设定校验】 on warnings, emits nothing on clean scenes, respects enableConsistencyLinter: false, and keeps getOrRefreshStaticPrefix byte-identical', () => {
    const ledger = makeBaseLedger();

    const staticBefore = getOrRefreshStaticPrefix(ledger);

    // Trigger warnings in compileDynamicInjection
    const dynWithWarnings = compileDynamicInjection({
      ledger,
      latestUserText: '陆沉舟和沈墨拿着青霜剑走过来',
      currentChatLength: 22,
    });
    assert.ok(dynWithWarnings.consistencyWarningsCount >= 2);
    assert.ok(dynWithWarnings.text.includes('【防吃设定校验】'));
    // Must appear after Header and before Briefing (if briefing exists)
    const headerIdx = dynWithWarnings.text.indexOf('【当前场景与近期增量】');
    const linterIdx = dynWithWarnings.text.indexOf('【防吃设定校验】');
    const briefingIdx = dynWithWarnings.text.indexOf('【克制情绪与伏笔简报】');
    assert.ok(headerIdx >= 0 && linterIdx > headerIdx, 'linter section should appear after header');
    if (briefingIdx >= 0) {
      assert.ok(linterIdx < briefingIdx, 'linter section should appear before briefing');
    }

    // Respects enableConsistencyLinter: false
    const dynDisabled = compileDynamicInjection({
      ledger,
      latestUserText: '陆沉舟和沈墨拿着青霜剑走过来',
      currentChatLength: 22,
      options: { enableConsistencyLinter: false },
    });
    assert.equal(dynDisabled.consistencyWarningsCount, 0);
    assert.equal(dynDisabled.text.includes('【防吃设定校验】'), false);

    // Clean scene emits no linter section
    const cleanLedger = makeBaseLedger({ threads: [] });
    const dynClean = compileDynamicInjection({
      ledger: cleanLedger,
      latestUserText: '我和林雾在城南酒馆喝茶聊天',
      currentChatLength: 22,
    });
    assert.equal(dynClean.consistencyWarningsCount, 0);
    assert.equal(dynClean.text.includes('【防吃设定校验】'), false);

    // Static prefix remains byte-identical
    const staticAfter = getOrRefreshStaticPrefix(ledger);
    assert.equal(staticAfter.snapshot.text, staticBefore.snapshot.text);
  });

  it('6. handles empty/null ledger safely without throwing and runs in <15ms on a 500-peer / 500-item ledger', () => {
    // Null / malformed safety
    assert.deepEqual(runConsistencyLinter(), []);
    assert.deepEqual(runConsistencyLinter({ ledger: null, latestUserText: 'hello' }), []);
    assert.deepEqual(runConsistencyLinter({ ledger: { peers: null, worldState: null, threads: null }, latestUserText: null }), []);

    // 500-peer / 500-item benchmark
    const peers = {};
    const locations = [];
    const items = [];
    for (let i = 0; i < 500; i++) {
      const locId = `loc_${i}`;
      locations.push({ id: locId, name: `地点${i}` });
      peers[`peer_${i}`] = {
        id: `peer_${i}`,
        name: `角色名称${i}`,
        aliases: [`别名${i}`],
        status: i % 10 === 0 ? 'deceased' : 'active',
        currentLocationId: locId,
      };
      items.push({
        id: `item_${i}`,
        name: `神器道具${i}`,
        status: i % 20 === 0 ? 'lost' : 'intact',
        holder: `peer_${i}`,
      });
    }
    const bigLedger = {
      lastArchivedFloor: 100,
      peers,
      worldState: {
        sceneState: {
          location: '地点1',
          presentPeers: ['peer_1'],
        },
        locations,
        items,
      },
      threads: [],
    };

    const t0 = performance.now();
    const res = runConsistencyLinter({
      ledger: bigLedger,
      latestUserText: '我问角色名称10和角色名称499，神器道具400在哪里',
      currentFloor: 101,
      maxWarnings: 3,
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.length, 3);
    assert.equal(res[0].severity, 'high');
    assert.ok(elapsedMs < 15, `expected <15ms on 500-peer/500-item ledger, got ${elapsedMs.toFixed(2)}ms`);
  });

  it('7. excludes user from presentSet (no false-positive overdue_promise), handles runConsistencyLinter(null), and guards prototype keys on item.holder', () => {
    // runConsistencyLinter(null) must not throw TypeError
    assert.deepEqual(runConsistencyLinter(null), []);

    // Solo ['user'] scene with an old open promise involving ['user', 'peer_bob'] (peer_bob is off-scene)
    const soloLedger = makeBaseLedger({
      worldState: {
        ...makeBaseLedger().worldState,
        sceneState: {
          location: '城南酒馆',
          presentPeers: ['user'],
        },
        items: [
          { id: 'item_proto', name: '古铜镜', status: 'intact', holder: 'constructor' },
        ],
      },
      threads: [
        {
          id: 'th_user_bob_promise',
          type: 'promise',
          status: 'open',
          title: '给沈墨带信',
          involvedPeers: ['user', 'peer_bob'],
          sourceFloor: 2,
        },
      ],
    });

    const soloWarnings = runConsistencyLinter({
      ledger: soloLedger,
      latestUserText: '我独自在酒馆看着古铜镜',
      currentFloor: 30,
    });
    assert.equal(
      soloWarnings.filter(w => w.kind === 'overdue_promise').length,
      0,
      'solo ["user"] scene must not trigger false-positive overdue_promise for off-scene NPCs',
    );

    const protoWarn = soloWarnings.find(w => w.kind === 'item_holder_conflict' && w.entityIds.includes('item_proto'));
    assert.ok(protoWarn, 'expected item_holder_conflict for item held by off-scene holder "constructor"');
    assert.ok(
      protoWarn.message.includes('「constructor」'),
      `holder display name must fall back to rawHolder "constructor", not Object.prototype.constructor.name ("Object"), got: ${protoWarn.message}`,
    );
  });
});
