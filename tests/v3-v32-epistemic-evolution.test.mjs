import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  applyReflectorUpdate,
  truncateFromFloor,
  mergePeerAliases,
} from '../src/ledger-store.js';
import {
  canPeerReadRecord,
  isRecordAuthorizedForCurrentScene,
  projectObservationForPeer,
} from '../src/epistemic-policy.js';
import {
  buildPerPeerVisibleInput,
  evaluatePeerReflectionNeed,
  validateAndSanitizePeerReflection,
} from '../src/write-agents.js';
import { compileStaticPrefixSnapshot, compileDynamicInjection } from '../src/compiler.js';
import { createReadTools } from '../src/read-tools.js';

function makeLedger() {
  const ledger = createEmptyLedger({ boundChatId: 'v32_epistemic_suite' });
  ledger.peers.user = { id: 'user', name: '主角', tier: 'core', status: 'active', sourceFloor: 0 };
  ledger.peers.amy = { id: 'amy', name: '艾琳', tier: 'core', status: 'active', sourceFloor: 0 };
  ledger.peers.bob = { id: 'bob', name: '鲍勃', tier: 'core', status: 'active', sourceFloor: 0 };
  ledger.peers.north_guard = { id: 'north_guard', name: '北境斥候', tier: 'recurring', status: 'active', sourceFloor: 0 };
  ledger.peers.merchant = { id: 'merchant', name: '行商', tier: 'recurring', status: 'active', sourceFloor: 0 };
  ledger.worldState.sceneState.presentPeers = ['amy'];
  return ledger;
}

test('E01: Emperor fake death — supersededBy preserves outdated belief, transitions believed -> doubted -> resolved, and rolls back step-by-step', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 100, {
    frame: 'present',
    observations: [{ id: 'obs_100', fact: '皇帝在北境遇刺身亡', visibility: 'spoken', knownBy: ['user', 'amy'] }],
  }, { swipeId: 0 });

  applyObserverDelta(ledger, 150, {
    frame: 'present',
    observations: [{
      id: 'obs_150',
      fact: '皇帝假死脱身，暗中潜伏南城',
      visibility: 'private_to_subset',
      category: 'secret',
      knownBy: ['user'],
      supersedesObsIds: ['obs_100'],
    }],
  }, { swipeId: 0 });

  const obs150 = ledger.observations.find(o => o.id === 'obs_150');
  assert.equal(obs150.beliefOverrides?.amy?.content, '皇帝在北境遇刺身亡');

  // Floor 200: Amy doubts the death rumor via Reflector
  applyReflectorUpdate(ledger, {
    peerReflections: [{
      peerId: 'amy',
      status: 'updated',
      beliefTransitions: [{ obsId: 'obs_150', nextStatus: 'doubted', evidenceObsIds: ['obs_150'] }],
    }],
  }, { currentFloor: 200 });
  assert.equal(obs150.beliefOverrides.amy.status, 'doubted');

  // Floor 210: Amy learns truth and accepts it
  applyObserverDelta(ledger, 210, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_150', fromPeerId: 'user', toPeerIds: ['amy'], mode: 'truth', stance: 'accepted' }],
  }, { swipeId: 0 });
  assert.ok(obs150.knownBy.includes('amy'));
  assert.equal(obs150.beliefOverrides?.amy, undefined);

  // Rollback to 205 -> restores doubted
  truncateFromFloor(ledger, 205);
  assert.ok(!obs150.knownBy.includes('amy'));
  assert.equal(obs150.beliefOverrides?.amy?.status, 'doubted');

  // Rollback to 180 -> restores believed (pre-200)
  truncateFromFloor(ledger, 180);
  assert.equal(obs150.beliefOverrides?.amy?.content, '皇帝在北境遇刺身亡');
  assert.notEqual(obs150.beliefOverrides?.amy?.status, 'doubted');

  // Rollback to 140 -> obs_150 removed, obs_100 unsuperseded
  truncateFromFloor(ledger, 140);
  assert.equal(ledger.observations.find(o => o.id === 'obs_150'), undefined);
  assert.equal(ledger.observations.find(o => o.id === 'obs_100')?.supersededBy, null);
});

