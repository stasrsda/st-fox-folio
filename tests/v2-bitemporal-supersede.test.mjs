import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
  mergePeerAliases,
} from '../src/ledger-store.js';
import { createReadTools } from '../src/read-tools.js';
import {
  buildObserverSystemPrompt,
  buildPerPeerVisibleInput,
} from '../src/write-agents.js';
import {
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
} from '../src/compiler.js';
import { hybridLocalRetrieveObservations } from '../src/local-search.js';
import { buildDynamicWorldbookData } from '../src/worldbook-sync.js';
import { computeFingerprint } from '../src/message-key.js';

describe('Bi-Temporal supersedes & Automatic Misbelief (beliefOverrides) Resolution', () => {
  it('1. applyObserverDelta marks supersededBy & supersededFloor, persists supersedesObsIds, and respects userLocked / field locks', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_1', boundChatId: 'chat_bt_1' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [{ id: 'peer_a', name: '林知夏', tier: 'core' }],
      observations: [
        {
          id: 'obs_old',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '林知夏目前暂居城东客栈',
        },
        {
          id: 'obs_locked',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '城东药铺账本由林知夏亲自保管',
          userLocked: true,
        },
        {
          id: 'obs_field_locked',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '北门守卫每逢亥时换班',
          lockedFields: ['supersededBy'],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    applyObserverDelta(ledger, 6, {
      observations: [
        {
          id: 'obs_new',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '林知夏已搬离城东客栈，迁入城西别院',
          supersedesObsIds: ['obs_old', 'obs_locked', 'obs_field_locked', 'obs_new'],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f6') });

    const obsOld = ledger.observations.find(o => o.id === 'obs_old');
    const obsLocked = ledger.observations.find(o => o.id === 'obs_locked');
    const obsFieldLocked = ledger.observations.find(o => o.id === 'obs_field_locked');
    const obsNew = ledger.observations.find(o => o.id === 'obs_new');

    assert.equal(obsOld.supersededBy, 'obs_new');
    assert.equal(obsOld.supersededFloor, 6);
    assert.equal(obsLocked.supersededBy, undefined, 'userLocked observation must not be superseded');
    assert.equal(obsFieldLocked.supersededBy, undefined, 'field-locked supersededBy must not be mutated');
    assert.equal(obsNew.supersededBy, undefined, 'observation must not supersede itself');
    assert.deepEqual(obsNew.supersedesObsIds, ['obs_old', 'obs_locked', 'obs_field_locked']);

    // Locked existing observation must not enqueue supersedesObsIds side effects on update
    applyObserverDelta(ledger, 7, {
      observations: [
        {
          id: 'obs_locked',
          fact: '试图覆盖已锁定观察并附带supersedes',
          supersedesObsIds: ['obs_new'],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f7') });
    assert.equal(obsNew.supersededBy, undefined, 'userLocked existing obs update must not enqueue supersedesObsIds side effects');
  });

  it('2. superseded observations are excluded from compiler, Reflector visible input, and default local-search, while preserved in includeSuperseded:true and annotated in worldbook', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_2', boundChatId: 'chat_bt_2' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [{ id: 'peer_a', name: '林知夏', tier: 'core' }],
      observations: [
        {
          id: 'obs_old_loc',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '林知夏在青竹轩养伤，拒绝见客',
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    applyObserverDelta(ledger, 5, {
      observations: [
        {
          id: 'obs_new_loc',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '林知夏伤愈离开青竹轩，已前往太医院复职',
          supersedes: ['obs_old_loc'],
        },
        {
          id: 'obs_post_old',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '城西渡口因暴雨暂时封航',
        },
      ],
    }, { floorFingerprint: computeFingerprint('f5') });

    applyObserverDelta(ledger, 8, {
      observations: [
        {
          id: 'obs_post_new',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '城西渡口雨停后已恢复通航',
          supersedesObsIds: ['obs_post_old'],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f8') });

    // Static prefix snapshot (recentWindow: 0 so floors <= lastArchivedFloor are included)
    const staticSnap = compileStaticPrefixSnapshot(ledger, { recentWindow: 0, budgetTokens: 4000 });
    assert.ok(!staticSnap.text.includes('林知夏在青竹轩养伤'), 'superseded obs must be excluded from static prefix');
    assert.ok(staticSnap.text.includes('已前往太医院复职'), 'active superseding obs must remain in static prefix');

    // Dynamic injection post-checkpoint deltas (checkpoint at floor 4 -> floors 5..8)
    const dyn = compileDynamicInjection({ ledger, options: { checkpointFloor: 4 } });
    assert.ok(!dyn.text.includes('暂时封航'), 'superseded post-checkpoint obs must be excluded from dynamic injection');
    assert.ok(dyn.text.includes('已恢复通航'), 'active post-checkpoint obs must be included in dynamic injection');

    // Per-peer Reflector visible input
    const visible = buildPerPeerVisibleInput(ledger, 'peer_a');
    const visibleIds = visible.visibleObservations.map(o => o.id);
    assert.ok(!visibleIds.includes('obs_old_loc'), 'superseded obs must be excluded from buildPerPeerVisibleInput');
    assert.ok(!visibleIds.includes('obs_post_old'), 'superseded obs must be excluded from buildPerPeerVisibleInput');
    assert.ok(visibleIds.includes('obs_new_loc'));
    assert.ok(visibleIds.includes('obs_post_new'));

    // Local search: default excludes superseded, includeSuperseded: true includes them
    const defaultHits = hybridLocalRetrieveObservations('青竹轩养伤 拒绝见客', ledger, { topK: 6 });
    assert.ok(!defaultHits.some(h => h.obs.id === 'obs_old_loc'), 'default local search must exclude superseded obs');

    const withSupersededHits = hybridLocalRetrieveObservations('青竹轩养伤 拒绝见客', ledger, {
      topK: 6,
      includeSuperseded: true,
    });
    assert.ok(withSupersededHits.some(h => h.obs.id === 'obs_old_loc'), 'includeSuperseded:true must return superseded obs');

    // Worldbook peer dossier keeps superseded observation annotated with [已过时·#5楼更新]
    const wb = buildDynamicWorldbookData(ledger);
    const peerEntry = Object.values(wb.entries).find(e => e.comment && e.comment.includes('林知夏'));
    assert.ok(peerEntry, 'peer worldbook entry should exist');
    assert.ok(
      peerEntry.content.includes('[已过时·#5楼更新]') && peerEntry.content.includes('林知夏在青竹轩养伤'),
      `expected superseded annotation in worldbook, got:\n${peerEntry.content}`,
    );

    // Observer system prompt mentions supersedesObsIds and resolvesBeliefs
    const sysPrompt = buildObserverSystemPrompt(true);
    assert.ok(sysPrompt.includes('supersedesObsIds'), 'Observer system prompt must mention supersedesObsIds');
    assert.ok(sysPrompt.includes('resolvesBeliefs'), 'Observer system prompt must mention resolvesBeliefs');
  });

  it('3. resolvesBeliefs clears beliefOverrides, promotes peer into knownBy, records _resolvedBeliefBackups, and respects locks', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_3', boundChatId: 'chat_bt_3' });

    applyObserverDelta(ledger, 3, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', tier: 'core' },
        { id: 'peer_c', name: '顾沉', tier: 'recurring' },
      ],
      observations: [
        {
          id: 'obs_poison',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_a'],
          fact: '药罐里下的是断肠草，并非厨房误放盐巴',
          beliefOverrides: {
            peer_b: { content: '误以为只是厨房误放盐巴', sourceType: 'rumor_false' },
            peer_c: { content: '误以为是药材受潮发霉', sourceType: 'inferred' },
          },
        },
        {
          id: 'obs_locked_belief',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user'],
          fact: '密信藏在茶罐夹层',
          beliefOverrides: {
            peer_b: { content: '以为密信已经烧毁', sourceType: 'hearsay' },
          },
          userLocked: true,
        },
      ],
    }, { floorFingerprint: computeFingerprint('f3') });

    // Floor 7: resolve peer_b only (by name '苏晚棠') on obs_poison, and attempt locked obs
    applyObserverDelta(ledger, 7, {
      observations: [
        {
          id: 'obs_reveal_b',
          category: 'event',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a', 'peer_b'],
          fact: '林知夏向苏晚棠出示毒草残渣，澄清了盐巴传闻',
          resolvesBeliefs: [
            { obsId: 'obs_poison', peerIds: ['苏晚棠'] },
            { obsId: 'obs_locked_belief', peerIds: ['peer_b'] },
          ],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f7') });

    const obsPoison = ledger.observations.find(o => o.id === 'obs_poison');
    const obsLocked = ledger.observations.find(o => o.id === 'obs_locked_belief');

    assert.equal(obsPoison.beliefOverrides.peer_b, undefined, 'peer_b beliefOverride should be removed');
    assert.ok(obsPoison.beliefOverrides.peer_c, 'peer_c beliefOverride should remain intact');
    assert.ok(obsPoison.knownBy.includes('peer_b'), 'peer_b should be promoted to knownBy');
    assert.ok(!obsPoison.knownBy.includes('peer_c'), 'peer_c should not yet be in knownBy');
    assert.ok(Array.isArray(obsPoison._resolvedBeliefBackups));
    assert.equal(obsPoison._resolvedBeliefBackups.length, 1);
    assert.equal(obsPoison._resolvedBeliefBackups[0].floor, 7);
    assert.equal(obsPoison._resolvedBeliefBackups[0].peerId, 'peer_b');
    assert.equal(obsPoison._resolvedBeliefBackups[0].hadInKnownBy, false);
    assert.equal(obsPoison._resolvedBeliefBackups[0].prevOverride.content, '误以为只是厨房误放盐巴');

    // Locked obs must remain untouched
    assert.ok(obsLocked.beliefOverrides.peer_b, 'userLocked obs beliefOverride must not be cleared');

    // Epistemic isolation: buildPerPeerVisibleInput must strip _resolvedBeliefBackups in BOTH knowsTruth and override branches
    const viewA = buildPerPeerVisibleInput(ledger, 'peer_a');
    const obsForA = viewA.visibleObservations.find(o => o.id === 'obs_poison');
    assert.ok(obsForA, 'peer_a should see obs_poison');
    assert.equal(obsForA._resolvedBeliefBackups, undefined, 'knowsTruth branch must strip _resolvedBeliefBackups');

    const viewC = buildPerPeerVisibleInput(ledger, 'peer_c');
    const obsForC = viewC.visibleObservations.find(o => o.id === 'obs_poison');
    assert.ok(obsForC, 'peer_c should see distorted override for obs_poison');
    assert.equal(obsForC.isDistortedBelief, true);
    assert.equal(obsForC._resolvedBeliefBackups, undefined, 'override branch must strip _resolvedBeliefBackups');

    // Floor 9: top-level delta.resolvesBeliefs with omitted peerIds resolves all remaining keys
    applyObserverDelta(ledger, 9, {
      observations: [
        {
          id: 'obs_reveal_all',
          category: 'event',
          visibility: 'spoken',
          knownBy: ['user', 'peer_c'],
          fact: '顾沉得知断肠草真相',
        },
      ],
      resolvesBeliefs: [{ obsId: 'obs_poison' }],
    }, { floorFingerprint: computeFingerprint('f9') });

    assert.equal(obsPoison.beliefOverrides, undefined, 'empty beliefOverrides object should be deleted');
    assert.ok(obsPoison.knownBy.includes('peer_c'), 'peer_c should be promoted to knownBy');
    assert.equal(obsPoison._resolvedBeliefBackups.length, 2);
  });

  it('4. Rollback safety: truncateFromFloor cleanly restores supersededBy=null AND resolved beliefOverrides & knownBy', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_4', boundChatId: 'chat_bt_4' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_old',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '城北粮仓封锁中',
          beliefOverrides: {
            peer_b: { content: '误以为城北粮仓失火烧空', sourceType: 'rumor_false' },
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    applyObserverDelta(ledger, 6, {
      observations: [
        {
          id: 'obs_new',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a', 'peer_b'],
          fact: '城北粮仓已开仓放粮，苏晚棠亲眼确认并未失火',
          supersedesObsIds: ['obs_old'],
          resolvesBeliefs: [{ obsId: 'obs_old', peerIds: ['peer_b'] }],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f6') });

    const obsOld = ledger.observations.find(o => o.id === 'obs_old');
    assert.equal(obsOld.supersededBy, 'obs_new');
    assert.equal(obsOld.supersededFloor, 6);
    assert.equal(obsOld.beliefOverrides, undefined);
    assert.ok(obsOld.knownBy.includes('peer_b'));

    // Truncate from floor 6 -> obs_new removed, obs_old fully restored
    truncateFromFloor(ledger, 6, { mode: 'delete' });

    assert.equal(ledger.observations.find(o => o.id === 'obs_new'), undefined);
    const restoredOld = ledger.observations.find(o => o.id === 'obs_old');
    assert.ok(restoredOld, 'obs_old must survive truncation from floor 6');
    assert.equal(restoredOld.supersededBy, null, 'supersededBy must be reset to null');
    assert.equal(restoredOld.supersededFloor, null, 'supersededFloor must be reset to null');
    assert.ok(restoredOld.beliefOverrides?.peer_b, 'peer_b beliefOverride must be restored');
    assert.equal(restoredOld.beliefOverrides.peer_b.content, '误以为城北粮仓失火烧空');
    assert.equal(restoredOld.beliefOverrides.peer_b.sourceType, 'rumor_false');
    assert.ok(!restoredOld.knownBy.includes('peer_b'), 'peer_b must be removed from knownBy since hadInKnownBy was false');
    assert.equal(restoredOld._resolvedBeliefBackups, undefined, '_resolvedBeliefBackups should be deleted when empty');
  });

  it('5. Read tools search_ledger excludes superseded observations by default and includes them with supersededBy/supersededFloor when includeSuperseded: true', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_5', boundChatId: 'chat_bt_5' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [{ id: 'peer_a', name: '林知夏', tier: 'core' }],
      observations: [
        {
          id: 'obs_old_inn',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '林知夏暂住东市客栈二楼',
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    applyObserverDelta(ledger, 5, {
      observations: [
        {
          id: 'obs_new_manor',
          category: 'state',
          visibility: 'spoken',
          knownBy: ['user', 'peer_a'],
          fact: '林知夏已迁入西城别院',
          supersedesObsIds: ['obs_old_inn'],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f5') });

    const tools = createReadTools({ ledger });
    const defaultRes = JSON.parse(await tools.executeTool('search_ledger', { query: '东市客栈' }));
    assert.equal(
      defaultRes.hits.some(h => h.id === 'obs_old_inn'),
      false,
      'search_ledger must exclude superseded observations by default',
    );

    const includedRes = JSON.parse(await tools.executeTool('search_ledger', {
      query: '东市客栈',
      includeSuperseded: true,
    }));
    const oldHit = includedRes.hits.find(h => h.id === 'obs_old_inn');
    assert.ok(oldHit, 'search_ledger with includeSuperseded: true must return superseded obs');
    assert.equal(oldHit.supersededBy, 'obs_new_manor');
    assert.equal(oldHit.supersededFloor, 5);
  });

  it('6. Non-present frames (dream/flashback/hypothetical/ooc) must NOT supersede present observations or clear beliefOverrides', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_6', boundChatId: 'chat_bt_6' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_present_fact',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_a'],
          fact: '密道入口藏在祠堂供桌下方',
          beliefOverrides: {
            peer_b: { content: '误以为密道在后山枯井', sourceType: 'rumor_false' },
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    applyObserverDelta(ledger, 4, {
      frame: 'dream',
      observations: [
        {
          id: 'obs_dream_reveal',
          frame: 'dream',
          category: 'event',
          visibility: 'spoken',
          knownBy: ['user', 'peer_b'],
          fact: '梦中苏晚棠发现了祠堂密道并以为入口已被封死',
          supersedesObsIds: ['obs_present_fact'],
          resolvesBeliefs: [{ obsId: 'obs_present_fact', peerIds: ['peer_b'] }],
        },
      ],
      supersedes: ['obs_present_fact'],
      resolvesBeliefs: [{ obsId: 'obs_present_fact', peerIds: ['peer_b'] }],
    }, { floorFingerprint: computeFingerprint('f4') });

    const presentObs = ledger.observations.find(o => o.id === 'obs_present_fact');
    assert.equal(presentObs.supersededBy, undefined, 'dream frame must not supersede a present observation');
    assert.equal(presentObs.supersededFloor, undefined);
    assert.ok(presentObs.beliefOverrides?.peer_b, 'dream frame must not wipe beliefOverrides');
    assert.equal(presentObs.beliefOverrides.peer_b.content, '误以为密道在后山枯井');
    assert.ok(!presentObs.knownBy.includes('peer_b'), 'dream frame must not promote peer_b into knownBy');
  });

  it('7. mergePeerAliases redirects _resolvedBeliefBackups[].peerId so truncateFromFloor restores beliefOverrides[canonicalTargetId]', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bt_7', boundChatId: 'chat_bt_7' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [
        { id: 'peer_alias', name: '蒙面剑客', tier: 'recurring' },
        { id: 'peer_real', name: '谢云澜', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_secret_map',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user'],
          fact: '边关布防图藏在镇北侯府书房',
          beliefOverrides: {
            peer_alias: {
              content: '误以为布防图已被烧毁',
              sourceType: 'rumor_false',
              sourcePeerId: 'peer_alias',
            },
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    // Floor 5: resolve belief for peer_alias
    applyObserverDelta(ledger, 5, {
      observations: [
        {
          id: 'obs_reveal_map',
          category: 'event',
          visibility: 'spoken',
          knownBy: ['user', 'peer_alias'],
          fact: '蒙面剑客得知布防图仍在镇北侯府书房',
          resolvesBeliefs: [{ obsId: 'obs_secret_map', peerIds: ['peer_alias'] }],
        },
      ],
    }, { floorFingerprint: computeFingerprint('f5') });

    // Merge peer_alias -> peer_real
    const mergeRes = mergePeerAliases(ledger, 'peer_alias', 'peer_real');
    assert.equal(mergeRes.merged, true);

    // Truncate from floor 5 -> should restore beliefOverrides['peer_real'] cleanly
    truncateFromFloor(ledger, 5, { mode: 'delete' });

    const obs = ledger.observations.find(o => o.id === 'obs_secret_map');
    assert.ok(obs.beliefOverrides?.peer_real, 'beliefOverrides[peer_real] must be restored after merge + truncate');
    assert.equal(obs.beliefOverrides.peer_alias, undefined, 'stale sourcePeerId key must not be resurrected');
    assert.equal(obs.beliefOverrides.peer_real.content, '误以为布防图已被烧毁');
    assert.equal(obs.beliefOverrides.peer_real.sourcePeerId, 'peer_real');
    assert.ok(!obs.knownBy.includes('peer_real'), 'peer_real must be removed from knownBy on rollback');
  });
});
