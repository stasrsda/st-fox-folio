import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  mergePeerAliases,
  truncateFromFloor,
} from '../src/ledger-store.js';

describe('Batch 3 Task 1: Delta Peer Resolution, Rename-to-Alias, Role Persistence & Rel ID Guard', () => {
  it('resolves same-delta phantom peer IDs matched by name across obs, relations, threads, sceneState, and items (Review Focus #1)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b3_1', boundChatId: 'chat_b3_1' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [{ id: 'peer_didi', name: '林阿弟', role: '主角亲弟弟', tier: 'core' }],
      relations: [{ fromId: 'peer_didi', toId: 'user', label: '亲弟弟', surfaceAttitude: '亲近' }],
    });
    assert.equal(ledger.peers.peer_didi.role, '主角亲弟弟', 'peer.role must be persisted from peerSignals');

    // On floor 5, Observer invents a new phantom ID 'peer_new_didi' for the same name '林阿弟'
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      peerSignals: [{ id: 'peer_new_didi', name: '林阿弟', summary: '帮主角去城西跑腿买药' }],
      observations: [
        {
          id: 'obs_errand',
          fact: '林阿弟去城西药铺帮主角取回止血散。',
          visibility: 'spoken',
          knownBy: ['user', 'peer_new_didi'],
          claims: [{ speaker: 'peer_new_didi', text: '药铺掌柜说药材涨价了' }],
          verifiedQuotes: [{ speaker: 'peer_new_didi', text: '哥，药我买回来了。', verified: true }],
        },
      ],
      relations: [{ fromId: 'peer_new_didi', toId: 'user', label: '亲弟弟', innerAttitude: '信赖' }],
      threads: [
        {
          id: 'th_med',
          title: '药材涨价原因',
          status: 'open',
          involvedPeers: ['user', 'peer_new_didi'],
          knownBy: ['user', 'peer_new_didi'],
        },
      ],
      worldUpdates: {
        sceneState: { location: '林宅', presentPeers: ['peer_new_didi'] },
        items: [{ id: 'itm_med', name: '止血散', status: 'held', owner: 'peer_new_didi' }],
      },
    });

    assert.equal(ledger.peers.peer_new_didi, undefined, 'phantom ID must not create a duplicate peer');
    const obs = ledger.observations.find(o => o.id === 'obs_errand');
    assert.deepEqual(obs.knownBy, ['user', 'peer_didi']);
    assert.equal(obs.claims[0].speaker, 'peer_didi');
    assert.equal(obs.verifiedQuotes[0].speaker, 'peer_didi');
    assert.deepEqual(ledger.threads.find(t => t.id === 'th_med').involvedPeers, ['user', 'peer_didi']);
    assert.deepEqual(ledger.threads.find(t => t.id === 'th_med').knownBy, ['user', 'peer_didi']);
    assert.deepEqual(ledger.worldState.sceneState.presentPeers, ['peer_didi']);
    assert.equal(ledger.worldState.items.find(i => i.id === 'itm_med').owner, 'peer_didi');
    // Only 1 relation edge peer_didi -> user, no phantom edge
    assert.equal(ledger.relations.length, 1);
    assert.equal(ledger.relations[0].fromId, 'peer_didi');
    assert.equal(ledger.relations[0].innerAttitude, '信赖');
  });

  it('preserves old peer name in aliases when peer is renamed so later mentions resolve to same peer (Review Focus #2)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b3_2', boundChatId: 'chat_b3_2' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [{ id: 'peer_didi', name: '阿弟', tier: 'core' }],
    });

    // Rename 阿弟 -> 林小弟
    applyObserverDelta(ledger, 3, {
      frame: 'present',
      peerSignals: [{ id: 'peer_didi', name: '林小弟' }],
    });
    assert.equal(ledger.peers.peer_didi.name, '林小弟');
    assert.ok(ledger.peers.peer_didi.aliases.includes('阿弟'), 'old name must be preserved in aliases');

    // Subsequent floor mentions old name '阿弟' without id -> must resolve to peer_didi, not spawn duplicate
    applyObserverDelta(ledger, 4, {
      frame: 'present',
      peerSignals: [{ name: '阿弟', summary: '又来跑腿了' }],
    });
    const activePeers = Object.values(ledger.peers).filter(p => p && p.status !== 'merged');
    assert.equal(activePeers.length, 1, 'must not spawn duplicate peer when old name is mentioned');
  });

  it('prevents rel.id collision from overwriting a different peer pair (小厮 vs 弟弟 scenario, Review Focus #3)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b3_3', boundChatId: 'chat_b3_3' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_didi', name: '林阿弟', role: '亲弟弟', tier: 'core' },
        { id: 'peer_xiaosi', name: '阿福', role: '家中跑腿小厮', tier: 'recurring' },
      ],
      relations: [
        { id: 'rel_1', fromId: 'peer_didi', toId: 'user', label: '亲弟弟', surfaceAttitude: '亲近喊哥' },
      ],
    });

    // LLM accidentally reuses id: 'rel_1' when writing 阿福(小厮) -> user
    applyObserverDelta(ledger, 2, {
      frame: 'present',
      relations: [
        { id: 'rel_1', fromId: 'peer_xiaosi', toId: 'user', label: '家中跑腿小厮', surfaceAttitude: '恭敬称少爷' },
      ],
    });

    assert.equal(ledger.relations.length, 2, 'must keep both directed relations without overwriting peer_didi -> user');
    const didiRel = ledger.relations.find(r => r.fromId === 'peer_didi' && r.toId === 'user');
    const xiaosiRel = ledger.relations.find(r => r.fromId === 'peer_xiaosi' && r.toId === 'user');
    assert.ok(didiRel, 'peer_didi -> user must survive intact');
    assert.equal(didiRel.label, '亲弟弟');
    assert.ok(xiaosiRel, 'peer_xiaosi -> user must be created separately');
    assert.equal(xiaosiRel.label, '家中跑腿小厮');
    assert.notEqual(xiaosiRel.id, didiRel.id, 'colliding rel.id must be remapped');
  });
});