test('E02: Northern coup delayed propagation — spoken + scene_witnessed is NOT worldwide public until messenger arrives', async () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 100, {
    frame: 'present',
    observations: [{
      id: 'obs_coup',
      fact: '北境爆发政变，总督被捕',
      visibility: 'spoken',
      knowledgeScope: 'scene_witnessed',
      knownBy: ['north_guard'],
    }],
  }, { swipeId: 0 });

  // Before messenger: Amy in South cannot see it in @D0, @D1, search_ledger, or Reflector
  const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000, currentChatLength: 120 });
  assert.ok(!snap.text.includes('北境爆发政变'), 'scene_witnessed spoken event must not leak into shared @D0');

  const dynBefore = compileDynamicInjection({ ledger, latestUserText: '北境局势如何？', currentChatLength: 120, mode: 'pure_wide_prefix' });
  assert.ok(!dynBefore.text.includes('北境爆发政变'), 'Amy in South must not see unpropagated scene_witnessed event in @D1');

  const tools = createReadTools({ ledger, chat: [] });
  const searchBefore = JSON.parse(await tools.executeTool('search_ledger', { query: '北境爆发政变' }));
  assert.equal(searchBefore.totalMatches, 0, 'search_ledger must not return unpropagated scene_witnessed event to Amy');

  const reflBefore = buildPerPeerVisibleInput(ledger, 'amy');
  assert.ok(!reflBefore.visibleObservations.some(o => o.id === 'obs_coup'));

  // Floor 150: Northern messenger arrives and informs Amy
  applyObserverDelta(ledger, 150, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_coup', fromPeerId: 'north_guard', toPeerIds: ['amy'], mode: 'truth' }],
  }, { swipeId: 0 });

  const reflAfter = buildPerPeerVisibleInput(ledger, 'amy');
  const coupObs = reflAfter.visibleObservations.find(o => o.id === 'obs_coup');
  assert.ok(coupObs, 'Amy should see coup after messenger truth transfer');
  assert.equal(coupObs.peerKnowledgeMeta?.acquiredFloor, 150);
  assert.equal(coupObs.peerKnowledgeMeta?.fromPeerId, 'north_guard');
});

test('E03: Merchant spreads distorted rumor — Amy gets beliefOverride without entering knownBy, @D1 renders positive perspective only', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 100, {
    frame: 'present',
    observations: [{
      id: 'obs_coup',
      fact: '北境爆发政变，总督被捕',
      visibility: 'private_to_subset',
      knownBy: ['north_guard'],
    }],
  }, { swipeId: 0 });

  applyObserverDelta(ledger, 130, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{
      obsId: 'obs_coup',
      fromPeerId: 'merchant',
      toPeerIds: ['amy'],
      mode: 'distorted',
      distortedContent: '北境只是例行换防演习',
    }],
  }, { swipeId: 0 });

  const obs = ledger.observations.find(o => o.id === 'obs_coup');
  assert.ok(!obs.knownBy.includes('amy'), 'Distorted rumor must NOT add Amy to knownBy');
  assert.equal(obs.beliefOverrides?.amy?.content, '北境只是例行换防演习');
  assert.equal(obs.beliefOverrides?.amy?.fromPeerId, 'merchant');

  const dyn = compileDynamicInjection({ ledger, latestUserText: '听说北境有动静？', currentChatLength: 131, mode: 'pure_wide_prefix' });
  assert.ok(dyn.text.includes('北境只是例行换防演习'), '@D1 should render Amy positive belief');
  assert.ok(!dyn.text.includes('总督被捕'), '@D1 must NOT leak real coup truth to Amy');
});

