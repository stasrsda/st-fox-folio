import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
} from '../src/ledger-store.js';
import {
  REFLECTOR_BILLING_MODES,
  buildPerPeerVisibleInput,
  evaluatePeerReflectionNeed,
  validateAndSanitizePeerReflection,
  runDialecticReflector,
} from '../src/write-agents.js';

test('1. Self-owned exclusive inner_only monologue is visible only to owner while blocking user/polluted/other-peer secrets', () => {
  const ledger = createEmptyLedger({ ledgerId: 'refl_v2_inner' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [
      { id: 'p_su', name: '苏清寒', tier: 'core' },
      { id: 'p_lin', name: '林晚', tier: 'recurring' },
    ],
    observations: [
      {
        id: 'obs_su_self',
        category: 'thought',
        visibility: 'inner_only',
        knownBy: ['p_su'],
        fact: '苏清寒暗自盘算三日后独自去城西核查账目。',
      },
      {
        id: 'obs_user_inner',
        category: 'thought',
        visibility: 'inner_only',
        knownBy: ['user'],
        fact: 'USER_SECRET_THOUGHT_DO_NOT_LEAK',
      },
      {
        id: 'obs_polluted_inner',
        category: 'thought',
        visibility: 'inner_only',
        knownBy: ['user', 'p_su'],
        fact: 'POLLUTED_MULTI_PEER_INNER_DO_NOT_LEAK',
      },
    ],
  });

  const suView = buildPerPeerVisibleInput(ledger, 'p_su');
  assert.deepEqual(suView.visibleObservations.map(o => o.id), ['obs_su_self']);

  const linView = buildPerPeerVisibleInput(ledger, 'p_lin');
  assert.deepEqual(linView.visibleObservations, []);
});

test('2. Billing modes (token vs request) apply different salience thresholds, context windows, and 100% physical isolation with NO peer cap', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'refl_v2_billing' });
  ledger.worldState.canonicalOverrides.push({
    id: 'co_1',
    subject: '青州城',
    summary: '青州城已于第5楼封城戒严',
    sourceFloor: 5,
    active: true,
  });
  ledger.epochs.push({
    id: 'ep_1',
    title: '入城初探',
    startFloor: 0,
    endFloor: 5,
    summary: '众人入城后遭遇封城。',
  });

  // Seed 4 core/recurring peers + 1 transient bystander
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    peerSignals: [
      { id: 'p_1', name: '甲', tier: 'core' },
      { id: 'p_2', name: '乙', tier: 'core' },
      { id: 'p_3', name: '丙', tier: 'recurring' },
      { id: 'p_4', name: '丁', tier: 'recurring' },
      { id: 'p_passerby', name: '茶博士', tier: 'transient' },
    ],
    observations: [
      { id: 'obs_m1', category: 'event', visibility: 'spoken', knownBy: ['user', 'p_1', 'p_passerby'], fact: '一起喝茶聊天气。', salience: 0.35 },
    ],
  });
  applyObserverDelta(ledger, 11, {
    frame: 'present',
    observations: [
      { id: 'obs_m2', category: 'event', visibility: 'spoken', knownBy: ['user', 'p_1', 'p_passerby'], fact: '继续喝茶买点心。', salience: 0.35 },
    ],
  });
  applyObserverDelta(ledger, 12, {
    frame: 'present',
    observations: [
      { id: 'obs_m3', category: 'event', visibility: 'spoken', knownBy: ['user', 'p_1'], fact: '在街口顺路买了灯笼。', salience: 0.35 },
    ],
  });
  applyObserverDelta(ledger, 13, {
    frame: 'present',
    observations: [
      { id: 'obs_m4', category: 'event', visibility: 'spoken', knownBy: ['user', 'p_1'], fact: '回客栈点了一桌家常菜。', salience: 0.35 },
    ],
  });

  // Accumulated salience for p_1 = 1.40 -> triggers in 'token' (>=1.2) but NOT in 'request' (<2.4)!
  const tokenNeed = evaluatePeerReflectionNeed(ledger, 'p_1', { billingMode: 'token' });
  const requestNeed = evaluatePeerReflectionNeed(ledger, 'p_1', { billingMode: 'request' });
  const passerbyNeed = evaluatePeerReflectionNeed(ledger, 'p_passerby', { billingMode: 'token' });

  assert.equal(tokenNeed.shouldReflect, true);
  assert.equal(requestNeed.shouldReflect, false);
  assert.equal(passerbyNeed.shouldReflect, false);
  assert.equal(passerbyNeed.reason, 'transient_skipped');

  // Now inject a major spike (0.9) affecting all 4 core/recurring peers -> request mode reflects ALL 4 with 4 physically isolated calls (NO cap!)
  applyObserverDelta(ledger, 20, {
    frame: 'present',
    observations: [
      { id: 'obs_spike', category: 'conflict', visibility: 'spoken', knownBy: ['user', 'p_1', 'p_2', 'p_3', 'p_4'], fact: '密令泄露引发四方拔剑对峙。', salience: 0.9 },
    ],
  });

  const calledPeers = [];
  const capturedPayloads = {};
  const res = await runDialecticReflector({
    ledger,
    currentFloor: 20,
    billingMode: 'request',
    useSalienceGate: true,
    apiConfig: {
      maxRetries: 0,
      customTransport: async req => {
        const body = JSON.parse(req.userPrompt);
        calledPeers.push(body.peer.id);
        capturedPayloads[body.peer.id] = body;
        return {
          choices: [{ message: { content: JSON.stringify({ peerId: body.peer.id, status: 'no_new_anomaly' }) }, finish_reason: 'stop' }],
        };
      },
    },
  });

  assert.equal(res.ran, true);
  assert.equal(res.billingMode, REFLECTOR_BILLING_MODES.request.id);
  assert.deepEqual(calledPeers.sort(), ['p_1', 'p_2', 'p_3', 'p_4']);
  // Verify macro worldCanonicalFacts were included & internal metadata stripped
  assert.ok(capturedPayloads.p_1.worldCanonicalFacts.some(f => f.includes('青州城已于第5楼封城戒严')));
  assert.ok(capturedPayloads.p_1.worldCanonicalFacts.some(f => f.includes('入城初探')));
  assert.equal(capturedPayloads.p_1.newEventsSinceLastReflect.some(e => e.id === 'obs_spike'), true);
  assert.equal('lockedFields' in capturedPayloads.p_1.newEventsSinceLastReflect[0], false);

  // Per-peer lastReflectedFloor is recorded even on no_new_anomaly so re-running immediately makes 0 calls!
  assert.equal(ledger.peers.p_1.lastReflectedFloor, 20);
  let secondCalls = 0;
  const res2 = await runDialecticReflector({
    ledger,
    currentFloor: 20,
    billingMode: 'request',
    useSalienceGate: true,
    apiConfig: {
      maxRetries: 0,
      customTransport: async () => {
        secondCalls++;
        return { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] };
      },
    },
  });
  assert.equal(secondCalls, 0);
  assert.equal(res2.ran, false);

  // Truncating at floor 15 rolls back peer.lastReflectedFloor cleanly to 14
  truncateFromFloor(ledger, 15, { mode: 'refill' });
  assert.equal(ledger.peers.p_1.lastReflectedFloor, 14);
});

