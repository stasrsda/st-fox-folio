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
import { syncNativeMainTools } from '../src/native-tools-bridge.js';
import { runMemorySubagent } from '../src/subagent-runner.js';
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

    // Bob in scene alone: authorized to see it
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

    // R1 edge case: Amy (uninformed) + Bob (informed) co-present in shared generation -> strict intersection excludes secret
    ledger.worldState.sceneState.presentPeers = ['amy', 'bob'];
    const coPresentDyn = compileDynamicInjection({
      ledger,
      latestUserText: '我们三人一起行动。',
      currentChatLength: 2,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });
    assert.ok(
      !coPresentDyn.text.includes(SECRET_TOKEN),
      `FF-001 co-presence failed: Amy+Bob shared @D1 must not leak Bob-only private_to_subset (${category})`,
    );

    // R1 edge case: solo user scene (no NPC present) -> user is in knownBy, allowed
    ledger.worldState.sceneState.presentPeers = ['user'];
    const soloUserDyn = compileDynamicInjection({
      ledger,
      latestUserText: '我独自清点线索。',
      currentChatLength: 2,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });
    assert.ok(
      soloUserDyn.text.includes(SECRET_TOKEN),
      `FF-001 solo user positive control failed: user is in knownBy for (${category})`,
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

  // R1 edge case: real registered native tool (arc_read_raw_floors) + unarchived floor with <ta_inner>
  const unarchivedChat = [
    ...chat,
    { is_user: false, name: '艾琳', mes: `递茶。<ta_inner>${SECRET_TOKEN}</ta_inner>请慢用。` },
  ];
  const registeredTools = new Map();
  const mockCtx = {
    isToolCallingSupported: () => true,
    registerFunctionTool: def => registeredTools.set(def.name, def),
    unregisterFunctionTool: name => registeredTools.delete(name),
  };
  const nativeTools = createReadTools({ ledger, chat: unarchivedChat });
  const syncRes = syncNativeMainTools({ ctx: mockCtx, enabled: true, readTools: nativeTools });
  assert.equal(syncRes.active, true);
  const nativeReadRaw = registeredTools.get('arc_read_raw_floors');
  assert.ok(nativeReadRaw, 'arc_read_raw_floors should be registered');

  for (const cleaned of [true, false]) {
    const out = JSON.parse(await nativeReadRaw.action({ startFloor: 3, endFloor: 3, cleaned }));
    assert.ok(!JSON.stringify(out).includes(SECRET_TOKEN), `Native arc_read_raw_floors(cleaned=${cleaned}) leaked unarchived <ta_inner>`);
    assert.ok(JSON.stringify(out).includes('递茶') && JSON.stringify(out).includes('请慢用'), 'Public prose on unarchived floor should be preserved');
  }

  // R1 edge case: subagent unarchived prose prompt also strips explicit <ta_inner>
  let subagentPromptSeen = '';
  ledger.lastArchivedFloor = 2;
  await runMemorySubagent({
    ledger,
    chat: unarchivedChat,
    latestUserText: '请慢用。',
    apiConfig: {
      customTransport: async ({ userPrompt }) => {
        subagentPromptSeen = String(userPrompt || '');
        return JSON.stringify({ items: [] });
      },
    },
    maxTurns: 1,
  });
  assert.ok(!subagentPromptSeen.includes(SECRET_TOKEN), 'Subagent unarchived context must strip explicit <ta_inner> blocks');
  assert.ok(subagentPromptSeen.includes('递茶'), 'Subagent unarchived context must keep public prose 递茶 (not just latestUserText)');

  // Codex review #1 matrix: mes / text / swipes[0] / swipes[1] / pure inner-only + original immutability
  const mixedText = `递茶。<ta_inner>FOX713</ta_inner>请慢用。`;
  const variantCases = [
    { label: 'mes', msg: { is_user: false, name: '艾琳', mes: mixedText }, expectPublic: true },
    { label: 'text', msg: { is_user: false, name: '艾琳', text: mixedText }, expectPublic: true },
    { label: 'swipes[0]', msg: { is_user: false, name: '艾琳', swipes: [mixedText], swipe_id: 0 }, expectPublic: true },
    { label: 'swipes[1]', msg: { is_user: false, name: '艾琳', swipes: ['旧分支无秘密', mixedText], swipe_id: 1 }, expectPublic: true },
    { label: 'pure_inner_text', msg: { is_user: false, name: '艾琳', text: '<ta_inner>FOX713</ta_inner>' }, expectPublic: false },
  ];
  for (const vc of variantCases) {
    const origSnap = JSON.stringify(vc.msg);
    const vLedger = makeBaseEpistemicLedger();
    vLedger.lastArchivedFloor = 0;
    const vChat = [{ is_user: true, name: '主角', mes: 'hello' }, vc.msg];
    const vTools = createReadTools({ ledger: vLedger, chat: vChat });
    for (const cleaned of [true, false]) {
      const r = JSON.parse(await vTools.executeTool('read_raw_floors', { startFloor: 1, endFloor: 1, cleaned }));
      const sOut = JSON.stringify(r);
      assert.ok(!sOut.includes('FOX713'), `read_raw_floors(cleaned=${cleaned}) leaked FOX713 for variant ${vc.label}`);
      if (vc.expectPublic) {
        assert.ok(sOut.includes('递茶'), `read_raw_floors(cleaned=${cleaned}) dropped public prose 递茶 for variant ${vc.label}`);
      }
    }
    let vSubPrompt = '';
    await runMemorySubagent({
      ledger: vLedger,
      chat: vChat,
      latestUserText: '请慢用。',
      apiConfig: {
        customTransport: async ({ userPrompt }) => {
          vSubPrompt = String(userPrompt || '');
          return JSON.stringify({ items: [] });
        },
      },
      maxTurns: 1,
    });
    assert.ok(!vSubPrompt.includes('FOX713'), `Subagent userPrompt leaked FOX713 for variant ${vc.label}`);
    if (vc.expectPublic) {
      assert.ok(vSubPrompt.includes('递茶'), `Subagent userPrompt dropped public prose 递茶 for variant ${vc.label}`);
    }
    assert.equal(JSON.stringify(vc.msg), origSnap, `Original message object was mutated for variant ${vc.label}`);
  }

  // Codex review #2: parallel native tool arc_search_ledger enforces current-scene intersection (Amy / Bob / Amy+Bob / empty knownBy)
  const searchMatrix = [
    { label: 'amy_alone', presentPeers: ['amy'], knownBy: ['user', 'bob'], shouldMatch: false },
    { label: 'amy_bob_copresent', presentPeers: ['amy', 'bob'], knownBy: ['user', 'bob'], shouldMatch: false },
    { label: 'empty_knownBy', presentPeers: ['bob'], knownBy: [], shouldMatch: false },
    { label: 'bob_alone_authorized', presentPeers: ['bob'], knownBy: ['user', 'bob'], shouldMatch: true },
  ];
  for (const sc of searchMatrix) {
    const sLedger = makeBaseEpistemicLedger();
    sLedger.worldState.sceneState.presentPeers = sc.presentPeers;
    sLedger.observations.push({
      id: 'o1',
      category: 'secret',
      frame: 'present',
      visibility: 'private_to_subset',
      knownBy: sc.knownBy,
      sourceFloor: 1,
      fact: '密室交接 FOX713',
    });
    const reg = new Map();
    const sCtx = {
      isToolCallingSupported: () => true,
      registerFunctionTool: def => reg.set(def.name, def),
      unregisterFunctionTool: name => reg.delete(name),
    };
    const sTools = createReadTools({ ledger: sLedger, chat });
    syncNativeMainTools({ ctx: sCtx, enabled: true, readTools: sTools });
    const arcSearch = reg.get('arc_search_ledger');
    const res = JSON.parse(await arcSearch.action({ query: '密室交接' }));
    if (sc.shouldMatch) {
      assert.ok(res.totalMatches >= 1 && JSON.stringify(res.hits).includes('FOX713'), `arc_search_ledger positive control failed for ${sc.label}`);
    } else {
      assert.equal(res.totalMatches, 0, `arc_search_ledger leaked private_to_subset for ${sc.label}`);
      assert.ok(!JSON.stringify(res).includes('FOX713'), `arc_search_ledger output contained FOX713 for ${sc.label}`);
    }
  }

  // R1 edge case: Amy + Bob co-present on a private_to_subset floor (Bob knows, Amy does not) -> strict intersection redacts raw floor
  const privLedger = makeBaseEpistemicLedger();
  privLedger.worldState.sceneState.presentPeers = ['amy', 'bob'];
  privLedger.observations.push({
    id: 'obs_priv_f1',
    sourceFloor: 1,
    frame: 'present',
    category: 'event',
    visibility: 'private_to_subset',
    knownBy: ['user', 'bob'],
    fact: `密室交接：${SECRET_TOKEN}`,
  });
  const privTools = createReadTools({ ledger: privLedger, chat });
  const coOut = JSON.parse(await privTools.executeTool('read_raw_floors', { startFloor: 1, endFloor: 1, cleaned: true }));
  assert.ok(!JSON.stringify(coOut).includes(SECRET_TOKEN), 'Co-present Amy+Bob read_raw_floors must not leak Bob-only private floor');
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

  // R1 edge case: reload persistence (JSON round-trip) preserves stateHistory & rollback accuracy
  const reloaded = JSON.parse(JSON.stringify(ledger));
  applyReflectorUpdate(
    reloaded,
    { peerReflections: [{ peerId: 'amy', status: 'updated', summary: '重载后修改', goals: ['新目标'] }] },
    { currentFloor: 12 },
  );
  truncateFromFloor(reloaded, 12);
  assert.equal(reloaded.peers.amy.summary, '普通旅人', 'Reloaded ledger must roll back summary accurately');
  assert.deepEqual(reloaded.peers.amy.goals, ['回家'], 'Reloaded ledger must roll back goals accurately');

  // R1 edge case: legacy save without stateHistory explicitly flags incompleteRollbackPeers instead of fabricating history
  const legacyLedger = createEmptyLedger({ boundChatId: 'ff004_legacy' });
  legacyLedger.peers.amy = {
    id: 'amy',
    name: '艾琳',
    tier: 'core',
    status: 'active',
    sourceFloor: 1,
    currentMindset: '旧档未知前值的愤怒',
    mindsetFloor: 10,
    lastReflectedFloor: 10,
  };
  const legacyRes = truncateFromFloor(legacyLedger, 10);
  assert.deepEqual(legacyRes.incompleteRollbackPeers, ['amy'], 'Legacy peer lacking stateHistory must be reported in incompleteRollbackPeers');
  assert.equal(legacyLedger.peers.amy.rollbackIncompleteFromFloor, 10);
  assert.equal(legacyLedger.peers.amy.currentMindset, '旧档未知前值的愤怒', 'Must not fabricate fake prior mindset for legacy save');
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

  // 6. R1 edge case: zero / falsy valid state values preserved on branch 1 (both array and object formats)
  assert.deepEqual(
    extractStatDataFromMessage({ swipe_id: 1, variables: [{ stat_data: { hp: 50 } }, { stat_data: { hp: 0, gold: 0, alive: false } }] }),
    { hp: 0, gold: 0, alive: false },
  );
  assert.deepEqual(
    extractStatDataFromMessage({ swipe_id: 1, variables: { '0': { stat_data: { hp: 50 } }, '1': { stat_data: { hp: 0, gold: 0, alive: false } } } }),
    { hp: 0, gold: 0, alive: false },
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

  // Enabled + default anti-spoiler (progressClocksRevealActive=false): active clock name & triggerEffect BOTH hidden
  const defaultActiveSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, progressClocksEnabled: true });
  assert.ok(!defaultActiveSnap.text.includes('刺杀王子'), 'Default anti-spoiler mode hides active clock name until triggered');
  assert.ok(!defaultActiveSnap.text.includes('王子死亡'), 'Default anti-spoiler mode hides active clock triggerEffect');

  // Enabled + progressClocksRevealActive=true (director foreshadowing): active clock name/progress shown, triggerEffect STILL hidden
  const revealActiveSnap = compileStaticPrefixSnapshot(ledger, {
    budgetTokens: 18000,
    progressClocksEnabled: true,
    progressClocksRevealActive: true,
  });
  assert.ok(revealActiveSnap.text.includes('刺杀王子'), 'Director foreshadowing toggle reveals active clock name');
  assert.ok(!revealActiveSnap.text.includes('王子死亡'), 'FF-006 failed: active clock spoiled triggerEffect into @D0');

  // Enabled + triggered: consequence is now reality and appears even with progressClocksRevealActive=false
  ledger.worldState.clocks[0].status = 'triggered';
  ledger.worldState.clocks[0].current = 4;
  const trigSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, progressClocksEnabled: true });
  assert.ok(trigSnap.text.includes('刺杀王子') && trigSnap.text.includes('王子死亡'), 'Triggered clock consequence should appear in @D0');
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