test('E04: Liar tells truth but character refuses to believe — knownBy + stance=rejected coexists with beliefOverrides', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [{
      id: 'obs_heir',
      fact: '鲍勃才是真正的失踪王子',
      visibility: 'private_to_subset',
      knownBy: ['bob', 'merchant'],
      beliefOverrides: { amy: { content: '鲍勃只是普通铁匠之子', sourceType: 'hearsay', floor: 10 } },
    }],
  }, { swipeId: 0 });

  // Uninformed sender cannot transfer truth (programmatic validation)
  const badRes = applyObserverDelta(ledger, 15, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_heir', fromPeerId: 'north_guard', toPeerIds: ['amy'], mode: 'truth' }],
  }, { swipeId: 0 });
  assert.ok(badRes.applied);
  const obs = ledger.observations.find(o => o.id === 'obs_heir');
  assert.ok(!obs.knownBy.includes('amy'), 'Uninformed sender must be rejected locally');

  // Informed liar (merchant) tells truth, Amy rejects it
  applyObserverDelta(ledger, 20, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{
      obsId: 'obs_heir',
      fromPeerId: 'merchant',
      toPeerIds: ['amy'],
      mode: 'truth',
      stance: 'rejected',
    }],
  }, { swipeId: 0 });

  assert.ok(obs.knownBy.includes('amy'), 'Amy was exposed to the truth');
  assert.equal(obs.knowledgeMeta?.amy?.stance, 'rejected');
  assert.equal(obs.beliefOverrides?.amy?.content, '鲍勃只是普通铁匠之子', 'Rejected truth transfer must NOT delete Amy subjective belief');

  const dyn = compileDynamicInjection({ ledger, latestUserText: '关于鲍勃的身世', currentChatLength: 21, mode: 'pure_wide_prefix' });
  assert.ok(dyn.text.includes('鲍勃只是普通铁匠之子'));
});

test('E05: Two conflicting rumors coexist in beliefOverrides + conflictRumors and surface in Reflector projection', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [{ id: 'obs_vault', fact: '金库钥匙藏在钟楼顶层', visibility: 'private_to_subset', knownBy: ['bob'] }],
  }, { swipeId: 0 });

  applyObserverDelta(ledger, 12, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_vault', fromPeerId: 'merchant', toPeerIds: ['amy'], mode: 'distorted', distortedContent: '钥匙在城主府地窖' }],
  }, { swipeId: 0 });
  applyObserverDelta(ledger, 14, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_vault', fromPeerId: 'north_guard', toPeerIds: ['amy'], mode: 'distorted', distortedContent: '钥匙早已被沉入护城河' }],
  }, { swipeId: 0 });

  const obs = ledger.observations.find(o => o.id === 'obs_vault');
  assert.equal(obs.beliefOverrides?.amy?.content, '钥匙在城主府地窖');
  assert.equal(obs.conflictRumors?.amy?.length, 1);
  assert.equal(obs.conflictRumors.amy[0].content, '钥匙早已被沉入护城河');

  const proj = projectObservationForPeer(ledger, obs, 'amy');
  assert.equal(proj.fact, '钥匙在城主府地窖');
  assert.equal(proj.peerConflictRumors?.[0]?.content, '钥匙早已被沉入护城河');
  assert.equal(proj._epistemicBackups, undefined, 'Whitelist projection must never expose internal backups');
});

test('E06: Eyewitness doubts own memory via Reflector beliefTransitions; ungrounded evidenceObsIds rejected locally', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [
      { id: 'obs_seen', fact: '艾琳亲眼看到黑影跃过院墙', visibility: 'spoken', knownBy: ['user', 'amy'] },
      { id: 'obs_secret_bob', fact: '鲍勃的隐秘行动', visibility: 'private_to_subset', knownBy: ['bob'] },
    ],
  }, { swipeId: 0 });

  const vis = buildPerPeerVisibleInput(ledger, 'amy');
  const sanitized = validateAndSanitizePeerReflection({
    peerId: 'amy',
    status: 'updated',
    dialecticCheck: { evidenceObsIds: ['obs_seen'], counterCheck: '天色太暗可能看错', verdict: 'shift' },
    currentMindset: '怀疑昨晚看错了人影',
    beliefTransitions: [
      { obsId: 'obs_seen', nextStance: 'doubted', evidenceObsIds: ['obs_seen'] },
      { obsId: 'obs_secret_bob', nextStance: 'doubted', evidenceObsIds: ['obs_secret_bob'] }, // forbidden!
    ],
  }, { visibleInput: vis });

  const refl = sanitized.parsed || sanitized;
  assert.equal(refl.beliefTransitions.length, 1, 'Forbidden obs transition must be locally rejected without breaking valid one');
  assert.equal(refl.beliefTransitions[0].obsId, 'obs_seen');

  applyReflectorUpdate(ledger, { peerReflections: [refl] }, { currentFloor: 20 });
  const obsSeen = ledger.observations.find(o => o.id === 'obs_seen');
  assert.equal(obsSeen.knowledgeMeta?.amy?.stance, 'doubted');

  const dyn = compileDynamicInjection({ ledger, latestUserText: '昨晚院墙外', currentChatLength: 21, mode: 'pure_wide_prefix' });
  assert.ok(dyn.text.includes('怀疑自身所见/所闻') && dyn.text.includes('黑影跃过院墙'));
});

