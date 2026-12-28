import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  applyReflectorUpdate,
  truncateFromFloor,
  setEntityFieldLock,
} from '../src/ledger-store.js';
import { compileStaticPrefixSnapshot, compileDynamicInjection } from '../src/compiler.js';
import { createReadTools } from '../src/read-tools.js';
import { extractStatDataFromMessage } from '../src/mvu-bridge.js';

const SECRET_TOKEN = '暗号紫狐713';

function makeBaseEpistemicLedger() {
  const ledger = createEmptyLedger({ boundChatId: 'ff_epistemic_test' });
  ledger.peers.amy = { id: 'amy', name: '艾琳', tier: 'core', status: 'active', sourceFloor: 0 };
  ledger.peers.bob = { id: 'bob', name: '鲍勃', tier: 'core', status: 'active', sourceFloor: 0 };
  ledger.worldState.sceneState.presentPeers = ['amy'];
  return ledger;
}

test('FF-001: @D1 post-checkpoint delta never leaks private_to_subset (any category or empty knownBy) to uninformed present NPC', () => {
  for (const category of ['secret', 'promise', 'event']) {
    const ledger = makeBaseEpistemicLedger();
    ledger.staticPrefixSnapshot = { text: '', checkpointFloor: 0, tokenEstimate: 0 };
    ledger.observations.push({
      id: `obs_priv_${category}`,
      sourceFloor: 1,
      frame: 'present',
      category,
      visibility: 'private_to_subset',
      knownBy: ['user', 'bob'],
      fact: `主角和鲍勃约定${SECRET_TOKEN}。`,
    });

    // Amy alone in scene: must NOT see the secret
    const amyDyn = compileDynamicInjection({
      ledger,
      latestUserText: '艾琳，今天天气不错。',
      currentChatLength: 2,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });
    assert.ok(
      !amyDyn.text.includes(SECRET_TOKEN),
      `FF-001 failed: Amy saw private_to_subset (${category}) in @D1`,
    );

    // Bob in scene: authorized to see it
    ledger.worldState.sceneState.presentPeers = ['bob'];
    const bobDyn = compileDynamicInjection({
      ledger,
      latestUserText: '鲍勃，按计划行事。',
      currentChatLength: 2,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });
    assert.ok(
      bobDyn.text.includes(SECRET_TOKEN),
      `FF-001 positive control failed: authorized Bob should see private_to_subset (${category}) in @D1`,
    );
  }

  // Empty knownBy on private_to_subset must NEVER leak by default
  const emptyKbLedger = makeBaseEpistemicLedger();
  emptyKbLedger.staticPrefixSnapshot = { text: '', checkpointFloor: 0, tokenEstimate: 0 };
  emptyKbLedger.observations.push({
    id: 'obs_priv_empty_kb',
    sourceFloor: 1,
    frame: 'present',
    category: 'secret',
    visibility: 'private_to_subset',
    knownBy: [],
    fact: `未知归属私密：${SECRET_TOKEN}`,
  });
  const emptyRes = compileDynamicInjection({
    ledger: emptyKbLedger,
    latestUserText: '你好。',
    currentChatLength: 2,
    mode: 'pure_wide_prefix',
    options: { recentWindow: 12 },
  });
  assert.ok(!emptyRes.text.includes(SECRET_TOKEN), 'FF-001 failed: empty knownBy private_to_subset leaked into @D1');
});

test('FF-002: shared static @D0 excludes ALL private_to_subset observations regardless of category or pinned', () => {
  for (const category of ['promise', 'event', 'secret']) {
    for (const pinned of [true, false]) {
      const ledger = makeBaseEpistemicLedger();
      ledger.observations.push({
        id: `obs_${category}_${pinned}`,
        sourceFloor: 1,
        frame: 'present',
        category,
        visibility: 'private_to_subset',
        pinned,
        knownBy: ['user', 'bob'],
        fact: `私密约定：${SECRET_TOKEN}`,
      });
      const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, currentChatLength: 25 });
      assert.ok(
        !snap.text.includes(SECRET_TOKEN),
        `FF-002 failed: private_to_subset (category=${category}, pinned=${pinned}) leaked into shared @D0`,
      );
    }
  }
});