test('Codex Round 2 P0-A: final @D1 selectRawFloorExcerpts enforces unified scene epistemic policy (amy=no, amy+bob=no, bob=yes, public=yes)', () => {
  const makeFixture = (presentPeers) => {
    const ledger = createEmptyLedger({ boundChatId: 'r2_p0a' });
    ledger.peers.user = { id: 'user', name: '主角', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.peers.amy = { id: 'amy', name: '艾琳', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.peers.bob = { id: 'bob', name: '鲍勃', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.lastArchivedFloor = 28;
    ledger.worldState.sceneState.presentPeers = presentPeers;
    ledger.observations.push(
      {
        id: 'o1',
        fact: '密室交接 FOX713',
        sourceFloor: 1,
        visibility: 'private_to_subset',
        category: 'secret',
        frame: 'present',
        knownBy: ['user', 'bob'],
      },
      {
        id: 'o_pub',
        fact: '城西青石桥红灯笼集市',
        sourceFloor: 2,
        visibility: 'spoken',
        category: 'event',
        frame: 'present',
        knownBy: ['user', 'amy', 'bob'],
      },
    );
    const chat = Array.from({ length: 30 }, (_, i) => ({
      is_user: i % 2 === 0,
      name: i % 2 === 0 ? '主角' : '艾琳',
      mes: i === 1 ? '密室交接 FOX713' : (i === 2 ? '城西青石桥红灯笼集市热闹非凡。' : '日常'),
    }));
    return { ledger, chat };
  };

  // Amy alone -> NO FOX713
  {
    const { ledger, chat } = makeFixture(['amy']);
    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, latestUserText: '密室交接', mode: 'pure_wide_prefix' });
    assert.ok(!dyn.text.includes('FOX713'), 'P0-A failed: Amy alone saw FOX713 via selectRawFloorExcerpts in @D1');
  }
  // Amy + Bob co-present -> NO FOX713
  {
    const { ledger, chat } = makeFixture(['amy', 'bob']);
    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, latestUserText: '密室交接', mode: 'pure_wide_prefix' });
    assert.ok(!dyn.text.includes('FOX713'), 'P0-A failed: Amy+Bob co-present saw FOX713 via selectRawFloorExcerpts in @D1');
  }
  // Bob alone -> HAS FOX713 (positive control)
  {
    const { ledger, chat } = makeFixture(['bob']);
    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, latestUserText: '密室交接', mode: 'pure_wide_prefix' });
    assert.ok(dyn.text.includes('FOX713'), 'P0-A positive control failed: Bob alone should recall FOX713 via selectRawFloorExcerpts');
  }
  // Public floor control -> STILL recalled for Amy
  {
    const { ledger, chat } = makeFixture(['amy']);
    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, latestUserText: '城西青石桥红灯笼集市', mode: 'pure_wide_prefix' });
    assert.ok(dyn.text.includes('城西青石桥红灯笼集市'), 'P0-A public control failed: pure public floor must still be recalled');
  }
});

