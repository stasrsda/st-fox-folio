import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  mergePeerAliases,
  truncateFromFloor,
} from '../src/ledger-store.js';
import { runObserverBatch } from '../src/write-agents.js';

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

describe('Batch 3 Task 2: Complete mergePeerAliases Migration', () => {
  it('rewrites obs.entityIds, lowers sourceFloor/lastReflectedFloor, merges dossier & appearanceHistory, redirects item.holder, and respects primary locks (Review Focus #4)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b3_merge', boundChatId: 'chat_b3_merge' });
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      peerSignals: [
        {
          id: 'peer_shadow',
          name: '黑衣跑腿人',
          role: '暗线接头人',
          appearance: '身着靛蓝短衫，左袖口有补丁',
          summary: '常在城西药铺出没的跑腿少年',
          currentMindset: '警惕',
          currentLocationId: 'loc_west',
        },
      ],
      observations: [
        {
          id: 'obs_shadow_5',
          fact: '黑衣跑腿人在城西递给主角一张密纸。',
          visibility: 'spoken',
          knownBy: ['user', 'peer_shadow'],
        },
      ],
      relations: [
        {
          fromId: 'peer_shadow',
          toId: 'user',
          label: '神秘线人',
          surfaceAttitude: '疏离',
          innerAttitude: '试探',
        },
      ],
      worldUpdates: {
        items: [{ id: 'itm_note', name: '密纸', status: 'held', owner: 'user', holder: 'peer_shadow' }],
      },
    });
    ledger.peers.peer_shadow.lastReflectedFloor = 5;
    ledger.peers.peer_shadow.appearanceHistory = [{ floor: 3, prevValue: '灰布旧袍' }];

    applyObserverDelta(ledger, 50, {
      frame: 'present',
      peerSignals: [{ id: 'peer_real_didi', name: '林阿弟', tier: 'core' }],
      relations: [
        {
          fromId: 'peer_real_didi',
          toId: 'user',
          label: '亲弟弟',
          surfaceAttitude: '亲近',
          userLocked: true,
        },
      ],
    });
    ledger.peers.peer_real_didi.lastReflectedFloor = 50;

    // Verify obs_shadow_5 initially has entityId 'peer:peer_shadow'
    const obsBefore = ledger.observations.find(o => o.id === 'obs_shadow_5');
    assert.ok(obsBefore.entityIds.includes('peer:peer_shadow'));

    const res = mergePeerAliases(ledger, 'peer_shadow', 'peer_real_didi');
    assert.equal(res.merged, true);

    const target = ledger.peers.peer_real_didi;
    // 1. entityIds rewritten
    assert.ok(obsBefore.entityIds.includes('peer:peer_real_didi'), 'obs.entityIds must rewrite peer:source to peer:target');
    assert.ok(!obsBefore.entityIds.includes('peer:peer_shadow'), 'obs.entityIds must not retain merged peer:source');

    // 2. sourceFloor & lastReflectedFloor lowered so truncate(30) does NOT delete target and Reflector does not skip source obs
    assert.equal(target.sourceFloor, 5, 'target.sourceFloor must lower to min(50, 5) = 5');
    assert.equal(target.lastReflectedFloor, 5, 'target.lastReflectedFloor must lower to min(50, 5) = 5');

    // 3. Dossier fields & appearanceHistory merged into empty target fields
    assert.equal(target.appearance, '身着靛蓝短衫，左袖口有补丁');
    assert.equal(target.summary, '常在城西药铺出没的跑腿少年');
    assert.equal(target.role, '暗线接头人');
    assert.equal(target.currentLocationId, 'loc_west');
    assert.equal(target.appearanceHistory.length, 1);

    // 4. item.holder redirected
    const note = ledger.worldState.items.find(i => i.id === 'itm_note');
    assert.equal(note.holder, 'peer_real_didi');

    // 5. Primary userLocked relation NOT overwritten by merged source relation
    const rel = ledger.relations.find(r => r.fromId === 'peer_real_didi' && r.toId === 'user');
    assert.equal(rel.label, '亲弟弟');
    assert.equal(rel.surfaceAttitude, '亲近');
    assert.equal(rel.innerAttitude, '', 'userLocked primary relation must not be mutated by source innerAttitude');

    // 6. Truncating at floor 30 preserves target peer (because sourceFloor is now 5!)
    truncateFromFloor(ledger, 30, { mode: 'delete' });
    assert.ok(ledger.peers.peer_real_didi, 'target peer with merged sourceFloor=5 must survive truncate(30)');
  });
});

describe('Batch 3 Task 3: Capped & Disambiguated Observer knownPeers', () => {
  it('caps knownPeers to <= 40 on a 117-peer ledger while preserving in-scene, text-mentioned, and core peers with role & userRelLabel (Review Focus #5)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b3_117', boundChatId: 'chat_b3_117' });

    // Seed 115 background peers
    for (let i = 1; i <= 115; i++) {
      ledger.peers[`peer_bg_${i}`] = {
        id: `peer_bg_${i}`,
        name: `路人甲_${i}`,
        aliases: [],
        tier: i <= 8 ? 'core' : (i <= 35 ? 'recurring' : 'transient'),
        status: i <= 90 ? 'active' : 'dormant',
        lastSeenFloor: i,
      };
    }

    // Seed 弟弟 (in-scene) and 小厮 (mentioned in text)
    applyObserverDelta(ledger, 10, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_didi', name: '林阿弟', role: '主角亲弟弟', tier: 'core' },
        { id: 'peer_xiaosi', name: '阿福', role: '家中跑腿小厮', tier: 'transient' },
      ],
      relations: [
        { fromId: 'peer_didi', toId: 'user', label: '亲弟弟', surfaceAttitude: '亲近' },
        { fromId: 'peer_xiaosi', toId: 'user', label: '家中跑腿小厮', surfaceAttitude: '恭敬' },
      ],
      worldUpdates: {
        sceneState: { location: '林宅前院', presentPeers: ['peer_didi'] },
      },
    });
    // Make peer_xiaosi old so only text-mention guarantees inclusion!
    ledger.peers.peer_xiaosi.lastSeenFloor = 1;

    const chat = [
      { name: '林阿弟', is_user: false, mes: '开场' },
      { name: '阿福', is_user: false, mes: '阿福端着茶盘快步走进前院，恭敬地递给少爷，林阿弟在一旁笑着搭话。' },
    ];

    let capturedPayload = null;
    await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          capturedPayload = JSON.parse(req.userPrompt);
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    frame: 'present',
                    observations: [{ fact: '阿福给主角端茶，林阿弟在旁搭话。', visibility: 'spoken', knownBy: ['user', 'peer_didi', 'peer_xiaosi'] }],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });

    assert.ok(capturedPayload, 'Observer must have been called');
    const kp = capturedPayload.knownPeers;
    assert.ok(Array.isArray(kp) && kp.length <= 40, `knownPeers must be capped to <= 40, got ${kp?.length}`);

    const didiEntry = kp.find(p => p.id === 'peer_didi');
    const xiaosiEntry = kp.find(p => p.id === 'peer_xiaosi');
    assert.ok(didiEntry, 'in-scene peer_didi must be included');
    assert.ok(xiaosiEntry, 'text-mentioned transient peer_xiaosi must be included');
    assert.equal(didiEntry.role, '主角亲弟弟');
    assert.equal(didiEntry.userRelLabel, '亲弟弟');
    assert.equal(xiaosiEntry.role, '家中跑腿小厮');
    assert.equal(xiaosiEntry.userRelLabel, '家中跑腿小厮');
  });
});
