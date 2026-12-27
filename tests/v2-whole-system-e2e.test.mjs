import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createArcLedgerController } from '../index.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  applyReflectorUpdate,
  applyEpochCompaction,
  mergePeerAliases,
  truncateFromFloor,
  restoreLastDeleteUndo,
} from '../src/ledger-store.js';
import { computeLedgerContextPlan } from '../src/context-plan.js';
import {
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
  selectRawFloorExcerpts,
} from '../src/compiler.js';
import { runDialecticReflector, runStandaloneEpochCompaction, runObserverBatch } from '../src/write-agents.js';
import { runMemorySubagent, verifySubagentItems } from '../src/subagent-runner.js';
import { hybridLocalRetrieveObservations, detectTemporalCue } from '../src/local-search.js';
import { createEmbeddingRecall } from '../src/embedding-recall.js';
import { createReranker } from '../src/reranker.js';
import { createReadTools } from '../src/read-tools.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import { stripTransAmAndMetaMarkup } from '../src/regex-cleaner.js';

describe('FoxFolio Whole-System E2E Integration Suite (Batches 1–5)', () => {
  it('E2E-1: 30-turn full RP lifecycle (ContextPlan + auto-hide + identity resolution + Mode 2 subagent + 503 cache + MVU deltas + regex cleaner)', async () => {
    const chat = [
      {
        name: '林阿弟',
        is_user: false,
        mes: '<think>注意不要输出 <ta_zh> 标签</think><ta_source><img src="didi.png">开场：林阿弟在药铺门口整理草药。</img></ta_source>',
        variables: [{ stat_data: { 好感: 10 } }],
      },
    ];
    const prompts = new Map();
    const ctx = {
      chatId: 'chat_whole_e2e_1',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '林阿弟',
      maxContext: 32000,
      characters: [{ name: '林阿弟', description: '主角亲弟弟' }],
      extensionSettings: {},
      chatMetadata: {},
      chat,
      setExtensionPrompt(k, v) { prompts.set(k, v); },
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });

    let subagentLlmCalls = 0;
    let finalTurnHadTools = false;
    let finalTurnHadUnarchived = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      subagentLlmCalls += 1;
      const body = JSON.parse(init.body);
      const userPayload = JSON.parse(body.messages.find(m => m.role === 'user').content);
      if (userPayload.turn === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: `tc_${subagentLlmCalls}`,
                      type: 'function',
                      function: { name: 'search_ledger', arguments: JSON.stringify({ query: '跑腿 药铺' }) },
                    },
                  ],
                  content: '',
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
        };
      }
      finalTurnHadTools = Array.isArray(body.tools) && body.tools.length > 0;
      finalTurnHadUnarchived = Array.isArray(userPayload.unarchivedRecentFloors) && userPayload.unarchivedRecentFloors.length > 0;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [{ sourceObsIds: ['obs_e2e_0'], summary: '林阿弟在药铺门口整理草药并帮主角跑腿。' }],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      };
    };

    try {
      const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
      controller.updateSettings({
        readMode: 'hybrid_subagent',
        subagentGateMode: 'manual',
        subagentMaxTurns: 2,
        autoArchiveEnabled: false,
        autoHideArchivedFloors: true,
        keepRecentVisibleFloors: 16,
        recentWindow: 12,
        rawFloorRecallEnabled: false,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'test-model' },
      });
      await controller.onChatChanged();
      const ledger = controller.getActiveLedger();

      // Verify regex cleaner preserves story prose on floor 0
      const clean0 = stripTransAmAndMetaMarkup(chat[0].mes);
      assert.ok(clean0.text.includes('开场：林阿弟在药铺门口整理草药。'), 'regex-cleaner must preserve prose inside void <img> and <ta_source>');

      // Turn 1 before archiving freezes empty snapshot
      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(ledger.staticPrefixSnapshot.checkpointFloor, -1);

      // Advance 28 floors with identity resolution checks (弟弟 vs 小厮) + ContextPlan invariant on every turn
      let kvReuses = 0;
      for (let f = 1; f <= 28; f++) {
        const isUser = f % 2 === 1;
        chat.push({
          name: isUser ? '陆沉' : '林阿弟',
          is_user: isUser,
          mes: `第${f}楼剧情：${isUser ? '我让林阿弟去城西买药，阿福留在院里扫地。' : '林阿弟笑着应下，阿福恭敬行礼。'}`,
          ...(!isUser && f === 26 ? { variables: [{ stat_data: { 好感: 35 } }] } : {}),
        });

        const archiveFloor = f - 1;
        if (archiveFloor === 0) {
          applyObserverDelta(ledger, 0, {
            frame: 'present',
            peerSignals: [
              { id: 'peer_didi', name: '林阿弟', role: '主角亲弟弟', tier: 'core' },
              { id: 'peer_xiaosi', name: '阿福', role: '家中跑腿小厮', tier: 'recurring' },
            ],
            relations: [
              { id: 'rel_1', fromId: 'peer_didi', toId: 'user', label: '亲弟弟', surfaceAttitude: '亲近喊哥' },
            ],
            observations: [
              { id: 'obs_e2e_0', fact: '林阿弟在药铺门口整理草药。', visibility: 'spoken', knownBy: ['user', 'peer_didi'] },
            ],
          });
        } else if (archiveFloor === 5) {
          // Phantom peer ID for 林阿弟 + colliding rel_1 for 阿福 -> must NOT overwrite 弟弟!
          applyObserverDelta(ledger, 5, {
            frame: 'present',
            peerSignals: [{ id: 'peer_phantom_didi', name: '林阿弟', summary: '帮主角城西跑腿' }],
            relations: [{ id: 'rel_1', fromId: 'peer_xiaosi', toId: 'user', label: '家中跑腿小厮', surfaceAttitude: '恭敬称少爷' }],
            observations: [{ id: 'obs_e2e_5', fact: '林阿弟帮主角去城西抓药。', visibility: 'spoken', knownBy: ['user', 'peer_phantom_didi'] }],
          });
        } else if (archiveFloor === 8) {
          // Rename 林阿弟 -> 小弟 -> must keep '林阿弟' in aliases
          applyObserverDelta(ledger, 8, {
            frame: 'present',
            peerSignals: [{ id: 'peer_didi', name: '小弟' }],
            observations: [{ id: 'obs_e2e_8', fact: '小弟取回止血散。', visibility: 'spoken', knownBy: ['user', 'peer_didi'] }],
          });
        } else {
          applyObserverDelta(ledger, archiveFloor, {
            frame: 'present',
            observations: [{ id: `obs_e2e_${archiveFloor}`, fact: `第${archiveFloor}楼事件记录。`, visibility: 'spoken', knownBy: ['user', 'peer_didi'] }],
          });
        }

        if (f === 26) {
          await controller.refreshMvuNow();
          assert.ok(ledger.mvuMirror.recentDeltas.length > 0, 'MVU delta 10 -> 35 should be detected at floor 26');
        }

        const prevReused = ledger.staticPrefixSnapshot?.reusedTurns || 0;
        await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
        if ((ledger.staticPrefixSnapshot?.reusedTurns || 0) > prevReused) kvReuses += 1;

        const plan = computeLedgerContextPlan(ledger, {
          chatLength: chat.length,
          recentWindow: 12,
          autoHideArchivedFloors: true,
          keepRecentVisibleFloors: 16,
        });
        assert.deepEqual(plan.uncoveredArchivedFloors, [], `Floor ${f}: zero-gap coverage invariant must hold`);
        if (f === 27) {
          assert.ok(ledger.mvuMirror.recentDeltas.length > 0, 'MVU recentDeltas must survive user turn #27');
        }
      }

      // Identity assertions
      assert.equal(ledger.peers.peer_phantom_didi, undefined, 'phantom ID must not create duplicate peer');
      assert.ok(ledger.peers.peer_didi.aliases.includes('林阿弟'), 'rename must keep old name in aliases');
      assert.equal(ledger.relations.find(r => r.fromId === 'peer_didi' && r.toId === 'user')?.label, '亲弟弟');
      assert.equal(ledger.relations.find(r => r.fromId === 'peer_xiaosi' && r.toId === 'user')?.label, '家中跑腿小厮');
      assert.ok(kvReuses > 0, 'staticPrefixSnapshot must reuse KV cache on quiet turns');

      // Mode 2 subagent + 503 retry cache hit across lastArchivedFloor advance
      controller.updateSettings({ subagentGateMode: 'always' });
      chat.push({ name: '陆沉', is_user: true, mes: '我问小弟药铺的账目怎么样了？', swipe_id: 0 });
      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(subagentLlmCalls, 2, 'Mode 2 subagent should complete in 2 turns (tool + final synthesis)');
      assert.equal(finalTurnHadTools, false, 'final turn must omit tools');
      assert.equal(finalTurnHadUnarchived, false, 'final turn must omit unarchivedRecentFloors');

      // Background Observer advances lastArchivedFloor during 503 retry -> cache MUST still hit!
      ledger.lastArchivedFloor += 1;
      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(subagentLlmCalls, 2, '503 retry must hit recall cache even after lastArchivedFloor advances');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('E2E-2: Epistemic isolation (Reflector + Epoch P0/secret protection + mutex + raw-floor frame tags + in-scene NPC-to-NPC ToM)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_whole_e2e_2', boundChatId: 'chat_whole_e2e_2' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_su', name: '苏婉', tier: 'core', summary: '苏婉原档案' },
        { id: 'peer_fu', name: '阿福', tier: 'core', summary: '阿福原档案' },
      ],
      worldUpdates: { sceneState: { location: '药铺', presentPeers: ['peer_su', 'peer_fu'] } },
      threads: [
        { id: 'th_su', title: '苏婉密档', status: 'open', involvedPeers: ['user', 'peer_su'], knownBy: ['user', 'peer_su'] },
        { id: 'th_fu', title: '阿福私事', status: 'open', involvedPeers: ['peer_fu'], knownBy: ['peer_fu'] },
      ],
      observations: [
        {
          id: 'obs_npc_secret',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['peer_su'],
          fact: '苏婉暗中收到京城密使送来的调令。',
          salience: 0.9,
        },
        {
          id: 'obs_mutex',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_su'],
          fact: '主角真实身份是锦衣卫暗桩。',
          beliefOverrides: {
            peer_su: { content: '矛盾误信应被清除' },
            peer_fu: { content: '以为主角只是普通书生' },
          },
        },
      ],
    });

    assert.equal(ledger.observations.find(o => o.id === 'obs_mutex').beliefOverrides?.peer_su, undefined);

    // Reflector on peer_su attempts cross-peer spoof + out-of-scope thread + tier demotion
    await runDialecticReflector({
      ledger,
      currentFloor: 10,
      onlyTouchedPeers: false,
      enableEpochCompaction: false,
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          const p = JSON.parse(req.userPrompt);
          if (p.peer?.id === 'peer_su') {
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      status: 'updated',
                      peerId: 'peer_fu',
                      tier: 'transient',
                      summary: '苏婉反思更新',
                      dialecticCheck: { evidenceObsIds: ['obs_npc_secret'] },
                      threadUpdates: [
                        { id: 'th_fu', status: 'resolved' },
                        { id: 'th_su', status: 'armed', knownBy: ['user', 'peer_su', 'peer_fu'] },
                      ],
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
            };
          }
          return { choices: [{ message: { content: JSON.stringify({ status: 'no_new_anomaly' }) }, finish_reason: 'stop' }] };
        },
      },
    });

    assert.equal(ledger.peers.peer_fu.summary, '阿福原档案', 'peer_fu must not be overwritten');
    assert.equal(ledger.peers.peer_su.tier, 'core', 'core tier must not be demoted');
    assert.equal(ledger.threads.find(t => t.id === 'th_fu').status, 'open', 'out-of-scope thread must remain open');
    assert.ok(!ledger.threads.find(t => t.id === 'th_su').knownBy.includes('peer_fu'), 'Reflector must not expand thread knownBy');

    // Add pinned, inner_only, dream, and ooc observations + Epoch compaction
    applyObserverDelta(ledger, 2, {
      frame: 'dream',
      observations: [{ id: 'obs_dream_2', frame: 'dream', fact: '梦里青铜匣化作火凤腾空而起。', visibility: 'spoken', knownBy: ['user', 'peer_su', 'peer_fu'] }],
    });
    applyObserverDelta(ledger, 3, {
      frame: 'ooc',
      observations: [{ id: 'obs_ooc_3', frame: 'ooc', fact: 'OOC：青铜匣数值调整一下', visibility: 'spoken', knownBy: ['user', 'peer_su', 'peer_fu'] }],
    });
    applyObserverDelta(ledger, 4, {
      frame: 'present',
      observations: [
        { id: 'obs_pin_4', fact: '用户钉选的不可磨灭誓言。', pinned: true, visibility: 'spoken', knownBy: ['user', 'peer_su'] },
        { id: 'obs_inner_4', fact: '苏婉内心独白：绝不外传密令。', visibility: 'inner_only', knownBy: ['peer_su'] },
      ],
    });
    applyEpochCompaction(ledger, { title: '测试范围压缩', startFloor: 0, endFloor: 10, archiveRange: true, summary: '公开纪事' }, { currentFloor: 30 });
    assert.equal(ledger.observations.find(o => o.id === 'obs_pin_4').archived, false, 'pinned obs must never be archived');
    assert.equal(ledger.observations.find(o => o.id === 'obs_inner_4').archived, false, 'inner_only obs must never be archived');
    assert.equal(ledger.observations.find(o => o.id === 'obs_npc_secret').archived, false, 'secret obs must never be archived');

    // @D1 dynamic injection: projects in-scene NPC-to-NPC secret AND tags dream raw excerpt while skipping ooc
    ledger.lastArchivedFloor = 30;
    const chat = Array.from({ length: 32 }, (_, i) => ({
      name: i % 2 === 0 ? '苏婉' : '陆沉',
      is_user: i % 2 === 1,
      mes: i === 2 ? '梦中青铜匣化作火凤腾空。' : (i === 3 ? 'OOC：青铜匣设定改一下' : `第${i}楼常规剧情`),
    }));
    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '青铜匣',
      currentChatLength: chat.length,
      mode: 'hybrid_subagent',
      chat,
      options: { recentWindow: 12, rawRecallMinScore: 0.1, enableConsistencyLinter: false },
    });
    assert.ok(!dyn.text.includes('严禁读心'), '@D1 must not emit pink-elephant 严禁读心');
    assert.ok(!dyn.text.includes('尚不知晓'), '@D1 must not excavate unmentioned secrets into a blind-spot blacklist');
    assert.ok(!dyn.text.includes('OOC：青铜匣设定改一下'), 'ooc floor must never appear in recalled raw excerpts');
    if (dyn.rawExcerptFloors.includes(2)) {
      assert.ok(dyn.text.includes('[梦境·非现世]'), 'dream raw excerpt must render frame tag');
    }

    // Mixed inner_only + public citation in verifySubagentItems must be rejected
    const mixed = verifySubagentItems(
      [{ sourceObsIds: ['obs_inner_4', 'obs_pin_4'], summary: '试图夹带内心独白' }],
      ledger,
      ['user', 'peer_su', 'peer_fu'],
    );
    assert.equal(mixed.length, 0, 'mixed inner_only citation must be blocked');
  });

  it('E2E-3: Retrieval stack (bipartite PPR + Embedding _meta/GC + Reranker abort/no-clobber) + lean undoBuffer + storage sync', async () => {
    assert.equal(detectTemporalCue('花了十二两银子走了三十步').hasTemporalCue, false);

    const ledger = createEmptyLedger({ ledgerId: 'lg_whole_e2e_3', boundChatId: 'chat_whole_e2e_3' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      observations: [
        { id: 'obs_r1', fact: '城西青铜匣的秘密线索', visibility: 'spoken', knownBy: ['user'] },
        { id: 'obs_r2', fact: '城西青铜匣的暗格机关', visibility: 'spoken', knownBy: ['user'] },
      ],
    });

    // Embedding index with _meta + GC + cosine floor
    const emb = createEmbeddingRecall(
      { enabled: true, provider: 'openai', baseUrl: 'https://mock.local/v1', apiKey: 'sk', model: 'bge-m3' },
      {
        fetchImpl: async (_u, init) => {
          const b = JSON.parse(init.body);
          assert.equal(b.dimensions, undefined);
          const inputs = Array.isArray(b.input) ? b.input : [b.input];
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ data: inputs.map((_, i) => ({ index: i, embedding: [1, 0, 0, 0] })) }),
          };
        },
      },
    );
    ledger.embeddingIndex = await emb.indexRecords([{ id: 'obs_r1', text: '城西青铜匣' }]);
    assert.equal(ledger.embeddingIndex._meta?.dim, 4);

    // Reranker abort safety + read-tools non-clobber + _meta-only store check
    const ac = new AbortController();
    ac.abort();
    const rr = createReranker(
      { enabled: true, baseUrl: 'https://mock.local/v1/rerank', apiKey: 'sk', model: 'bge-reranker', strictHaltOnError: true },
      { fetchImpl: () => Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })) },
    );
    const rrAbort = await rr.rerankCandidates({ query: '青铜匣', candidates: [{ id: 'a', text: 'a' }, { id: 'b', text: 'b' }], signal: ac.signal });
    assert.equal(rrAbort.aborted, true);

    const metaOnlyLedger = createEmptyLedger({ ledgerId: 'lg_meta_only', boundChatId: 'chat_mo' });
    metaOnlyLedger.embeddingIndex = { _meta: { provider: 'openai', model: 'bge-m3', dim: 4 } };
    const tools = createReadTools({ ledger: metaOnlyLedger, chat: [], embeddingRecall: emb });
    const searchMetaOnly = JSON.parse(await tools.executeTool('search_ledger', { query: '测试' }));
    assert.equal(searchMetaOnly.usedEmbeddingRecall, false, '_meta-only store must not report usedEmbeddingRecall: true');

    // Lean undoBuffer excludes embeddingIndex & restoreLastDeleteUndo preserves embeddingIndex
    applyObserverDelta(ledger, 2, { frame: 'present', observations: [{ id: 'obs_r3', fact: '将被删楼截断' }] });
    truncateFromFloor(ledger, 2, { mode: 'delete' });
    assert.equal(ledger.undoBuffer.snapshot.embeddingIndex, undefined);
    assert.equal(restoreLastDeleteUndo(ledger), true);
    assert.ok(ledger.embeddingIndex.obs_r1, 'restoreLastDeleteUndo must preserve existing embeddingIndex');

    // Storage adapter: strips embeddingIndex/undoBuffer on remote upload, ignores volatile fields in hash, resolves same-floor newer updatedAt
    const remoteMap = new Map();
    const adapter = createStorageAdapter({
      fetchImpl: async (url, opts = {}) => {
        if (url === '/api/files/upload') {
          const body = JSON.parse(opts.body);
          remoteMap.set(body.name, body.data);
          return { ok: true, status: 200, text: async () => '{}' };
        }
        if (url.startsWith('/user/files/')) {
          assert.equal(opts.cache, 'no-store');
          const key = url.slice('/user/files/'.length);
          return { ok: true, status: 200, text: async () => Buffer.from(remoteMap.get(key), 'base64').toString('utf8') };
        }
        return { ok: false, status: 404, text: async () => '' };
      },
      debounceMs: 0,
    });
    ledger.updatedAt = 1000;
    const ref = await adapter.saveLedger(ledger, { chatMetadata: {}, currentChatId: 'chat_whole_e2e_3', immediate: true });
    const uploadedObj = JSON.parse(Buffer.from(remoteMap.get(ref.fileName), 'base64').toString('utf8'));
    assert.equal(uploadedObj.embeddingIndex, undefined);
    assert.equal(uploadedObj.undoBuffer, undefined);
  });

  it('E2E-4: 203-floor real-scale benchmark (769 obs, 117 peers, 151 threads, 12 epochs) passes latency, budget & knownPeers cap', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_scale_203', boundChatId: 'chat_scale_203' });
    ledger.lastArchivedFloor = 203;
    for (let e = 1; e <= 12; e++) {
      ledger.epochs.push({ id: `ep_${e}`, title: `第${e}卷`, startFloor: (e - 1) * 16, endFloor: e * 16 - 1, summary: `第${e}阶段客观纪事。` });
    }
    for (let p = 1; p <= 117; p++) {
      ledger.peers[`peer_${p}`] = {
        id: `peer_${p}`,
        name: p === 1 ? '林阿弟' : (p === 2 ? '阿福' : `角色_${p}`),
        role: p === 1 ? '主角亲弟弟' : (p === 2 ? '跑腿小厮' : ''),
        aliases: [],
        tier: p <= 10 ? 'core' : (p <= 45 ? 'recurring' : 'transient'),
        status: p <= 95 ? 'active' : 'dormant',
        lastSeenFloor: 203 - (p % 100),
      };
    }
    ledger.worldState.sceneState = { location: '林宅', presentPeers: ['peer_1'] };
    ledger.relations.push(
      { id: 'r1', fromId: 'peer_1', toId: 'user', label: '亲弟弟', surfaceAttitude: '亲近' },
      { id: 'r2', fromId: 'peer_2', toId: 'user', label: '跑腿小厮', surfaceAttitude: '恭敬' },
    );
    for (let i = 1; i <= 769; i++) {
      ledger.observations.push({
        id: `obs_s_${i}`,
        sourceFloor: Math.min(203, Math.ceil(i / 4)),
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'peer_1'],
        fact: `第${i}条记录：林阿弟在药铺核对第${i}批药材账册并与掌柜商议进货事宜。`,
        archived: i <= 689,
      });
    }
    for (let t = 1; t <= 151; t++) {
      ledger.threads.push({
        id: `th_s_${t}`,
        title: t === 1 ? '【高危伏笔】暗桩身份即将暴露' : `伏笔_${t}`,
        status: t <= 5 ? 'armed' : (t <= 45 ? 'open' : 'resolved'),
        involvedPeers: ['user', 'peer_1'],
        knownBy: ['user', 'peer_1'],
      });
    }

    // 1. Static compile speed & budget + armed thread survival
    const tc0 = performance.now();
    const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 8000, recentWindow: 12 });
    const tc1 = performance.now();
    assert.ok(snap.tokenEstimate <= 8000, `tight budget exceeded: ${snap.tokenEstimate}`);
    assert.ok(snap.text.includes('暗桩身份即将暴露'), 'armed thread must survive tight budget');
    assert.ok(tc1 - tc0 < 150, `static compile too slow: ${(tc1 - tc0).toFixed(1)}ms`);

    // 2. Bipartite PPR speed on 769 observations
    const tp0 = performance.now();
    const hits = hybridLocalRetrieveObservations('林阿弟 药材账册 掌柜', ledger, { topK: 6, includeArchived: true });
    const tp1 = performance.now();
    assert.equal(hits.length, 6);
    assert.ok(tp1 - tp0 < 200, `bipartite PPR on 769 obs too slow: ${(tp1 - tp0).toFixed(1)}ms`);

    // 3. Observer knownPeers cap <= 40 with disambiguated role & userRelLabel
    let capturedKnownPeers = null;
    await runObserverBatch({
      ledger,
      chat: [
        { name: '林阿弟', is_user: false, mes: '开场' },
        { name: '阿福', is_user: false, mes: '阿福端着药碗走进林宅，林阿弟在旁核对账目。' },
      ],
      floors: [1],
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          capturedKnownPeers = JSON.parse(req.userPrompt).knownPeers;
          return {
            choices: [{ message: { content: JSON.stringify({ frame: 'present', observations: [{ fact: '阿福端药进门', visibility: 'spoken', knownBy: ['user', 'peer_1', 'peer_2'] }] }) }, finish_reason: 'stop' }],
          };
        },
      },
    });
    assert.ok(Array.isArray(capturedKnownPeers) && capturedKnownPeers.length <= 40, `knownPeers must be <= 40, got ${capturedKnownPeers?.length}`);
    assert.equal(capturedKnownPeers.find(p => p.id === 'peer_1')?.userRelLabel, '亲弟弟');
    assert.equal(capturedKnownPeers.find(p => p.id === 'peer_2')?.userRelLabel, '跑腿小厮');
  });
});