test('3. Dialectic guardrails block ungrounded evidence IDs, AI purple prose clichés, instant high-knot forgiveness, and single-floor habits', () => {
  const visibleInput = {
    visibleObservations: [
      { id: 'obs_real_1', sourceFloor: 42, fact: '苏清寒发现user隐瞒伤势。' },
    ],
  };
  const existingRelations = [
    {
      fromId: 'p_su',
      toId: 'user',
      openKnots: [
        { id: 'knot_high', desc: '怀疑对方故意隐瞒灭门真相', intensity: 'high', status: 'open' },
      ],
      sharedHabits: [],
    },
  ];

  // (a) Hallucinated/cross-peer evidenceObsIds -> downgraded to no_new_anomaly
  const hallucinated = validateAndSanitizePeerReflection(
    {
      peerId: 'p_su',
      status: 'updated',
      dialecticCheck: { evidenceObsIds: ['obs_other_peer_secret'], counterCheck: '无', verdict: 'shift' },
      currentMindset: '突然知道别处秘密',
    },
    { visibleInput, existingRelations },
  );
  assert.equal(hallucinated.status, 'no_new_anomaly');
  assert.ok(hallucinated.blockedReasons.includes('ungrounded_evidence_ids'));

  // (b) Clichés dropped, high-intensity knot resolve without reason blocked, 1-floor habit blocked
  const guarded = validateAndSanitizePeerReflection(
    {
      peerId: 'p_su',
      status: 'updated',
      dialecticCheck: { evidenceObsIds: ['obs_real_1'], counterCheck: '', verdict: 'shift' },
      currentMindset: '心中泛起一丝不易察觉的涟漪，五味杂陈',
      relationUpdates: [
        {
          fromId: 'p_su',
          toId: 'user',
          surfaceAttitude: '神色莫测',
          innerAttitude: '因隐瞒旧伤仍存戒心',
          openKnots: [
            { id: 'knot_high', status: 'resolved' }, // No resolvedReason & no counterCheck -> BLOCKED!
          ],
          sharedHabits: [
            { cue: '皱眉', behavior: '倒茶', evidenceFloors: [42] }, // Only 1 floor -> BLOCKED!
            { cue: '换左手端茶', behavior: '盯住手腕', evidenceFloors: [18, 42] }, // 2 floors -> KEPT!
          ],
        },
      ],
    },
    { visibleInput, existingRelations },
  );
  assert.equal(guarded.status, 'updated');
  assert.equal(guarded.parsed.currentMindset, undefined);
  assert.equal(guarded.parsed.relationUpdates[0].surfaceAttitude, undefined);
  assert.equal(guarded.parsed.relationUpdates[0].innerAttitude, '因隐瞒旧伤仍存戒心');
  assert.equal(guarded.parsed.relationUpdates[0].openKnots.length, 0);
  assert.equal(guarded.parsed.relationUpdates[0].sharedHabits.length, 1);
  assert.equal(guarded.parsed.relationUpdates[0].sharedHabits[0].cue, '换左手端茶');
  assert.ok(guarded.blockedReasons.some(r => r.includes('high_knot_resolve_blocked')));
  assert.ok(guarded.blockedReasons.includes('habit_insufficient_evidence'));

  // (c) High-intensity knot WITH explicit resolvedReason IS allowed to resolve
  const validResolve = validateAndSanitizePeerReflection(
    {
      peerId: 'p_su',
      status: 'updated',
      dialecticCheck: { evidenceObsIds: ['obs_real_1'], counterCheck: '当面交出实证并解释清楚', verdict: 'resolve' },
      relationUpdates: [
        {
          fromId: 'p_su',
          toId: 'user',
          openKnots: [
            { id: 'knot_high', status: 'resolved', resolvedReason: '第42楼主角出示密信澄清当年并非背叛' },
          ],
        },
      ],
    },
    { visibleInput, existingRelations },
  );
  assert.equal(validResolve.parsed.relationUpdates[0].openKnots.length, 1);
  assert.equal(validResolve.parsed.relationUpdates[0].openKnots[0].status, 'resolved');
});

