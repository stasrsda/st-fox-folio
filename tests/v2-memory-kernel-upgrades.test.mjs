import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createStorageAdapter } from '../src/storage-adapter.js';
import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { buildObserverSystemPrompt, runObserverBatch } from '../src/write-agents.js';
import { compileDynamicInjection } from '../src/compiler.js';
import { hybridLocalRetrieveObservations } from '../src/local-search.js';

describe('20261224-5 Memory Kernel Upgrades', () => {
  it('1. uploadRemoteLedger strips embeddingIndex & undoBuffer while keeping local ledger intact and contentHash identical', async () => {
    const uploadedPayloads = [];
    const mockFetch = async (url, init) => {
      if (url === '/api/files/upload') {
        uploadedPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200, text: async () => '{}' };
      }
      return { ok: false, status: 404, text: async () => '' };
    };

    const adapter = createStorageAdapter({
      fetchImpl: mockFetch,
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok_strip' }),
      debounceMs: 0,
    });

    const ledger = createEmptyLedger({ ledgerId: 'lg_strip', boundChatId: 'chat_strip_test' });
    ledger.embeddingIndex = {
      model: 'Qwen/Qwen3-Embedding-8B',
      dim: 4,
      vectors: { obs_1: [0.1, 0.2, 0.3, 0.4] },
    };
    ledger.undoBuffer = [{ floor: 1, snapshot: { dummy: true } }];

    const chatMetadata = {};
    const ref1 = await adapter.saveLedger(ledger, {
      chatMetadata,
      currentChatId: 'chat_strip_test',
      immediate: true,
    });
    assert.ok(ref1.contentHash, 'saveLedger must return contentHash');
    assert.equal(uploadedPayloads.length, 1);

    // Decode base64 UTF-8 payload sent to /api/files/upload
    const decodedJson = Buffer.from(uploadedPayloads[0].data, 'base64').toString('utf8');
    const remoteLedger = JSON.parse(decodedJson);

    assert.equal(remoteLedger.embeddingIndex, undefined, 'remote upload must strip embeddingIndex');
    assert.equal(remoteLedger.undoBuffer, undefined, 'remote upload must strip undoBuffer');
    assert.equal(remoteLedger.boundChatId, 'chat_strip_test');

    // Local ledger still retains embeddingIndex & undoBuffer
    assert.ok(ledger.embeddingIndex?.vectors?.obs_1, 'local ledger must retain embeddingIndex');
    assert.equal(ledger.undoBuffer.length, 1, 'local ledger must retain undoBuffer');

    // Re-saving without embeddingIndex & undoBuffer produces the exact same contentHash
    const ledgerWithoutVec = { ...ledger };
    delete ledgerWithoutVec.embeddingIndex;
    delete ledgerWithoutVec.undoBuffer;
    const ref2 = await adapter.saveLedger(ledgerWithoutVec, {
      chatMetadata: {},
      currentChatId: 'chat_strip_test',
      immediate: true,
    });
    assert.equal(ref2.contentHash, ref1.contentHash, 'contentHash must ignore embeddingIndex and undoBuffer');
  });

  it('2. Observer system prompt enforces public/private split & A-MEM evolution, and user prompt passes relatedExistingObservations', async () => {
    const sysPrompt = buildObserverSystemPrompt();
    assert.match(sysPrompt, /公开\/私密拆分/);
    assert.match(sysPrompt, /回头更新旧档/);
    assert.match(sysPrompt, /relatedExistingObservations/);

    const ledger = createEmptyLedger({ ledgerId: 'lg_amem', boundChatId: 'chat_amem' });
    applyObserverDelta(ledger, 0, {
      peerSignals: [{ id: 'peer_lin', name: '林清', tier: 'core' }],
      observations: [
        {
          id: 'obs_old_box',
          fact: '林清把祖传青铜匣藏在书房暗格里，并对外谎称早已遗失。',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_lin'],
          beliefOverrides: {
            peer_brother: { content: '青铜匣早在三年前火灾里烧毁了' },
          },
        },
      ],
    });

    const chat = [
      { name: '林清', is_user: false, mes: '（开场）' },
      { name: '林清', is_user: false, mes: '林清打开书房暗格，把那只青铜匣递给了你。' },
    ];

    let capturedReq = null;
    const res = await runObserverBatch({
      ledger,
      chat,
      floors: [1],
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          capturedReq = req;
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    frame: 'present',
                    observations: [
                      {
                        fact: '林清从书房暗格取出青铜匣交给主角。',
                        visibility: 'spoken',
                        knownBy: ['user', 'peer_lin'],
                        supersedesObsIds: ['obs_old_box'],
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });

    assert.deepEqual(res.processedFloors, [1]);
    assert.ok(capturedReq, 'customTransport should have been called');
    const userMsg = typeof capturedReq?.userPrompt === 'string'
      ? capturedReq.userPrompt
      : ((capturedReq?.messages || capturedReq?.body?.messages || []).find(m => m.role === 'user')?.content || '');
    const parsedUserPayload = JSON.parse(userMsg);
    assert.ok(Array.isArray(parsedUserPayload.relatedExistingObservations), 'user prompt must include relatedExistingObservations');
    const matchedOld = parsedUserPayload.relatedExistingObservations.find(o => o.id === 'obs_old_box');
    assert.ok(matchedOld, 'relatedExistingObservations should surface obs_old_box via 0ms local lookup');
    assert.ok(matchedOld.beliefOverrides?.peer_brother, 'active beliefOverrides should be surfaced to Observer');
    // Verify supersedesObsIds actually superseded obs_old_box in ledger
    const oldObs = ledger.observations.find(o => o.id === 'obs_old_box');
    assert.ok(oldObs?.supersededBy, 'obs_old_box should be marked supersededBy');
  });

  it('3. @D1 epistemic projection renders second-order ToM with knowers for both [盲区] and [误信]', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_tom', boundChatId: 'chat_tom' });
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      worldUpdates: {
        sceneState: {
          locationId: 'loc_room',
          presentPeerIds: ['peer_suwan', 'peer_xiaosi'],
        },
      },
      peerSignals: [
        { id: 'peer_suwan', name: '苏婉', tier: 'core' },
        { id: 'peer_xiaosi', name: '阿福', tier: 'core' },
      ],
      observations: [
        {
          id: 'obs_secret_poison',
          fact: '主角与苏婉暗中把砒霜换成了甘草粉。',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_suwan'],
          salience: 0.9,
        },
        {
          id: 'obs_false_identity',
          fact: '主角真实身份是锦衣卫暗桩。',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_suwan'],
          beliefOverrides: {
            peer_xiaosi: { content: '主角只是落魄书生' },
          },
          salience: 0.9,
        },
      ],
    });

    const compiled = compileDynamicInjection({
      ledger,
      latestUserText: '阿福端着药碗走进来，苏婉连忙使了个眼色。',
      mode: 'hybrid_subagent',
    });

    assert.ok(!compiled.text.includes('严禁读心'), '@D1 must not emit pink-elephant 严禁读心');
    assert.ok(compiled.text.includes('当前主观认知：') && compiled.text.includes('主角只是落魄书生'), '@D1 must emit positive subjective belief under spotlight peer');
  });

  it('4. applyObserverDelta extracts entityIds (even for same-floor worldUpdates) and HippoRAG 2 bipartite PPR bridges observations sharing an entity', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_hippo', boundChatId: 'chat_hipporag' });
    // Seed worldState with a location and an item + a peer on the SAME floor as the observation
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      peerSignals: [{ id: 'peer_zhou', name: '周明', tier: 'core' }],
      worldUpdates: {
        locations: [{ id: 'loc_wutong', name: '梧桐别院', status: 'normal', description: '城西荒院' }],
        items: [{ id: 'itm_jade', name: '玄铁令牌', status: 'held', description: '黑铁铸造' }],
      },
      observations: [
        {
          id: 'obs_bridge_target',
          fact: '三年前密谋者曾在梧桐别院埋下账册。',
          visibility: 'spoken',
          knownBy: ['user', 'peer_zhou'],
        },
      ],
    });

    // Verify entityIds auto-extraction on floor 1 (including same-floor worldUpdates!)
    const obs1 = ledger.observations.find(o => o.id === 'obs_bridge_target');
    assert.ok(Array.isArray(obs1?.entityIds), 'obs should have entityIds');
    assert.ok(obs1.entityIds.includes('loc:loc_wutong'), 'should extract loc:loc_wutong even when added in same delta');

    // Add a second observation at floor 20 that mentions BOTH 梧桐别院 and 玄铁令牌
    applyObserverDelta(ledger, 20, {
      frame: 'present',
      observations: [
        {
          id: 'obs_seed_hit',
          fact: '周明在梧桐别院的枯井旁捡到了玄铁令牌。',
          visibility: 'spoken',
          knownBy: ['user', 'peer_zhou'],
        },
        {
          id: 'obs_unrelated_noise',
          fact: '集市上猪肉涨了两文钱，众人议论纷纷。',
          visibility: 'spoken',
          knownBy: ['user'],
        },
      ],
    });

    const obs2 = ledger.observations.find(o => o.id === 'obs_seed_hit');
    assert.ok(obs2.entityIds.includes('loc:loc_wutong'));
    assert.ok(obs2.entityIds.includes('itm:itm_jade'));
    assert.ok(obs2.entityIds.includes('peer:peer_zhou'));

    // Query ONLY about 玄铁令牌 (0 lexical overlap with obs_bridge_target!)
    // PPR should walk obs_seed_hit -> entity loc:loc_wutong -> obs_bridge_target
    const hits = hybridLocalRetrieveObservations('玄铁令牌', ledger, { limit: 3 });
    const hitIds = hits.map(h => h.obs.id);
    assert.equal(hitIds[0], 'obs_seed_hit', 'direct hit should rank first');
    assert.ok(hitIds.includes('obs_bridge_target'), 'bipartite entity-event PPR should bridge obs_bridge_target via shared loc:loc_wutong');
  });
});