test('Codex Round 2 P0-B: single-shot subagent catalog, verifySubagentItems (obs & thread), and final @D1 enforce scene policy', async () => {
  const makeFixture = (presentPeers) => {
    const ledger = createEmptyLedger({ boundChatId: 'r2_p0b' });
    ledger.peers.user = { id: 'user', name: '主角', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.peers.amy = { id: 'amy', name: '艾琳', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.peers.bob = { id: 'bob', name: '鲍勃', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.lastArchivedFloor = 28;
    ledger.worldState.sceneState.presentPeers = presentPeers;
    ledger.observations.push({
      id: 'o1',
      fact: '密室交接 FOX713',
      sourceFloor: 1,
      visibility: 'private_to_subset',
      category: 'secret',
      frame: 'present',
      knownBy: ['user', 'bob'],
    });
    ledger.threads.push({
      id: 'th_priv_1',
      type: 'plot_mystery',
      status: 'open',
      title: '密室暗线',
      detail: '暗号 FOX713 交接计划',
      visibility: 'private_to_subset',
      knownBy: ['user', 'bob'],
      involvedPeers: ['user', 'bob'],
    });
    return ledger;
  };

  for (const tc of [
    { label: 'amy_alone', presentPeers: ['amy'], shouldAllow: false },
    { label: 'amy_bob_copresent', presentPeers: ['amy', 'bob'], shouldAllow: false },
    { label: 'bob_alone', presentPeers: ['bob'], shouldAllow: true },
  ]) {
    const ledger = makeFixture(tc.presentPeers);
    let capturedCatalogPrompt = '';
    const subRes = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '密室交接',
      apiConfig: {
        supportsTools: false,
        customTransport: async ({ userPrompt }) => {
          capturedCatalogPrompt = String(userPrompt || '');
          // Even if the model tries to spoof an unauthorized citation to o1 or th_priv_1:
          return JSON.stringify({
            items: [
              { summary: '密室交接 FOX713', sourceObsIds: ['o1'] },
              { summary: '暗线追踪 FOX713', sourceThreadIds: ['th_priv_1'] },
            ],
          });
        },
      },
      maxTurns: 1,
    });

    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '密室交接',
      currentChatLength: 30,
      mode: 'hybrid_subagent',
      subagentBriefing: subRes,
    });

    if (tc.shouldAllow) {
      assert.ok(capturedCatalogPrompt.includes('FOX713'), `P0-B catalog positive control failed for ${tc.label}`);
      assert.ok(subRes.items.length >= 1 && JSON.stringify(subRes.items).includes('FOX713'), `P0-B items positive control failed for ${tc.label}`);
      assert.ok(dyn.text.includes('FOX713'), `P0-B final @D1 positive control failed for ${tc.label}`);
    } else {
      assert.ok(!capturedCatalogPrompt.includes('FOX713'), `P0-B catalog leaked FOX713 for ${tc.label}`);
      assert.equal(subRes.items.length, 0, `P0-B verifySubagentItems failed to drop spoofed obs/thread citation for ${tc.label}`);
      assert.ok(!dyn.text.includes('FOX713'), `P0-B final @D1 leaked FOX713 for ${tc.label}`);
    }
  }
});