test('4. Reflector incrementally maintains secretsWithheldAdd/Remove, debtsAndPromisesAdd/Remove, and sharedHabits', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'refl_v2_rel_ops' });
  applyObserverDelta(ledger, 18, {
    frame: 'present',
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
    observations: [
      { id: 'obs_18', category: 'conflict', visibility: 'spoken', knownBy: ['user', 'p_su'], fact: '苏清寒递茶时注意到user换左手。', salience: 0.85 },
    ],
    relations: [
      {
        fromId: 'p_su',
        toId: 'user',
        label: '师姐',
        secretsWithheld: ['认出了黑衣人佩刀纹样', '私藏半张残图'],
        debtsAndPromises: ['欠user荒庙挡刀之恩'],
      },
    ],
  });

  const res = await runDialecticReflector({
    ledger,
    currentFloor: 42,
    billingMode: 'token',
    apiConfig: {
      maxRetries: 0,
      customTransport: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                peerId: 'p_su',
                status: 'updated',
                dialecticCheck: { evidenceObsIds: ['obs_18'], counterCheck: '两次证据确凿', verdict: 'shift' },
                currentMindset: '担忧旧伤，暂不拆穿',
                relationUpdates: [
                  {
                    fromId: 'p_su',
                    toId: 'user',
                    secretsWithheldAdd: ['暗中托人查验药铺账册'],
                    secretsWithheldRemove: ['私藏半张残图'],
                    debtsAndPromisesAdd: ['约定三日后共赴西山'],
                    debtsAndPromisesRemove: ['荒庙挡刀之恩'],
                    sharedHabits: [
                      { cue: '换左手端茶', behavior: '皱眉盯住手腕但未必点破', evidenceFloors: [18, 42] },
                    ],
                  },
                ],
              }),
            },
            finish_reason: 'stop',
          },
        ],
      }),
    },
  });

  assert.equal(res.ran, true);
  const rel = ledger.relations.find(r => r.fromId === 'p_su' && r.toId === 'user');
  assert.ok(rel.secretsWithheld.includes('认出了黑衣人佩刀纹样'));
  assert.ok(rel.secretsWithheld.includes('暗中托人查验药铺账册'));
  assert.ok(!rel.secretsWithheld.includes('私藏半张残图'));
  assert.ok(rel.debtsAndPromises.includes('约定三日后共赴西山'));
  assert.ok(!rel.debtsAndPromises.some(d => d.includes('荒庙挡刀之恩')));
  assert.equal(rel.sharedHabits.length, 1);
  assert.deepEqual(rel.sharedHabits[0].evidenceFloors, [18, 42]);
});
