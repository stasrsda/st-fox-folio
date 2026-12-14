import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  mergePeerAliases,
} from '../src/ledger-store.js';
import {
  buildObserverSystemPrompt,
  buildPerPeerVisibleInput,
} from '../src/write-agents.js';
import {
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
} from '../src/compiler.js';
import { buildDynamicWorldbookData } from '../src/worldbook-sync.js';
import { computeFingerprint } from '../src/message-key.js';

describe('Per-Peer Epistemic beliefOverrides & conflictRumors', () => {
  it('1. applyObserverDelta persists beliefOverrides & conflictRumors, blocks prototype pollution, resolves canonical peer IDs, and merges updates by ID', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_1', boundChatId: 'chat_ep_1' });

    // Seed peers, including one alias peer that will be merged into peer_b
    applyObserverDelta(ledger, 1, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', aliases: ['晚棠'], tier: 'core' },
        { id: 'peer_b_dup', name: '苏姑娘', tier: 'transient' },
      ],
    }, { floorFingerprint: computeFingerprint('f1') });
    mergePeerAliases(ledger, 'peer_b_dup', 'peer_b');

    // Construct hostile JSON payload with __proto__, constructor, prototype keys
    const hostileOverrides = JSON.parse(JSON.stringify({
      'peer_b_dup': { content: '以为毒药是厨房误放的盐巴', sourceType: 'rumor_false', sourcePeerId: '林知夏' },
      'constructor': { content: 'polluted_ctor', sourceType: 'hearsay' },
      'prototype': { content: 'polluted_proto', sourceType: 'hearsay' },
      'peer_empty': { content: '   ', sourceType: 'inferred' },
      'peer_nonstring': { content: 12345, sourceType: 'hearsay' },
    }));
    Object.defineProperty(hostileOverrides, '__proto__', {
      value: { content: 'polluted_dunder', sourceType: 'rumor_false' },
      enumerable: true,
      configurable: true,
    });

    const hostileRumors = JSON.parse(JSON.stringify({
      '林知夏': [
        { content: '市井疯传药铺掌柜卷款潜逃', sourceType: 'hearsay' },
        { content: '无效类型测试传闻', sourceType: 'made_up_type' },
        { content: '' },
      ],
      'constructor': [{ content: 'bad_ctor_rumor', sourceType: 'hearsay' }],
      'prototype': [{ content: 'bad_proto_rumor', sourceType: 'hearsay' }],
    }));
    Object.defineProperty(hostileRumors, '__proto__', {
      value: [{ content: 'bad_dunder_rumor', sourceType: 'hearsay' }],
      enumerable: true,
      configurable: true,
    });

    applyObserverDelta(ledger, 2, {
      observations: [
        {
          id: 'obs_poison_truth',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_a'],
          fact: '幕后黑手在药罐中下了断肠草',
          beliefOverrides: hostileOverrides,
          conflictRumors: hostileRumors,
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    const obs = ledger.observations.find(o => o.id === 'obs_poison_truth');
    assert.ok(obs, 'observation should be persisted');

    // Prototype pollution check
    assert.equal(({}).content, undefined, 'Object.prototype must not be polluted');
    assert.equal(Object.prototype.hasOwnProperty.call(obs.beliefOverrides, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(obs.beliefOverrides, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(obs.beliefOverrides, 'prototype'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(obs.conflictRumors, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(obs.conflictRumors, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(obs.conflictRumors, 'prototype'), false);

    // Canonical peer ID resolution (merged peer_b_dup -> peer_b, name 林知夏 -> peer_a)
    assert.ok(obs.beliefOverrides.peer_b, 'merged peer_b_dup should resolve to canonical peer_b');
    assert.equal(obs.beliefOverrides.peer_b_dup, undefined);
    assert.equal(obs.beliefOverrides.peer_b.content, '以为毒药是厨房误放的盐巴');
    assert.equal(obs.beliefOverrides.peer_b.sourceType, 'rumor_false');
    assert.equal(obs.beliefOverrides.peer_b.sourcePeerId, 'peer_a');
    assert.equal(obs.beliefOverrides.peer_b.floor, 2);

    // Empty & non-string content stripped
    assert.equal(obs.beliefOverrides.peer_empty, undefined);
    assert.equal(obs.beliefOverrides.peer_nonstring, undefined);

    // conflictRumors resolved by peer name and validated sourceType
    assert.ok(Array.isArray(obs.conflictRumors.peer_a));
    assert.equal(obs.conflictRumors.peer_a.length, 2);
    assert.equal(obs.conflictRumors.peer_a[0].content, '市井疯传药铺掌柜卷款潜逃');
    assert.equal(obs.conflictRumors.peer_a[0].sourceType, 'hearsay');
    assert.equal(obs.conflictRumors.peer_a[1].sourceType, 'distorted');

    // Update existing observation by ID: must merge without dropping existing entries
    applyObserverDelta(ledger, 3, {
      peerSignals: [{ id: 'peer_c', name: '顾沉', tier: 'recurring' }],
      observations: [
        {
          id: 'obs_poison_truth',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_a'],
          fact: '幕后黑手在药罐中下了断肠草',
          beliefOverrides: {
            '顾沉': { content: '怀疑是药材受潮发霉', sourceType: 'inferred' },
          },
          conflictRumors: {
            peer_a: [{ content: '又有人说掌柜躲进了城西破庙', sourceType: 'rumor_false' }],
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f3') });

    assert.equal(obs.beliefOverrides.peer_b.content, '以为毒药是厨房误放的盐巴', 'existing override preserved');
    assert.equal(obs.beliefOverrides.peer_c.content, '怀疑是药材受潮发霉', 'new override merged');
    assert.equal(obs.beliefOverrides.peer_c.sourceType, 'inferred');
    assert.equal(obs.conflictRumors.peer_a.length, 3, 'conflictRumors merged without dropping existing');
  });

  it('2. mergePeerAliases remaps beliefOverrides, sourcePeerId, and conflictRumors without losing data', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_2', boundChatId: 'chat_ep_2' });

    applyObserverDelta(ledger, 1, {
      peerSignals: [
        { id: 'peer_src', name: '蒙面剑客', tier: 'transient' },
        { id: 'peer_tgt', name: '顾沉', tier: 'core' },
        { id: 'peer_other', name: '林知夏', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_move',
          fact: '北境军粮被私下调包',
          knownBy: ['user'],
          beliefOverrides: {
            peer_src: { content: '误以为军粮因暴雨受潮损毁', sourceType: 'hearsay' },
            peer_other: { content: '听蒙面剑客说押运队迷路了', sourceType: 'distorted', sourcePeerId: 'peer_src' },
          },
          conflictRumors: {
            peer_src: [
              { content: '传闻粮车在黑风口遭劫', sourceType: 'rumor_false', floor: 1 },
              { content: '重复传闻内容', sourceType: 'hearsay', floor: 1 },
            ],
            peer_tgt: [
              { content: '重复传闻内容', sourceType: 'hearsay', floor: 1 },
              { content: '目标角色原有传闻', sourceType: 'hearsay', floor: 1 },
            ],
          },
        },
        {
          id: 'obs_preserve_target',
          fact: '密道钥匙藏在佛像底座',
          knownBy: ['user'],
          beliefOverrides: {
            peer_src: { content: '旧马甲的过时误判', sourceType: 'inferred' },
            peer_tgt: { content: '目标角色已有的误信版本', sourceType: 'rumor_false' },
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f1') });

    const mergeRes = mergePeerAliases(ledger, 'peer_src', 'peer_tgt');
    assert.equal(mergeRes.merged, true);
    assert.ok(mergeRes.redirectedCount >= 4, `expected redirectedCount >= 4, got ${mergeRes.redirectedCount}`);

    const obsMove = ledger.observations.find(o => o.id === 'obs_move');
    assert.equal(obsMove.beliefOverrides.peer_src, undefined);
    assert.equal(obsMove.beliefOverrides.peer_tgt.content, '误以为军粮因暴雨受潮损毁');
    assert.equal(obsMove.beliefOverrides.peer_other.sourcePeerId, 'peer_tgt');

    assert.equal(obsMove.conflictRumors.peer_src, undefined);
    assert.equal(obsMove.conflictRumors.peer_tgt.length, 3, 'conflictRumors merged & deduplicated');
    assert.deepEqual(
      obsMove.conflictRumors.peer_tgt.map(r => r.content).sort(),
      ['传闻粮车在黑风口遭劫', '目标角色原有传闻', '重复传闻内容'].sort(),
    );

    const obsPreserve = ledger.observations.find(o => o.id === 'obs_preserve_target');
    assert.equal(obsPreserve.beliefOverrides.peer_src, undefined);
    assert.equal(obsPreserve.beliefOverrides.peer_tgt.content, '目标角色已有的误信版本', 'target existing override must be preserved');
  });

  it('3. buildPerPeerVisibleInput isolates peer_b to distorted belief ONLY while peer_a gets ground truth + peerConflictRumors', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_3', boundChatId: 'chat_ep_3' });

    applyObserverDelta(ledger, 4, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_vault_secret',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_a'],
          fact: '密室暗格里藏着皇室虎符与密诏',
          claims: [{ speaker: 'peer_a', text: '我亲手把皇室虎符锁进暗格' }],
          verifiedQuotes: [
            { speaker: 'peer_a', text: '虎符与密诏绝不能让苏晚棠看见', verified: true, floor: 4 },
          ],
          beliefOverrides: {
            peer_b: {
              content: '暗格里只放着几本发黄的旧账册',
              sourceType: 'rumor_false',
              sourcePeerId: 'peer_a',
            },
          },
          conflictRumors: {
            peer_a: [
              { content: '茶楼传言虎符早在三年前沉入江底', sourceType: 'hearsay', floor: 4 },
            ],
          },
        },
        {
          id: 'obs_inner_only_guard',
          category: 'secret',
          visibility: 'inner_only',
          knownBy: ['user'],
          fact: '主角内心盘算明日离城',
          beliefOverrides: {
            peer_b: { content: '即使有override也不应暴露inner_only', sourceType: 'inferred' },
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f4') });

    // Peer B (NOT in knownBy, has beliefOverride): MUST ONLY see distorted belief
    const viewB = buildPerPeerVisibleInput(ledger, 'peer_b');
    assert.equal(viewB.visibleObservations.length, 1, 'inner_only must remain excluded');
    const obsForB = viewB.visibleObservations[0];
    assert.equal(obsForB.id, 'obs_vault_secret');
    assert.equal(obsForB.fact, '暗格里只放着几本发黄的旧账册');
    assert.equal(obsForB.beliefSourceType, 'rumor_false');
    assert.equal(obsForB.isDistortedBelief, true);
    assert.deepEqual(obsForB.verifiedQuotes, []);
    assert.deepEqual(obsForB.knownBy, ['peer_b']);

    const serializedB = JSON.stringify(viewB);
    assert.ok(!serializedB.includes('皇室虎符'), 'true secret fact must NEVER leak to peer_b');
    assert.ok(!serializedB.includes('密诏'), 'true secret quote must NEVER leak to peer_b');
    assert.ok(!serializedB.includes('三年前沉入江底'), 'peer_a conflictRumor must NEVER leak to peer_b');

    // Original ledger observation must NOT be mutated
    const rawObs = ledger.observations.find(o => o.id === 'obs_vault_secret');
    assert.equal(rawObs.fact, '密室暗格里藏着皇室虎符与密诏');
    assert.equal(rawObs.verifiedQuotes.length, 1);

    // Peer A (in knownBy): gets ground-truth fact + verifiedQuotes + peerConflictRumors
    const viewA = buildPerPeerVisibleInput(ledger, 'peer_a');
    assert.equal(viewA.visibleObservations.length, 1);
    const obsForA = viewA.visibleObservations[0];
    assert.equal(obsForA.fact, '密室暗格里藏着皇室虎符与密诏');
    assert.equal(obsForA.verifiedQuotes.length, 1);
    assert.equal(obsForA.isDistortedBelief, undefined);
    assert.ok(Array.isArray(obsForA.peerConflictRumors));
    assert.equal(obsForA.peerConflictRumors.length, 1);
    assert.equal(obsForA.peerConflictRumors[0].content, '茶楼传言虎符早在三年前沉入江底');

    // Observer system prompt documents beliefOverrides and conflictRumors
    const sysPrompt = buildObserverSystemPrompt(true);
    assert.ok(sysPrompt.includes('beliefOverrides'), 'Observer prompt must document beliefOverrides');
    assert.ok(sysPrompt.includes('conflictRumors'), 'Observer prompt must document conflictRumors');
  });

  it('4. compileStaticPrefixSnapshot and compileDynamicInjection surface [误信/传闻: ...] and misbelief warnings for present peers', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_4', boundChatId: 'chat_ep_4' });

    applyObserverDelta(ledger, 2, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_old_belief',
          category: 'secret',
          pinned: true,
          knownBy: ['user', 'peer_a'],
          fact: '青铜密匣真正藏在祠堂供桌下',
          beliefOverrides: {
            peer_b: { content: '青铜密匣已被官府查封带走', sourceType: 'rumor_false' },
          },
          conflictRumors: {
            peer_a: [{ content: '街坊传言密匣掉进了护城河', sourceType: 'hearsay' }],
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f2') });

    // Compile static prefix snapshot at checkpointFloor = 2
    const snap = compileStaticPrefixSnapshot(ledger, { budgetPreset: 'standard', recentWindow: 0 });
    ledger.staticPrefixSnapshot = snap;

    assert.ok(
      snap.text.includes('[误信/传闻: 苏晚棠(rumor_false):「青铜密匣已被官府查封带走」]'),
      `Static prefix should surface beliefOverrides, got:\n${snap.text}`,
    );
    assert.ok(
      snap.text.includes('[冲突传闻: 林知夏:「街坊传言密匣掉进了护城河」]'),
      `Static prefix should surface conflictRumors, got:\n${snap.text}`,
    );

    // Add a post-checkpoint observation (floor 5 > checkpointFloor 2) and set presentPeers
    applyObserverDelta(ledger, 5, {
      observations: [
        {
          id: 'obs_post_belief',
          category: 'secret',
          knownBy: ['user', 'peer_a'],
          fact: '刺客实为东厂暗卫伪装',
          beliefOverrides: {
            peer_b: { content: '刺客只是寻常江湖毛贼', sourceType: 'distorted' },
          },
        },
      ],
      worldUpdates: {
        sceneState: {
          location: '和济堂后院',
          presentPeers: ['peer_a', 'peer_b'],
        },
      },
    }, { floorFingerprint: computeFingerprint('f5') });

    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '昨晚那名刺客到底是什么来头？',
      currentChatLength: 6,
      mode: 'pure_wide_prefix',
    });

    assert.ok(
      dyn.text.includes('[误信/传闻: 苏晚棠(distorted):「刺客只是寻常江湖毛贼」]'),
      `Dynamic injection delta line should surface [误信/传闻: ...], got:\n${dyn.text}`,
    );
    assert.ok(
      dyn.text.includes('其中[苏晚棠]误信「刺客只是寻常江湖毛贼」'),
      `Dynamic injection should surface misbelief epistemic warning for present peer, got:\n${dyn.text}`,
    );
  });

  it('5. buildDynamicWorldbookData isolates peer_b personal memory to override.content without leaking secret ground truth', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_5', boundChatId: 'chat_ep_5' });

    applyObserverDelta(ledger, 3, {
      peerSignals: [
        { id: 'peer_a', name: '林知夏', tier: 'core' },
        { id: 'peer_b', name: '苏晚棠', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_wb_secret',
          category: 'secret',
          knownBy: ['user', 'peer_a'],
          fact: '主角在城南密仓藏了三百副精铁甲胄',
          verifiedQuotes: [
            { speaker: 'peer_a', text: '这批精铁甲胄万不可走漏风声', verified: true, floor: 3 },
          ],
          beliefOverrides: {
            peer_b: {
              content: '城南仓库堆的只是过冬炭火与粗布',
              sourceType: 'rumor_false',
            },
          },
          conflictRumors: {
            peer_a: [
              { content: '外头传闻城南密仓早已被大火烧空', sourceType: 'hearsay', floor: 3 },
            ],
          },
        },
      ],
    }, { floorFingerprint: computeFingerprint('f3') });

    const built = buildDynamicWorldbookData(ledger, { userName: '白景昭' });
    const entryA = Object.values(built.entries).find(e => e.comment.includes('林知夏'));
    const entryB = Object.values(built.entries).find(e => e.comment.includes('苏晚棠'));

    assert.ok(entryA && entryB, 'both peer worldbook entries must exist');

    // Peer B entry: ONLY distorted belief with [传闻/误信] tag, ZERO secret truth or quote
    assert.ok(
      entryB.content.includes('- [#3楼][传闻/误信] 城南仓库堆的只是过冬炭火与粗布'),
      `peer_b entry must render [传闻/误信] override.content, got:\n${entryB.content}`,
    );
    assert.ok(!entryB.content.includes('精铁甲胄'), 'peer_b entry must NEVER leak true obs.fact');
    assert.ok(!entryB.content.includes('走漏风声'), 'peer_b entry must NEVER leak true verifiedQuotes');

    // Peer A entry: ground truth + verifiedQuote + conflictRumors
    assert.ok(entryA.content.includes('主角在城南密仓藏了三百副精铁甲胄'));
    assert.ok(entryA.content.includes('（另有冲突传闻：外头传闻城南密仓早已被大火烧空）'));
  });
});