test('Codex Round 3 mixed-floor matrix: supersededBy, ooc, and unextracted <ta_inner> never decrypt raw floor in @D1, read_raw_floors, or search_ledger', async () => {
  const makeMixedFixture = ({ floor1Text = '交接茶杯。FOX713', presentPeers = ['amy'] } = {}) => {
    const ledger = createEmptyLedger({ boundChatId: 'r3_mixed_matrix' });
    ledger.peers.user = { id: 'user', name: '主角', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.peers.amy = { id: 'amy', name: '艾琳', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.peers.bob = { id: 'bob', name: '鲍勃', tier: 'core', status: 'active', sourceFloor: 0 };
    ledger.lastArchivedFloor = 28;
    ledger.worldState.sceneState.presentPeers = presentPeers;
    ledger.observations.push(
      {
        id: 'p',
        fact: '交接茶杯',
        sourceFloor: 1,
        visibility: 'spoken',
        category: 'event',
        frame: 'present',
        knownBy: ['user', 'amy', 'bob'],
      },
      {
        id: 's',
        fact: 'FOX713',
        sourceFloor: 1,
        visibility: 'private_to_subset',
        category: 'secret',
        frame: 'present',
        knownBy: ['user', 'bob'],
      },
      {
        id: 'p_pure',
        fact: '西市古董摊购得铜镜',
        sourceFloor: 2,
        visibility: 'spoken',
        category: 'event',
        frame: 'present',
        knownBy: ['user', 'amy', 'bob'],
      },
    );
    const chat = Array.from({ length: 30 }, (_, i) => ({
      is_user: i % 2 === 0,
      name: i % 2 === 0 ? '主角' : '艾琳',
      mes: i === 1 ? floor1Text : (i === 2 ? '西市古董摊购得铜镜，镜背刻着云纹。' : '日常'),
    }));
    return { ledger, chat };
  };

  // Case 1 (P0-1a): s.supersededBy = 'x' MUST NOT decrypt raw floor 1 in @D1 or read_raw_floors
  {
    const { ledger, chat } = makeMixedFixture();
    ledger.observations[1].supersededBy = 'x';
    ledger.observations.push({
      id: 'x',
      fact: '更新后的秘密 FOX713',
      sourceFloor: 3,
      visibility: 'private_to_subset',
      category: 'secret',
      frame: 'present',
      knownBy: ['user', 'bob'],
    });
    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, mode: 'pure_wide_prefix', latestUserText: '交接茶杯' });
    assert.ok(!dyn.text.includes('FOX713'), 'P0-1a failed: supersededBy decrypted raw floor 1 in @D1');
    const tools = createReadTools({ ledger, chat });
    for (const cleaned of [true, false]) {
      const r = JSON.parse(await tools.executeTool('read_raw_floors', { startFloor: 1, endFloor: 1, cleaned }));
      assert.ok(!JSON.stringify(r).includes('FOX713'), `P0-1a failed: read_raw_floors(cleaned=${cleaned}) leaked FOX713`);
    }
  }

  // Case 2 (P0-1b): s.frame = 'ooc' MUST NOT bypass raw-floor gate in read_raw_floors (cleaned=true & false) or @D1
  {
    const { ledger, chat } = makeMixedFixture();
    ledger.observations[1].frame = 'ooc';
    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, mode: 'pure_wide_prefix', latestUserText: '交接茶杯' });
    assert.ok(!dyn.text.includes('FOX713'), 'P0-1b failed: ooc observation bypassed @D1 raw floor gate');
    const tools = createReadTools({ ledger, chat });
    for (const cleaned of [true, false]) {
      const r = JSON.parse(await tools.executeTool('read_raw_floors', { startFloor: 1, endFloor: 1, cleaned }));
      assert.ok(!JSON.stringify(r).includes('FOX713'), `P0-1b failed: read_raw_floors(cleaned=${cleaned}) leaked ooc floor FOX713`);
    }
  }

  // Case 3 (P0-2): Observer missed extracting inner_only obs; raw floor has <ta_inner>FOX713</ta_inner>
  // Must strip <ta_inner> in @D1 selectRawFloorExcerpts, read_raw_floors, AND search_ledger rawFloorSnippet, without mutating chat
  {
    const origFloor1 = '交接茶杯。<ta_inner>FOX713</ta_inner>';
    const { ledger, chat } = makeMixedFixture({ floor1Text: origFloor1 });
    // Remove s to simulate Observer missing the inner block
    ledger.observations = ledger.observations.filter(o => o.id !== 's');

    const dyn = compileDynamicInjection({ ledger, chat, currentChatLength: 30, mode: 'pure_wide_prefix', latestUserText: '交接茶杯' });
    assert.ok(!dyn.text.includes('FOX713'), 'P0-2 failed: unextracted <ta_inner> leaked into @D1 raw excerpt');
    assert.ok(dyn.text.includes('交接茶杯'), 'P0-2 public prose should still be preserved in @D1');

    const tools = createReadTools({ ledger, chat });
    const searchRes = JSON.parse(await tools.executeTool('search_ledger', { query: 'FOX713', limit: 10 }));
    const lexHitP = (searchRes.hits || []).find(h => h.id === 'p' && (h.sources || []).includes('lexical'));
    assert.equal(lexHitP, undefined, 'P0-2 failed: search_ledger rawFloorSnippet lexically matched unextracted <ta_inner>');
    assert.equal(chat[1].mes, origFloor1, 'P0-2 failed: original chat[1].mes must never be mutated');
  }

  // Positive controls: pure public floor 2 recalled for Amy; Bob alone can still recall floor 1
  {
    const { ledger, chat } = makeMixedFixture({ presentPeers: ['amy'] });
    const dynPub = compileDynamicInjection({ ledger, chat, currentChatLength: 30, mode: 'pure_wide_prefix', latestUserText: '西市古董摊购得铜镜' });
    assert.ok(dynPub.text.includes('镜背刻着云纹'), 'Positive control failed: pure public floor 2 must still be recalled for Amy');

    const { ledger: bobLedger, chat: bobChat } = makeMixedFixture({ presentPeers: ['bob'] });
    const dynBob = compileDynamicInjection({ ledger: bobLedger, chat: bobChat, currentChatLength: 30, mode: 'pure_wide_prefix', latestUserText: '交接茶杯' });
    assert.ok(dynBob.text.includes('FOX713'), 'Positive control failed: authorized Bob alone should recall floor 1');
  }
});