test('FF-003: read_raw_floors enforces perspective isolation for inner_only & unauthorized private_to_subset floors (cleaned=true & cleaned=false)', async () => {
  const ledger = makeBaseEpistemicLedger();
  ledger.observations.push(
    {
      id: 'obs_inner_1',
      sourceFloor: 1,
      frame: 'present',
      category: 'secret',
      visibility: 'inner_only',
      knownBy: ['user'],
      fact: `内心暗记：${SECRET_TOKEN}`,
    },
    {
      id: 'obs_pub_1',
      sourceFloor: 1,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'amy'],
      fact: '主角给艾琳递了一杯热茶。',
    },
    {
      id: 'obs_pub_2',
      sourceFloor: 2,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'amy'],
      fact: '城南集市今日热闹非凡。',
    },
  );
  const chat = [
    { is_user: true, name: '主角', mes: '开场。' },
    { is_user: false, name: '主角', mes: `递茶。${SECRET_TOKEN}` },
    { is_user: false, name: '艾琳', mes: '城南集市今日热闹非凡。' },
  ];

  const tools = createReadTools({ ledger, chat });

  for (const cleaned of [true, false]) {
    const raw = JSON.parse(await tools.executeTool('read_raw_floors', { startFloor: 1, endFloor: 1, cleaned }));
    const serialized = JSON.stringify(raw);
    assert.ok(
      !serialized.includes(SECRET_TOKEN),
      `FF-003 failed: read_raw_floors(cleaned=${cleaned}) leaked inner_only floor secret`,
    );
  }

  // Control: pure public floor 2 is readable
  const pub = JSON.parse(await tools.executeTool('read_raw_floors', { startFloor: 2, endFloor: 2, cleaned: true }));
  assert.ok(JSON.stringify(pub).includes('城南集市今日热闹非凡'), 'Pure public floor 2 should remain readable');
});

test('FF-004: truncateFromFloor accurately rolls back peer mindset, mindsetFloor, goals, redLines, and summary across multiple rollbacks', () => {
  const ledger = createEmptyLedger({ boundChatId: 'ff004_rollback' });
  applyObserverDelta(
    ledger,
    3,
    {
      frame: 'present',
      peerSignals: [
        {
          id: 'amy',
          name: '艾琳',
          tier: 'core',
          status: 'active',
          summary: '普通旅人',
          currentMindset: '平静',
          goals: ['回家'],
          redLines: ['不伤无辜'],
        },
      ],
      observations: [],
    },
    { swipeId: 0 },
  );

  assert.equal(ledger.peers.amy.currentMindset, '平静');
  assert.equal(ledger.peers.amy.mindsetFloor, 3);

  // Floor 6 intermediate reflection
  applyReflectorUpdate(
    ledger,
    {
      peerReflections: [
        {
          peerId: 'amy',
          status: 'updated',
          currentMindset: '起疑',
          goals: ['查清真相'],
          redLines: ['不伤无辜'],
          summary: '心存疑虑的旅人',
        },
      ],
    },
    { currentFloor: 6 },
  );

  // Floor 10 dramatic reflection
  applyReflectorUpdate(
    ledger,
    {
      peerReflections: [
        {
          peerId: 'amy',
          status: 'updated',
          currentMindset: '愤怒',
          goals: ['复仇'],
          redLines: ['绝不妥协'],
          summary: '立誓复仇者',
        },
      ],
    },
    { currentFloor: 10 },
  );

  assert.equal(ledger.peers.amy.currentMindset, '愤怒');
  assert.equal(ledger.peers.amy.mindsetFloor, 10);

  // First rollback to floor 10 -> should restore floor 6 state
  truncateFromFloor(ledger, 10);
  assert.equal(ledger.peers.amy.lastReflectedFloor, 9);
  assert.equal(ledger.peers.amy.currentMindset, '起疑');
  assert.equal(ledger.peers.amy.mindsetFloor, 6);
  assert.deepEqual(ledger.peers.amy.goals, ['查清真相']);
  assert.equal(ledger.peers.amy.summary, '心存疑虑的旅人');

  // Second rollback to floor 6 -> should restore floor 3 state
  truncateFromFloor(ledger, 6);
  assert.equal(ledger.peers.amy.currentMindset, '平静');
  assert.equal(ledger.peers.amy.mindsetFloor, 3);
  assert.deepEqual(ledger.peers.amy.goals, ['回家']);
  assert.deepEqual(ledger.peers.amy.redLines, ['不伤无辜']);
  assert.equal(ledger.peers.amy.summary, '普通旅人');

  // Locked field test in refill mode (resetLocked: false)
  applyReflectorUpdate(
    ledger,
    { peerReflections: [{ peerId: 'amy', status: 'updated', currentMindset: '坚定' }] },
    { currentFloor: 8 },
  );
  setEntityFieldLock(ledger, 'peer', 'amy', 'currentMindset', '坚定', { floor: 8 });
  truncateFromFloor(ledger, 8, { mode: 'refill', resetLocked: false });
  assert.equal(ledger.peers.amy.currentMindset, '坚定', 'Locked field must be preserved in refill rollback');
});