test('E07: Macro world summaries (canonicalOverrides & Epochs) + whitelist projection enforce per-peer isolation', () => {
  const ledger = makeLedger();
  ledger.observations.push({
    id: 'obs_north_only',
    sourceFloor: 5,
    fact: '北境密谋政变成功',
    visibility: 'private_to_subset',
    knownBy: ['north_guard'],
  });
  ledger.worldState.canonicalOverrides.push(
    { id: 'co_secret', subject: '北境', summary: '北境暗中易主', sourceFloor: 5, knowledgeScope: 'scene_witnessed', knownBy: ['north_guard'], active: true },
    { id: 'co_public', subject: '天象', summary: '今年大雪封山', sourceFloor: 6, active: true },
  );
  ledger.epochs.push({
    id: 'ep_north',
    title: '北境暗潮',
    startFloor: 1,
    endFloor: 5,
    summary: '北境密谋政变全过程',
    foldedObservationIds: ['obs_north_only'],
  });

  const amyVis = buildPerPeerVisibleInput(ledger, 'amy');
  const amyMacro = amyVis.worldCanonicalFacts.join('\n');
  assert.ok(!amyMacro.includes('北境暗中易主'), 'Private/regional canonicalOverride must NOT leak into Amy Reflector');
  assert.ok(!amyMacro.includes('北境密谋政变'), 'Regional epoch with no visible observations must NOT leak into Amy Reflector');
  assert.ok(amyMacro.includes('今年大雪封山'), 'Public canonicalOverride should still be visible to Amy');

  const guardVis = buildPerPeerVisibleInput(ledger, 'north_guard');
  assert.ok(guardVis.worldCanonicalFacts.join('\n').includes('北境暗中易主'), 'Authorized north_guard should see regional canonicalOverride');

  // Whitelist projection never leaks other peers' knowledgeMeta
  const obs = ledger.observations[0];
  obs.knowledgeMeta = { north_guard: { source: 'witnessed', acquiredFloor: 5 }, bob: { source: 'told_by', acquiredFloor: 8 } };
  const guardProj = projectObservationForPeer(ledger, obs, 'north_guard');
  assert.equal(guardProj.knowledgeMeta, undefined);
  assert.ok(!JSON.stringify(guardProj).includes('bob'));
});

test('E08: Mind reader co-present with ordinary NPC NEVER expands shared context; OOC never authorized even for omniscience', () => {
  const ledger = makeLedger();
  ledger.peers.bob.epistemicTraits = [{ type: 'mind_reading', scope: 'present_scene', enabled: true, source: 'user_configured' }];
  ledger.peers.north_guard.epistemicTraits = [{ type: 'omniscience', enabled: true, source: 'user_configured' }];

  const innerObs = { id: 'obs_inner', fact: '主角暗想：绝不能说出密码', visibility: 'inner_only', frame: 'present', knownBy: ['user'] };
  const oocObs = { id: 'obs_ooc', fact: '场外设定注释', visibility: 'spoken', frame: 'ooc', knownBy: ['user'] };

  // Bob alone in scene -> authorized to read user's inner_only
  assert.equal(isRecordAuthorizedForCurrentScene(ledger, innerObs, { presentPeers: ['bob'] }), true);
  // Bob + Amy co-present -> STRICTLY DENIED (must not leak to ordinary Amy)
  assert.equal(isRecordAuthorizedForCurrentScene(ledger, innerObs, { presentPeers: ['amy', 'bob'] }), false);
  // OOC never authorized even for omniscience
  assert.equal(canPeerReadRecord(ledger, 'north_guard', oocObs, { allowSpecialAbilities: true }), false);
});

