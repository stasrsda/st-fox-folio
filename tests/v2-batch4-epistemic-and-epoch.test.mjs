import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  applyReflectorUpdate,
  applyEpochCompaction,
  mergePeerAliases,
} from '../src/ledger-store.js';
import { runDialecticReflector, runStandaloneEpochCompaction } from '../src/write-agents.js';
import {
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
  selectRawFloorExcerpts,
} from '../src/compiler.js';
import { verifySubagentItems } from '../src/subagent-runner.js';

describe('Batch 4: Epistemic Isolation & Epoch Compaction Hardening', () => {
  it('1. Reflector locks target to canonical peer.id, whitelists threadUpdates, and prevents tier demotion (Review Focus #1)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b4_1', boundChatId: 'chat_b4_1' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_a', name: '苏婉', tier: 'core', summary: '苏婉原档案' },
        { id: 'peer_b', name: '林青', tier: 'core', summary: '林青原档案' },
      ],
      observations: [
        { id: 'obs_a1', fact: '苏婉在书房与主角密谈。', visibility: 'private_to_subset', knownBy: ['user', 'peer_a'] },
      ],
      threads: [
        { id: 'th_secret_b', title: '林青的秘密任务', status: 'open', involvedPeers: ['peer_b'], knownBy: ['peer_b'] },
        { id: 'th_shared_a', title: '苏婉的线索', status: 'open', involvedPeers: ['user', 'peer_a'], knownBy: ['user', 'peer_a'] },
      ],
    });

    // Mock Reflector for peer_a hallucinating peerId: 'peer_b' and trying to mutate peer_b's invisible thread
    const res = await runDialecticReflector({
      ledger,
      currentFloor: 10,
      onlyTouchedPeers: false,
      enableEpochCompaction: false,
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          const payload = JSON.parse(req.userPrompt);
          if (payload.peer?.id === 'peer_a') {
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      status: 'updated',
                      peerId: 'peer_b', // Hallucinated wrong peerId!
                      summary: '被篡改的档案',
                      currentMindset: '被篡改的心境',
                      dialecticCheck: { evidenceObsIds: ['obs_a1'] },
                      threadUpdates: [
                        { id: 'th_secret_b', status: 'resolved', detail: '越权关闭林青的秘密' },
                        { id: 'th_shared_a', status: 'armed', detail: '苏婉合法推进自己的线索' },
                      ],
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
            };
          }
          return {
            choices: [{ message: { content: JSON.stringify({ status: 'no_new_anomaly' }) }, finish_reason: 'stop' }],
          };
        },
      },
    });

    assert.equal(res.ran, true);
    assert.equal(ledger.peers.peer_b.summary, '林青原档案', 'peer_b must NOT be overwritten by peer_a hallucinated peerId');
    assert.equal(ledger.peers.peer_a.summary, '被篡改的档案', 'reflection must apply to canonical peer_a');
    assert.equal(ledger.threads.find(t => t.id === 'th_secret_b').status, 'open', 'invisible thread must NOT be mutated');
    assert.equal(ledger.threads.find(t => t.id === 'th_shared_a').status, 'armed', 'visible thread update must apply');

    // applyReflectorUpdate must not demote core -> transient
    applyReflectorUpdate(ledger, { peerReflections: [{ peerId: 'peer_a', tier: 'transient' }] }, { currentFloor: 11 });
    assert.equal(ledger.peers.peer_a.tier, 'core', 'Reflector must not demote core peer to transient');
  });

  it('2. Epoch compaction skips supersededBy, pinned, userLocked, and inner_only/private_to_subset secrets; compiler checks pinned before archived (Review Focus #2)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b4_2', boundChatId: 'chat_b4_2' });
    ledger.lastArchivedFloor = 30;
    const padA = '城南码头清晨商船云集，搬运工将丝绸与茶叶陆续装车运往官仓登记造册。'.repeat(10);
    const padB = '西市铁匠铺火光冲天，工匠日夜赶制农具与马蹄铁以备春耕秋收大忙。'.repeat(10);
    const padC = '北门驿站快马加鞭送来边关捷报，沿途茶肆酒楼百姓听闻无不欢欣鼓舞。'.repeat(10);
    const padD = '东郊书院举行春季诗会，众学子吟诗作对谈古论今直至日暮方才散去。'.repeat(10);

    ledger.observations = [
      { id: 'obs_pub_1', sourceFloor: 1, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: `公开事件一：${padA}`, archived: false },
      { id: 'obs_pub_2', sourceFloor: 2, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: `公开事件二：${padB}`, archived: false },
      { id: 'obs_pub_3', sourceFloor: 3, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: `公开事件三：${padC}`, archived: false },
      { id: 'obs_pub_4', sourceFloor: 4, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: `公开事件四：${padD}`, archived: false },
      { id: 'obs_superseded', sourceFloor: 2, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: '已被推翻的假消息：城主死了', supersededBy: 'obs_pub_4', archived: false },
      { id: 'obs_pinned', sourceFloor: 1, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: '用户钉选的永恒誓言', pinned: true, archived: false },
      { id: 'obs_locked', sourceFloor: 1, frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: '用户锁定的核心事实', userLocked: true, archived: false },
      { id: 'obs_inner', sourceFloor: 2, frame: 'present', visibility: 'inner_only', knownBy: ['peer_a'], fact: '苏婉内心独白：绝不能暴露暗桩身份', archived: false },
      { id: 'obs_secret', sourceFloor: 2, frame: 'present', category: 'secret', visibility: 'private_to_subset', knownBy: ['user', 'peer_a'], fact: '主角与苏婉密谋藏匿军械', archived: false },
    ];

    let capturedCompactorInput = null;
    await runStandaloneEpochCompaction({
      ledger,
      currentFloor: 30,
      staticBudgetTokens: 400, // Low budget to force compaction trigger
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          capturedCompactorInput = JSON.parse(req.userPrompt);
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: '第一章：开端',
                    summary: '公开事件一至二顺利推进。',
                    keyTurns: [],
                    consequences: [],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });

    assert.ok(capturedCompactorInput, 'Epoch compactor should have triggered');
    const fedIds = (capturedCompactorInput.observations || []).map(o => o.id);
    assert.ok(!fedIds.includes('obs_superseded'), 'superseded obs must not be fed to Epoch compactor');
    assert.ok(!fedIds.includes('obs_pinned'), 'pinned obs must not be folded by Epoch compactor');
    assert.ok(!fedIds.includes('obs_locked'), 'userLocked obs must not be folded by Epoch compactor');
    assert.ok(!fedIds.includes('obs_inner'), 'inner_only obs must not leak into public Epoch');
    assert.ok(!fedIds.includes('obs_secret'), 'private_to_subset obs must not leak into public Epoch');

    // Direct applyEpochCompaction with archiveRange: true must also protect pinned & userLocked
    applyEpochCompaction(ledger, { title: '强制范围压缩', startFloor: 0, endFloor: 10, archiveRange: true, summary: '测试' }, { currentFloor: 30 });
    assert.equal(ledger.observations.find(o => o.id === 'obs_pinned').archived, false, 'applyEpochCompaction must never archive pinned obs');
    assert.equal(ledger.observations.find(o => o.id === 'obs_locked').archived, false, 'applyEpochCompaction must never archive userLocked obs');

    // Even if a legacy ledger already has pinned: true && archived: true, compiler must still include it!
    ledger.observations.find(o => o.id === 'obs_pinned').archived = true;
    const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000, recentWindow: 12 });
    assert.ok(snap.text.includes('用户钉选的永恒誓言'), 'compiler must evaluate obs.pinned before obs.archived');
  });

  it('3. enforces knownBy vs beliefOverrides mutual exclusion and upgrades inner_only on resolvesBeliefs (Review Focus #3)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b4_3', boundChatId: 'chat_b4_3' });
    applyObserverDelta(ledger, 2, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_a', name: '苏婉', tier: 'core' },
        { id: 'peer_b', name: '阿福', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_conflict',
          fact: '主角真实身份是暗桩。',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_a'],
          beliefOverrides: {
            peer_a: { content: '误以为主角是书生' }, // Contradicts peer_a in knownBy!
            peer_b: { content: '误以为主角是书生' },
          },
        },
        {
          id: 'obs_inner_reveal',
          fact: '主角暗中决定今夜动身。',
          visibility: 'inner_only',
          knownBy: ['user'],
          beliefOverrides: { peer_b: { content: '以为主角明天才走' } },
        },
      ],
    });

    const obs1 = ledger.observations.find(o => o.id === 'obs_conflict');
    assert.equal(obs1.beliefOverrides?.peer_a, undefined, 'peer in knownBy must be stripped from beliefOverrides');
    assert.ok(obs1.beliefOverrides?.peer_b, 'uninformed peer_b beliefOverride must remain');

    // resolvesBeliefs adds peer_b to inner_only obs -> must upgrade visibility to private_to_subset
    applyObserverDelta(ledger, 3, {
      frame: 'present',
      resolvesBeliefs: [{ obsId: 'obs_inner_reveal', peerIds: ['peer_b'] }],
    });
    const obs2 = ledger.observations.find(o => o.id === 'obs_inner_reveal');
    assert.ok(obs2.knownBy.includes('peer_b'));
    assert.equal(obs2.visibility, 'private_to_subset', 'inner_only obs with >1 knowers must upgrade to private_to_subset');

    // mergePeerAliases: merging uninformed peer_b into informed peer_a must strip contradictory beliefOverride
    mergePeerAliases(ledger, 'peer_b', 'peer_a');
    assert.equal(obs1.beliefOverrides?.peer_a, undefined, 'mergePeerAliases must enforce knownBy vs beliefOverrides mutual exclusion');
  });

  it('4. selectRawFloorExcerpts skips ooc & tags dream floors; verifySubagentItems blocks superseded/inner_only, tags frames & accepts manual threads (Review Focus #4)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b4_4', boundChatId: 'chat_b4_4' });
    ledger.lastArchivedFloor = 30;
    applyObserverDelta(ledger, 2, {
      frame: 'ooc',
      peerSignals: [{ id: 'peer_a', name: '苏婉', tier: 'core' }],
      observations: [{ id: 'obs_ooc', frame: 'ooc', fact: '场外讨论：作者说青铜匣设定改一下', visibility: 'spoken', knownBy: ['user', 'peer_a'] }],
    });
    applyObserverDelta(ledger, 3, {
      frame: 'dream',
      observations: [{ id: 'obs_dream', frame: 'dream', fact: '梦境中青铜匣化作一条金龙飞走', visibility: 'spoken', knownBy: ['user', 'peer_a'] }],
    });
    applyObserverDelta(ledger, 4, {
      frame: 'present',
      observations: [
        { id: 'obs_old_sup', fact: '旧事实：青铜匣已失踪', visibility: 'spoken', knownBy: ['user', 'peer_a'] },
        { id: 'obs_inner_a', fact: '苏婉内心独白：想独吞青铜匣', visibility: 'inner_only', knownBy: ['peer_a'] },
      ],
    });
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      observations: [
        { id: 'obs_new_sup', fact: '新事实：青铜匣已找回', visibility: 'spoken', knownBy: ['user', 'peer_a'], supersedesObsIds: ['obs_old_sup'] },
      ],
    });
    // Manually created thread without knownBy field (only involvedPeers)
    ledger.threads.push({
      id: 'th_manual',
      title: '手动新建的青铜匣伏笔',
      status: 'open',
      involvedPeers: ['user', 'peer_a'],
    });
    ledger.lastArchivedFloor = 30;

    const chat = Array.from({ length: 32 }, (_, i) => ({
      name: i % 2 === 0 ? '苏婉' : '陆沉',
      is_user: i % 2 === 1,
      mes: i === 2 ? '（OOC）青铜匣设定改一下' : (i === 3 ? '梦里青铜匣化作金龙飞走了' : `第${i}楼日常`),
    }));

    const excerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '青铜匣',
      presentPeers: ['peer_a'],
      recentWindow: 12,
      minScore: 0.1,
    });
    assert.ok(!excerpts.some(e => e.floor === 2), 'ooc floor must be excluded from raw floor excerpts');
    const dreamEx = excerpts.find(e => e.floor === 3);
    if (dreamEx) {
      assert.equal(dreamEx.frame, 'dream', 'dream excerpt must carry frame tag');
    }

    const verified = verifySubagentItems(
      [
        { sourceObsIds: ['obs_old_sup'], summary: '过时事实' },
        { sourceObsIds: ['obs_inner_a'], summary: '苏婉内心独白' },
        { sourceObsIds: ['obs_dream'], summary: '青铜匣化作金龙' },
        { sourceThreadIds: ['th_manual'], summary: '手动新建伏笔' },
      ],
      ledger,
      ['user', 'peer_a'],
    );
    assert.ok(!verified.some(v => v.sourceObsIds?.includes('obs_old_sup')), 'superseded obs must be blocked by verifySubagentItems');
    assert.ok(!verified.some(v => v.sourceObsIds?.includes('obs_inner_a')), 'inner_only obs must be blocked by verifySubagentItems');
    const dreamItem = verified.find(v => v.sourceObsIds?.includes('obs_dream'));
    assert.ok(dreamItem && dreamItem.summary.includes('梦境'), 'non-present dream item must be tagged');
    assert.ok(verified.some(v => v.sourceThreadIds?.includes('th_manual')), 'manual thread with involvedPeers but no knownBy must be accepted');
  });

  it('5. @D1 epistemic projection covers in-scene NPC-to-NPC secrets under line cap (Review Focus #5)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_b4_5', boundChatId: 'chat_b4_5' });
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_a', name: '苏婉', tier: 'core' },
        { id: 'peer_b', name: '阿福', tier: 'core' },
      ],
      worldUpdates: {
        sceneState: { location: '药铺', presentPeers: ['peer_a', 'peer_b'] },
      },
      observations: [
        {
          id: 'obs_npc_secret',
          category: 'secret',
          fact: '苏婉暗中收到了京城密使的密信。',
          visibility: 'private_to_subset',
          knownBy: ['peer_a'], // User does NOT know, peer_b does NOT know, only in-scene peer_a knows!
          salience: 0.9,
        },
      ],
    });

    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '阿福问苏婉今天脸色怎么不太好。',
      mode: 'hybrid_subagent',
      options: { enableRawFloorRecall: false, enableConsistencyLinter: false },
    });
    assert.ok(!dyn.text.includes('严禁读心'), '@D1 must never inject pink-elephant 严禁读心 prohibitions');
    assert.ok(!dyn.text.includes('尚不知晓'), '@D1 must not excavate unmentioned secrets into a blind-spot blacklist');
  });
});
