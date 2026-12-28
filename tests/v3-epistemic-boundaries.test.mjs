import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
} from '../src/ledger-store.js';
import {
  projectObservationForPeer,
} from '../src/epistemic-policy.js';
import {
  runDialecticReflector,
  validateAndSanitizePeerReflection,
} from '../src/write-agents.js';
import { compileDynamicInjection } from '../src/compiler.js';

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

function fixture() {
  const ledger = makeLedger();
  ledger.observations.push({
    id: 'obs_1', fact: 'BOB_ONLY', frame: 'present', sourceFloor: 1, salience: 0.95,
    visibility: 'private_to_subset', knowledgeScope: 'subset_private', knownBy: ['bob'],
    knowledgeMeta: { bob: { stance: 'doubted', acquiredFloor: 1 } },
  });
  return ledger;
}

test('D1 keeps disputed facts and personal alternatives out of shared scenes', () => {
  const ledger = fixture();
  function render(...ids) {
    ledger.worldState.sceneState.presentPeers = ids;
    return compileDynamicInjection({ ledger, latestUserText: '艾琳 鲍勃', currentChatLength: 4, mode: 'pure_wide_prefix' }).text;
  }
  assert.match(render('bob'), /BOB_ONLY/);
  assert.doesNotMatch(render('bob', 'amy'), /BOB_ONLY/);
  assert.doesNotMatch(render('amy'), /BOB_ONLY/);
  ledger.observations[0].beliefOverrides = { bob: { content: 'PRIVATE_ALTERNATIVE' } };
  assert.match(render('bob'), /PRIVATE_ALTERNATIVE/);
  assert.doesNotMatch(render('bob', 'amy'), /PRIVATE_ALTERNATIVE/);
});

test('private visibility wins over public scope on read and write', () => {
  const ledger = fixture();
  const bad = { ...ledger.observations[0], id: 'obs_2', knowledgeScope: 'public_world' };
  assert.equal(projectObservationForPeer(ledger, bad, 'amy'), null);
  applyObserverDelta(ledger, 2, { frame: 'present', observations: [bad] });
  assert.equal(ledger.observations.find(o => o.id === bad.id).knowledgeScope, 'subset_private');
});

for (const patch of [{ mode: 'typo' }, { evidenceObsIds: ['missing'] }, { evidenceObsIds: ['obs_1'] },
  { fromPeerId: 'merchant', source: 'rumor' }, { fromPeerId: 'ghost' },
  { evidenceObsIds: ['obs_3'] }, { evidenceObsIds: ['obs_4'] },
  { evidenceObsIds: ['obs_5'], basisObsId: 'missing' }]) {
  test('invalid transfer fails locally ' + JSON.stringify(patch), () => {
    const ledger = fixture();
    const transfer = { obsId: 'obs_1', mode: 'truth', fromPeerId: 'bob', toPeerIds: ['amy'] };
    applyObserverDelta(ledger, 3, { frame: 'present',
      observations: [{ id: 'obs_3', fact: '鲍勃向行商转述', knownBy: ['bob', 'merchant'] },
        { id: 'obs_4', fact: '梦中转述', frame: 'dream', knownBy: ['bob', 'amy'] },
        { id: 'obs_5', fact: '现实转述', knownBy: ['bob', 'amy'] }],
      knowledgeTransfers: [{ ...transfer, ...patch }, { ...transfer, toPeerIds: ['merchant'], evidenceObsIds: ['obs_3'] }],
    });
    assert.deepEqual(ledger.observations[0].knownBy, ['bob', 'merchant']);
  });
}

test('rolling across legacy and current snapshots matches staged rollback', () => {
  const ledger = fixture();
  Object.assign(ledger.observations[0], {
    _resolvedBeliefBackups: [{ floor: 10, peerId: 'bob', hadInKnownBy: false, prevOverride: { content: 'old' } }],
    _epistemicBackups: [{ floor: 20, peerId: 'bob', prevInKnownBy: true, prevKnowledgeMeta: null, prevOverride: null, prevConflictRumors: null }],
  });
  const staged = structuredClone(ledger);
  truncateFromFloor(staged, 15);
  truncateFromFloor(staged, 8);
  truncateFromFloor(ledger, 8);
  assert.deepEqual(ledger.observations[0], staged.observations[0]);
  assert.equal(ledger.observations[0].beliefOverrides.bob.content, 'old');
});

test('transitions require complete evidence in the actual prompt window', () => {
  const visibleInput = { visibleObservations: [{ id: 'old' }, { id: 'new' }], newObservations: [{ id: 'new' }], backgroundObservations: [] };
  const result = validateAndSanitizePeerReflection({ status: 'updated', peerId: 'bob',
    beliefTransitions: [[], ['old'], ['new','old'], ['new']].map(evidenceObsIds => ({ obsId: 'new', nextStance: 'doubted', evidenceObsIds })),
  }, { visibleInput });
  assert.deepEqual(result.parsed.beliefTransitions.map(t => t.evidenceObsIds), [['new']]);
});

test('Reflector receives stance and protocol, commits and rolls back model transition', async () => {
  const ledger = fixture();
  ledger.worldState.sceneState.presentPeers = ['bob'];
  let request;
  await runDialecticReflector({ ledger, currentFloor: 20, billingMode: 'request', onlyTouchedPeers: true, enableEpochCompaction: false,
    apiConfig: { maxRetries: 0, customTransport: async req => {
      request = req;
      const updated = { peerId: 'bob', status: 'updated',
        dialecticCheck: { evidenceObsIds: ['obs_1'], counterCheck: '重新核实', verdict: 'shift' },
        beliefTransitions: [{ obsId: 'obs_1', nextStance: 'rejected', evidenceObsIds: ['obs_1'] }] };
      return { choices: [{ message: { content: JSON.stringify(updated) }, finish_reason: 'stop' }] };
    } },
  });
  assert.match(request.systemPrompt, /beliefTransitions/);
  assert.equal(JSON.parse(request.userPrompt).newEventsSinceLastReflect[0].stance, 'doubted');
  assert.equal(ledger.observations[0].knowledgeMeta.bob.stance, 'rejected');
  truncateFromFloor(ledger, 20);
  assert.equal(ledger.observations[0].knowledgeMeta.bob.stance, 'doubted');
});