test('FF-005: extractStatDataFromMessage never falls back to branch 0 for explicit non-zero swipe in BOTH array and object formats', () => {
  // 1. Array format, swipe_id=1, only branch 0 has data -> null
  assert.equal(
    extractStatDataFromMessage({ swipe_id: 1, variables: [{ stat_data: { hp: 0 } }] }),
    null,
    'Array format must not fall back to branch 0 on swipe_id=1',
  );

  // 2. Numeric-keyed object format, swipe_id=1, only '0' has data -> null
  assert.equal(
    extractStatDataFromMessage({ swipe_id: 1, variables: { '0': { stat_data: { hp: 0 } } } }),
    null,
    'Object format must not fall back to branch 0 on swipe_id=1',
  );

  // 3. Explicit swipeIdOverride=1 with branch 1 data -> branch 1
  assert.deepEqual(
    extractStatDataFromMessage(
      { swipe_id: 0, variables: { '0': { stat_data: { hp: 0 } }, '1': { stat_data: { hp: 80 } } } },
      1,
    ),
    { hp: 80 },
  );

  // 4. Branch 0 explicit -> branch 0
  assert.deepEqual(
    extractStatDataFromMessage({ swipe_id: 0, variables: { '0': { stat_data: { hp: 0 } } } }),
    { hp: 0 },
  );

  // 5. Shared non-swipe variables.stat_data -> shared data
  assert.deepEqual(
    extractStatDataFromMessage({ swipe_id: 1, variables: { stat_data: { hp: 100 } } }),
    { hp: 100 },
  );
});

test('FF-006: active progressClocks never spoil unfulfilled triggerEffect into @D0; triggered clocks do; disabled hides all clocks', () => {
  const ledger = makeBaseEpistemicLedger();
  ledger.worldState.clocks = [
    {
      id: 'clk_1',
      name: '刺杀王子',
      owner: '暗影会',
      current: 2,
      max: 4,
      status: 'active',
      triggerEffect: '王子死亡',
    },
  ];

  // Disabled: no clock content at all
  const offSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, progressClocksEnabled: false });
  assert.ok(!offSnap.text.includes('刺杀王子'), 'Disabled clocks must not appear in @D0');

  // Enabled + active: no triggerEffect spoiler
  const activeSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, progressClocksEnabled: true });
  assert.ok(activeSnap.text.includes('刺杀王子'), 'Active clock name may appear');
  assert.ok(!activeSnap.text.includes('王子死亡'), 'FF-006 failed: active clock spoiled triggerEffect into @D0');

  // Enabled + triggered: consequence is now reality and may appear
  ledger.worldState.clocks[0].status = 'triggered';
  ledger.worldState.clocks[0].current = 4;
  const trigSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, progressClocksEnabled: true });
  assert.ok(trigSnap.text.includes('王子死亡'), 'Triggered clock consequence should appear in @D0');
});

test('FF-007: relation attitudeHistory retains >20 transitions for deep truncateFromFloor rollback', () => {
  const ledger = makeBaseEpistemicLedger();
  applyObserverDelta(
    ledger,
    1,
    {
      frame: 'present',
      relations: [{ fromId: 'amy', toId: 'user', label: '同伴', surfaceAttitude: '初始客气', innerAttitude: '初始戒备' }],
      observations: [],
    },
    { swipeId: 0 },
  );

  for (let i = 2; i <= 28; i++) {
    applyReflectorUpdate(
      ledger,
      {
        relationUpdates: [
          {
            fromId: 'amy',
            toId: 'user',
            surfaceAttitude: `表面第${i}阶段`,
            innerAttitude: `内心第${i}阶段`,
          },
        ],
      },
      { currentFloor: i },
    );
  }

  const rel = ledger.relations.find(r => r.fromId === 'amy' && r.toId === 'user');
  assert.ok(rel.attitudeHistory.length >= 25, 'FF-007 failed: attitudeHistory truncated at 20');

  truncateFromFloor(ledger, 2);
  assert.equal(rel.surfaceAttitude, '初始客气', 'Deep rollback across >20 transitions must restore floor 1 surfaceAttitude');
  assert.equal(rel.innerAttitude, '初始戒备', 'Deep rollback across >20 transitions must restore floor 1 innerAttitude');
});