test('E09: Telepathy link is strictly 1-hop direct — NO recursive A->B->C diffusion', () => {
  const ledger = makeLedger();
  ledger.peers.amy.epistemicTraits = [{ type: 'telepathy_link', linkedPeerIds: ['bob'], enabled: true }];
  ledger.peers.bob.epistemicTraits = [{ type: 'telepathy_link', linkedPeerIds: ['north_guard'], enabled: true }];

  const guardSecret = { id: 'obs_c', fact: '北境密道口令', visibility: 'private_to_subset', knownBy: ['north_guard'] };

  assert.equal(canPeerReadRecord(ledger, 'bob', guardSecret, { allowSpecialAbilities: true }), true, 'Direct 1-hop link B->C allowed');
  assert.equal(canPeerReadRecord(ledger, 'amy', guardSecret, { allowSpecialAbilities: true }), false, 'Recursive 2-hop link A->B->C MUST be denied');
});

test('E10: Learning a floor-100 event for the first time at floor 300 triggers a fresh reflection', () => {
  const ledger = makeLedger();
  ledger.peers.amy.lastReflectedFloor = 250;
  applyObserverDelta(ledger, 100, {
    frame: 'present',
    observations: [{ id: 'obs_100', fact: '百楼旧案：账房失窃五千两', visibility: 'private_to_subset', salience: 0.9, knownBy: ['bob'] }],
  }, { swipeId: 0 });

  assert.equal(evaluatePeerReflectionNeed(ledger, 'amy').shouldReflect, false);

  applyObserverDelta(ledger, 300, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_100', fromPeerId: 'bob', toPeerIds: ['amy'], mode: 'truth' }],
  }, { swipeId: 0 });

  const vis = buildPerPeerVisibleInput(ledger, 'amy');
  assert.ok(vis.newObservations.some(o => o.id === 'obs_100'), 'Delayed discovery at floor 300 must enter newObservations');
  assert.equal(evaluatePeerReflectionNeed(ledger, 'amy').shouldReflect, true);
});

test('E11: Deep rollback across >200 epistemic changes restores exact initial state without 200-cap truncation', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    observations: [{
      id: 'obs_deep',
      fact: '真相内容',
      visibility: 'private_to_subset',
      knownBy: ['bob'],
      beliefOverrides: { amy: { content: '初始误信第1楼', sourceType: 'hearsay', floor: 1 } },
    }],
  }, { swipeId: 0 });

  for (let f = 2; f <= 220; f++) {
    applyReflectorUpdate(ledger, {
      peerReflections: [{
        peerId: 'amy',
        status: 'updated',
        beliefTransitions: [{ obsId: 'obs_deep', nextStatus: f % 2 === 0 ? 'doubted' : 'denied' }],
      }],
    }, { currentFloor: f });
  }

  const obs = ledger.observations.find(o => o.id === 'obs_deep');
  assert.equal(obs._epistemicBackups.length, 219, 'Must retain all >200 backups without truncation');

  truncateFromFloor(ledger, 2);
  assert.equal(obs.beliefOverrides?.amy?.content, '初始误信第1楼');
  assert.equal(obs.beliefOverrides?.amy?.status, undefined);
  assert.equal(obs._epistemicBackups, undefined);
});

test('E12: Rollback after mergePeerAliases cleanly restores merged peer epistemic state', () => {
  const ledger = makeLedger();
  ledger.peers.amy_alias = { id: 'amy_alias', name: '艾琳姑娘', tier: 'transient', status: 'active', sourceFloor: 5 };
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [{ id: 'obs_m', fact: '城门密令', visibility: 'private_to_subset', knownBy: ['bob'] }],
  }, { swipeId: 0 });

  applyObserverDelta(ledger, 20, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_m', fromPeerId: 'bob', toPeerIds: ['amy_alias'], mode: 'truth' }],
  }, { swipeId: 0 });

  mergePeerAliases(ledger, 'amy_alias', 'amy');
  const obs = ledger.observations.find(o => o.id === 'obs_m');
  assert.ok(obs.knownBy.includes('amy'));
  assert.equal(obs.knowledgeMeta?.amy?.acquiredFloor, 20);

  truncateFromFloor(ledger, 20);
  assert.ok(!obs.knownBy.includes('amy'), 'Rollback after peer merge must remove acquired knowledge');
  assert.equal(obs.knowledgeMeta?.amy, undefined);
});

test('E13: Swipe replacement cleanly rolls back floor epistemic transfers and applies new swipe', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 5, {
    frame: 'present',
    observations: [{ id: 'obs_sw', fact: '密室机关', visibility: 'private_to_subset', knownBy: ['bob'] }],
  }, { swipeId: 0 });

  // Swipe 0 on floor 15 tells Amy
  applyObserverDelta(ledger, 15, {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_sw', fromPeerId: 'bob', toPeerIds: ['amy'], mode: 'truth' }],
  }, { swipeId: 0 });
  const obs = ledger.observations.find(o => o.id === 'obs_sw');
  assert.ok(obs.knownBy.includes('amy'));

  // Swipe replaced -> truncate floor 15 & commit swipe 1 (Bob stays silent)
  truncateFromFloor(ledger, 15);
  applyObserverDelta(ledger, 15, {
    frame: 'present',
    observations: [{ id: 'obs_15_sw1', fact: '鲍勃岔开了话题', visibility: 'spoken', knownBy: ['user', 'amy', 'bob'] }],
  }, { swipeId: 1 });
  assert.ok(!obs.knownBy.includes('amy'), 'Swipe replacement must remove old swipe knowledge transfer');
});

test('E14: Legacy save compatibility — missing knowledgeScope/knowledgeMeta and old _resolvedBeliefBackups roll back cleanly without double-restore', () => {
  const ledger = makeLedger();
  ledger.observations.push({
    id: 'obs_legacy',
    sourceFloor: 10,
    fact: '旧档真相',
    visibility: 'private_to_subset',
    knownBy: ['user', 'amy'],
    _resolvedBeliefBackups: [{
      floor: 20,
      peerId: 'amy',
      prevOverride: { content: '旧档误信', sourceType: 'hearsay', floor: 10 },
      hadInKnownBy: false,
    }],
  });

  truncateFromFloor(ledger, 20);
  const obs = ledger.observations.find(o => o.id === 'obs_legacy');
  assert.ok(!obs.knownBy.includes('amy'));
  assert.equal(obs.beliefOverrides?.amy?.content, '旧档误信');
  assert.equal(obs._resolvedBeliefBackups, undefined);
});

test('E15: Repeated identical knowledgeTransfers are idempotent (zero duplicate backups or rumors)', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [{ id: 'obs_idem', fact: '真相', visibility: 'private_to_subset', knownBy: ['bob'] }],
  }, { swipeId: 0 });

  const delta = {
    frame: 'present',
    observations: [],
    knowledgeTransfers: [{ obsId: 'obs_idem', fromPeerId: 'bob', toPeerIds: ['amy'], mode: 'truth' }],
  };
  applyObserverDelta(ledger, 20, delta, { swipeId: 0 });
  applyObserverDelta(ledger, 21, delta, { swipeId: 0 });

  const obs = ledger.observations.find(o => o.id === 'obs_idem');
  assert.equal(obs.knownBy.filter(id => id === 'amy').length, 1);
  assert.equal(obs._epistemicBackups.length, 1, 'Idempotent repeat must not append duplicate backups');
});

test('E16: Dream-frame knowledgeTransfers NEVER pollute reality observations', () => {
  const ledger = makeLedger();
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [{ id: 'obs_real', fact: '现实秘密', visibility: 'private_to_subset', knownBy: ['bob'] }],
  }, { swipeId: 0 });

  applyObserverDelta(ledger, 25, {
    frame: 'dream',
    observations: [{ id: 'obs_dream_25', fact: '梦中鲍勃告诉艾琳一切', frame: 'dream', visibility: 'spoken', knownBy: ['amy', 'bob'] }],
    knowledgeTransfers: [{ obsId: 'obs_real', fromPeerId: 'bob', toPeerIds: ['amy'], mode: 'truth' }],
  }, { swipeId: 0 });

  const obsReal = ledger.observations.find(o => o.id === 'obs_real');
  assert.ok(!obsReal.knownBy.includes('amy'), 'Dream-frame transfer must NEVER grant reality knowledge');
  assert.equal(obsReal.knowledgeMeta, undefined);
});
