import test from 'node:test';
import assert from 'node:assert/strict';

import {
  reciprocalRankFusion,
  buildContextualizedQuery,
  expandHydeLiteCues,
  hybridLocalRetrieveObservations,
} from '../src/local-search.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
  consolidateRedundantObservations,
  deleteObservationQuote,
} from '../src/ledger-store.js';
import { createReranker } from '../src/reranker.js';
import { createReadTools } from '../src/read-tools.js';
import { selectPeerVoiceAnchors, listPeerVoiceCorpus, compileDynamicInjection } from '../src/compiler.js';
import { runMemorySubagent } from '../src/subagent-runner.js';
import { createArcLedgerController, DYNAMIC_PROMPT_KEY, STATIC_PROMPT_KEY } from '../index.js';

test('1. RRF scale-invariant fusion handles multi-channel rankings and degenerate inputs cleanly', () => {
  assert.deepEqual(reciprocalRankFusion([]), []);
  assert.deepEqual(reciprocalRankFusion([[], []]), []);

  const fused = reciprocalRankFusion(
    [
      ['obs_a', 'obs_b', 'obs_c'],
      ['obs_c', 'obs_a', 'obs_d'],
      ['obs_c', 'obs_d'],
    ],
    { k: 60, weights: [1.0, 1.0, 1.2] },
  );

  // obs_c appears in all 3 lists (#3, #1, #1) and must rank #1
  assert.equal(fused[0].id, 'obs_c');
  assert.ok(fused[0].rrfScore > fused[1].rrfScore);
  assert.ok(fused.every(item => Number.isFinite(item.rrfScore) && item.rrfScore > 0));
});

test('2. Contextual query expansion + pronoun binding + local HyDE-lite recovers elliptic RP turns', () => {
  const ledger = createEmptyLedger({ ledgerId: 'ctx_test' });
  ledger.peers.peer_su = {
    id: 'peer_su',
    name: '苏清寒',
    aliases: ['清寒', '师姐'],
    tier: 'core',
    status: 'active',
    lastSeenFloor: 42,
  };
  ledger.worldState.sceneState = {
    storyTime: '入秋夜',
    location: '青瓦客栈二楼',
    presentPeers: ['peer_su'],
    atmosphere: '沉默紧绷',
    ongoingActivity: '倒茶',
  };
  ledger.relations.push({
    id: 'rel_su_user',
    fromId: 'peer_su',
    toId: 'user',
    label: '旧识师姐',
    openKnots: [
      { id: 'knot_1', desc: '不满user隐瞒左手旧伤', intensity: 'high', status: 'open', sinceFloor: 42 },
    ],
    sharedHabits: [
      { id: 'hab_1', cue: '换左手端茶', behavior: '皱眉盯住手腕', evidenceFloors: [18, 42], cooldownFloors: 8 },
    ],
  });
  ledger.observations.push(
    {
      id: 'obs_42',
      sourceFloor: 42,
      frame: 'present',
      category: 'conflict',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: '苏清寒在客栈二楼发现user左手旧伤渗血，收走了酒壶。',
      salience: 0.85,
      archived: false,
    },
    {
      id: 'obs_10',
      sourceFloor: 10,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user'],
      fact: '白天在集市买了两斤干粮和草绳。',
      salience: 0.25,
      archived: false,
    },
  );

  const hyde = expandHydeLiteCues({
    latestUserText: '……算了。',
    ledger,
    presentPeers: ['peer_su'],
  });
  assert.ok(hyde.length >= 1, 'should generate local HyDE-lite cue for elliptic input');
  assert.ok(hyde.some(c => c.includes('左手旧伤')));

  const ctxQ = buildContextualizedQuery({
    latestUserText: '她又皱眉了。',
    chat: [
      { is_user: false, mes: '苏清寒停下动作，目光落在你换左手端茶的手腕上。' },
      { is_user: true, mes: '她又皱眉了。' },
    ],
    ledger,
    presentPeers: ['peer_su'],
  });
  assert.equal(ctxQ.wasExpanded, true);
  assert.ok(ctxQ.resolvedPeerIds.includes('peer_su'));
  assert.ok(ctxQ.text.includes('苏清寒'));

  // Raw query without context gets 0 hits for "……算了。", whereas contextualized query retrieves obs_42!
  const rawHits = hybridLocalRetrieveObservations('……算了。', ledger, { topK: 3, contextualize: false });
  assert.equal(rawHits.length, 0);

  const ctxHits = hybridLocalRetrieveObservations('……算了。', ledger, {
    topK: 3,
    presentPeers: ['peer_su'],
    chat: [
      { is_user: false, mes: '苏清寒盯着你换左手端茶的动作，神色微冷。' },
      { is_user: true, mes: '……算了。' },
    ],
    contextualize: true,
  });
  assert.ok(ctxHits.length >= 1);
  assert.equal(ctxHits[0].obs.id, 'obs_42');
  assert.ok(ctxHits[0].matchedBy.includes('contextual'));
});

test('3. Causal PPR walks causedBy edges with zero lexical overlap and truncateFromFloor prunes dangling links', () => {
  const ledger = createEmptyLedger({ ledgerId: 'causal_test' });
  applyObserverDelta(ledger, 12, {
    frame: 'present',
    observations: [
      {
        id: 'obs_root',
        category: 'secret',
        visibility: 'private_to_subset',
        knownBy: ['user'],
        fact: '潜入北仓地窖调换了青铜令牌。',
        salience: 0.9,
      },
    ],
  });
  applyObserverDelta(ledger, 48, {
    frame: 'present',
    observations: [
      {
        id: 'obs_mid',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: '雨夜在城西茶铺喝了半壶粗茶。',
        salience: 0.3,
      },
    ],
  });
  applyObserverDelta(ledger, 90, {
    frame: 'present',
    observations: [
      {
        id: 'obs_effect',
        category: 'conflict',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: '蒙面刺客在荒桥伏击并划伤右肩。',
        causedBy: ['obs_root'],
        salience: 0.85,
      },
    ],
  });

  const effectObs = ledger.observations.find(o => o.id === 'obs_effect');
  assert.deepEqual(effectObs.causedBy, ['obs_root']);

  // Query matches ONLY obs_effect ("荒桥伏击"), ZERO lexical overlap with obs_root ("北仓地窖青铜令牌")!
  const hits = hybridLocalRetrieveObservations('荒桥伏击', ledger, {
    topK: 3,
    currentFloor: 95,
    recentSpineCount: 0,
  });
  const ids = hits.map(h => h.obs.id);
  assert.ok(ids.includes('obs_effect'));
  assert.ok(ids.includes('obs_root'), `expected causal root obs_root in ${JSON.stringify(ids)}`);
  const rootHit = hits.find(h => h.obs.id === 'obs_root');
  assert.ok(rootHit.matchedBy.includes('causal'));

  // Truncating at floor 50 deletes obs_effect; verify no dangling pointers if reverse link existed
  ledger.observations.find(o => o.id === 'obs_root').leadsTo = ['obs_effect'];
  truncateFromFloor(ledger, 50, { mode: 'refill' });
  assert.equal(ledger.observations.find(o => o.id === 'obs_effect'), undefined);
  assert.equal(ledger.observations.find(o => o.id === 'obs_root').leadsTo, undefined);
});

test('4. Sleep-time memory consolidation merges low-salience duplicates, protects quotes/locks, and rolls back cleanly', () => {
  const ledger = createEmptyLedger({ ledgerId: 'consolidate_test' });
  ledger.observations.push(
    {
      id: 'obs_10',
      sourceFloor: 10,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'peer_a'],
      fact: '两人在客栈大厅一起吃了早饭并商量午后行程。',
      salience: 0.3,
      causedBy: ['obs_01'],
      recallFloors: [15],
      archived: false,
    },
    {
      id: 'obs_25',
      sourceFloor: 25,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'peer_a'],
      fact: '两人在客栈大厅一起吃了早饭并商量今日行程。',
      salience: 0.3,
      archived: false,
    },
    {
      id: 'obs_30_quote',
      sourceFloor: 30,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'peer_a'],
      fact: '两人在客栈大厅一起吃了早饭并商量明日行程。',
      salience: 0.3,
      verifiedQuotes: [{ speaker: 'peer_a', text: '这碗粥我可记住你的账了。', floor: 30, verified: true }],
      archived: false,
    },
    {
      id: 'obs_40_locked',
      sourceFloor: 40,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'peer_a'],
      fact: '两人在客栈大厅一起吃了早饭并商量次日行程。',
      salience: 0.3,
      userLocked: true,
      archived: false,
    },
  );

  const res = consolidateRedundantObservations(ledger);
  assert.equal(res.mergedCount, 1);
  const obs10 = ledger.observations.find(o => o.id === 'obs_10');
  const obs25 = ledger.observations.find(o => o.id === 'obs_25');
  const obs30 = ledger.observations.find(o => o.id === 'obs_30_quote');
  const obs40 = ledger.observations.find(o => o.id === 'obs_40_locked');

  assert.equal(obs10.supersededBy, 'obs_25');
  assert.equal(obs10.supersededFloor, 25);
  assert.deepEqual(obs25.mergedFrom, ['obs_10']);
  assert.deepEqual(obs25.causedBy, ['obs_01']);
  assert.deepEqual(obs25.recallFloors, [15]);
  // Quote-bearing and locked observations MUST NOT be touched
  assert.equal(obs30.supersededBy, undefined);
  assert.equal(obs40.supersededBy, undefined);

  // Rolling back floor 25 restores obs_10 cleanly!
  truncateFromFloor(ledger, 25, { mode: 'refill' });
  assert.equal(obs10.supersededBy, null);
  assert.equal(obs10.supersededFloor, null);
});

test('5. Cross-Encoder Reranker slot integrates with search_ledger RRF and handles disabled/strict-halt modes', async () => {
  // Disabled slot makes zero network calls
  let fetchCalled = 0;
  const disabledRr = createReranker(
    { enabled: false, baseUrl: 'https://rerank.example/v1', apiKey: 'k' },
    { fetchImpl: async () => { fetchCalled++; return new Response('{}'); } },
  );
  const disabledRes = await disabledRr.rerankCandidates({
    query: '玉佩',
    candidates: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
  });
  assert.equal(fetchCalled, 0);
  assert.equal(disabledRes.applied, false);

  // Enabled slot reorders candidates via /rerank
  const ledger = createEmptyLedger({ ledgerId: 'rr_test' });
  ledger.observations.push(
    {
      id: 'obs_decoy',
      sourceFloor: 20,
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user'],
      fact: '玉佩玉佩玉佩铺子门口挂着玉佩招牌。',
      archived: false,
    },
    {
      id: 'obs_true',
      sourceFloor: 5,
      frame: 'present',
      category: 'secret',
      visibility: 'spoken',
      knownBy: ['user'],
      fact: '她临行前把祖传玉佩塞进你掌心作为重逢信物。',
      archived: false,
    },
  );
  ledger.embeddingIndex = {
    obs_decoy: { vec: [0.6, 0.8], textHash: 'h1' },
    obs_true: { vec: [0.95, 0.3], textHash: 'h2' },
  };

  let capturedBody = null;
  const mockReranker = createReranker(
    {
      enabled: true,
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-test',
      model: 'BAAI/bge-reranker-v2-m3',
    },
    {
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://api.siliconflow.cn/v1/rerank');
        capturedBody = JSON.parse(init.body);
        const trueIdx = capturedBody.documents.findIndex(d => d.includes('重逢信物'));
        const decoyIdx = capturedBody.documents.findIndex(d => d.includes('招牌'));
        return new Response(
          JSON.stringify({
            results: [
              { index: trueIdx, relevance_score: 0.982 },
              { index: decoyIdx, relevance_score: 0.145 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  );

  const mockEmbedding = {
    isEnabled: () => true,
    searchTopK: async () => [
      { id: 'obs_true', score: 0.88 },
      { id: 'obs_decoy', score: 0.62 },
    ],
  };

  const tools = createReadTools({
    ledger,
    embeddingRecall: mockEmbedding,
    reranker: mockReranker,
  });
  const rawJson = await tools.executeTool('search_ledger', { query: '玉佩', limit: 5 });
  const parsed = JSON.parse(rawJson);

  assert.equal(parsed.usedRrfFusion, true);
  assert.equal(parsed.usedEmbeddingRecall, true);
  assert.equal(parsed.usedCrossEncoderRerank, true);
  assert.equal(parsed.hits[0].id, 'obs_true');
  assert.ok(parsed.hits[0].sources.includes('cross_encoder_rerank'));
  assert.equal(capturedBody.model, 'BAAI/bge-reranker-v2-m3');

  // Strict halt throws STRICT_SLOT_HALT on HTTP 500
  const errors = [];
  const strictRr = createReranker(
    {
      enabled: true,
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-test',
      strictHaltOnError: true,
    },
    {
      fetchImpl: async () => new Response('upstream error', { status: 500 }),
      onError: diag => errors.push(diag),
    },
  );
  await assert.rejects(
    () => strictRr.rerankCandidates({ query: '玉佩', candidates: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }] }),
    err => err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT'),
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].slot, 'reranker');
});

test('6. Voice Anchors extract distinctive verified quotes into @D1 spotlight dossier and skip unverified/OOC quotes', () => {
  const ledger = createEmptyLedger({ ledgerId: 'voice_test' });
  ledger.peers.peer_su = {
    id: 'peer_su',
    name: '苏清寒',
    tier: 'core',
    status: 'active',
    summary: '外冷内热的师姐',
    lastSeenFloor: 50,
  };
  ledger.worldState.sceneState = {
    location: '客栈二楼',
    presentPeers: ['peer_su'],
  };
  ledger.observations.push(
    {
      id: 'obs_1',
      sourceFloor: 12,
      frame: 'present',
      category: 'conflict',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: '她收走酒壶并训斥user。',
      salience: 0.9,
      verifiedQuotes: [
        { speaker: 'peer_su', text: '你每次说不碍事，回头都要发三天烧。', floor: 12, verified: true },
        { speaker: 'peer_su', text: '这是副模型编造的未核验台词！', floor: 12, verified: false },
      ],
    },
    {
      id: 'obs_2',
      sourceFloor: 28,
      frame: 'present',
      category: 'promise',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: '她在雨廊立下约定。',
      salience: 0.8,
      verifiedQuotes: [
        { speaker: '苏清寒', text: '剑借你，命可别轻易抵给旁人。', floor: 28, verified: true },
      ],
      archived: true, // Even archived observations keep their voice anchors!
    },
    {
      id: 'obs_3',
      sourceFloor: 35,
      frame: 'ooc',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: 'OOC 发言',
      salience: 0.95,
      verifiedQuotes: [
        { speaker: 'peer_su', text: '【OOC】不应该被选作原声锚点。', floor: 35, verified: true },
      ],
    },
  );

  const anchors = selectPeerVoiceAnchors(ledger, 'peer_su', { maxQuotes: 2 });
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].text, '你每次说不碍事，回头都要发三天烧。');
  assert.equal(anchors[1].text, '剑借你，命可别轻易抵给旁人。');

  ledger.lastArchivedFloor = 50;
  const dynOn = compileDynamicInjection({
    ledger,
    latestUserText: '师姐，茶凉了。',
    currentChatLength: 55,
    mode: 'pure_wide_prefix',
    options: { enableVoiceAnchors: true, checkpointFloor: 50 },
  });
  assert.ok(dynOn.text.includes('原声锚点(语感参考)'));
  assert.ok(dynOn.text.includes('你每次说不碍事，回头都要发三天烧。'));
  assert.ok(!dynOn.text.includes('未核验台词'));
  assert.ok(!dynOn.text.includes('不应该被选作原声锚点'));

  const dynOff = compileDynamicInjection({
    ledger,
    latestUserText: '师姐，茶凉了。',
    currentChatLength: 55,
    mode: 'pure_wide_prefix',
    options: { enableVoiceAnchors: false, checkpointFloor: 50 },
  });
  assert.ok(!dynOff.text.includes('原声锚点(语感参考)'));
});

test('7. Mode 2 subagent forwards hydeCueHints for terse replies and passes reranker to read tools', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'sub_hyde' });
  ledger.peers.peer_su = { id: 'peer_su', name: '苏清寒', tier: 'core', status: 'active' };
  ledger.worldState.sceneState = { presentPeers: ['peer_su'], location: '客栈' };
  ledger.relations.push({
    id: 'rel_1',
    fromId: 'peer_su',
    toId: 'user',
    openKnots: [{ id: 'k1', desc: '怀疑隐瞒左手旧伤', intensity: 'high', status: 'open' }],
  });

  let capturedPrompt = '';
  const res = await runMemorySubagent({
    ledger,
    chat: [
      { is_user: false, mes: '苏清寒垂眼看着茶盏。' },
      { is_user: true, mes: '……算了。' },
    ],
    latestUserText: '……算了。',
    apiConfig: {
      customTransport: async ({ userPrompt }) => {
        capturedPrompt = userPrompt;
        return { content: '<foxfolio_json>{"items":[]}</foxfolio_json>', finishReason: 'stop' };
      },
    },
  });

  assert.equal(res.aborted, false);
  const parsedPrompt = JSON.parse(capturedPrompt);
  assert.ok(Array.isArray(parsedPrompt.hydeCueHints) && parsedPrompt.hydeCueHints.length >= 1);
  assert.ok(parsedPrompt.hydeCueHints.some(c => c.includes('左手旧伤')));
});

test('8. Cache-first topology compat: index.js injects @D1 dynamic prompt as role=1 (user) by default and supports system override', async () => {
  const prompts = new Map();
  const ctx = {
    chatId: 'compat_chat_1',
    characterId: 0,
    characters: [{ name: '苏清寒' }],
    chatMetadata: {},
    extensionSettings: {},
    chat: [
      { is_user: false, mes: '开场白' },
      { is_user: true, mes: '我们走吧。' },
    ],
    setExtensionPrompt(key, value, position, depth, scan, role) {
      prompts.set(key, { value, position, depth, scan, role });
    },
    saveSettingsDebounced() {},
    saveMetadataDebounced() {},
  };

  const controller = createArcLedgerController({
    getContext: () => ctx,
    storageAdapter: {
      loadLedger: async () => ({ ledger: createEmptyLedger({ ledgerId: 'compat_1' }), source: 'memory', conflict: null }),
      saveLedger: async () => ({ ledgerId: 'compat_1' }),
      flush: async () => {},
    },
  });
  controller.updateSettings({ readMode: 'pure_wide_prefix', autoArchiveEnabled: false });
  await controller.onChatChanged();
  await controller.onGenerateInterceptor(ctx.chat, 4096, () => {}, 'normal');

  // Static prefix stays role=0 (system) at position=0 (IN_PROMPT)
  assert.equal(prompts.get(STATIC_PROMPT_KEY)?.position, 0);
  assert.equal(prompts.get(STATIC_PROMPT_KEY)?.role, 0);
  // Dynamic @D1 prompt defaults to role=1 (user) at position=1 (IN_CHAT) so cache-first plugins (e.g. 双马尾) NEVER hoist it into top static system!
  assert.equal(prompts.get(DYNAMIC_PROMPT_KEY)?.position, 1);
  assert.equal(prompts.get(DYNAMIC_PROMPT_KEY)?.depth, 1);
  assert.equal(prompts.get(DYNAMIC_PROMPT_KEY)?.role, 1);

  // Explicit system override still works when user wants classic system role
  controller.updateSettings({ dynamicInjectionRole: 'system' });
  await controller.onGenerateInterceptor(ctx.chat, 4096, () => {}, 'normal');
  assert.equal(prompts.get(DYNAMIC_PROMPT_KEY)?.role, 0);
});

test('9. Character voice corpus supports listing active anchors and deleting cliché quotes with P0 lock protection', () => {
  const ledger = createEmptyLedger({ ledgerId: 'voice_del_test' });
  ledger.peers.peer_su = { id: 'peer_su', name: '苏清寒', tier: 'core', status: 'active' };
  ledger.staticPrefixSnapshot = { text: 'cached', checkpointFloor: 30, tokenEstimate: 10 };
  ledger.observations.push(
    {
      id: 'obs_cliche',
      sourceFloor: 10,
      frame: 'present',
      category: 'conflict',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: '苏清寒说了一句八股台词。',
      salience: 0.95,
      verifiedQuotes: [
        { speaker: 'peer_su', text: '女人，你成功引起了我的注意。', floor: 10, verified: true },
      ],
    },
    {
      id: 'obs_good1',
      sourceFloor: 20,
      frame: 'present',
      category: 'conflict',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: '她皱眉收走酒壶。',
      salience: 0.85,
      verifiedQuotes: [
        { speaker: 'peer_su', text: '你每次说不碍事，回头都要发三天烧。', floor: 20, verified: true },
      ],
    },
    {
      id: 'obs_good2',
      sourceFloor: 25,
      frame: 'present',
      category: 'promise',
      visibility: 'spoken',
      knownBy: ['user', 'peer_su'],
      fact: '她留下剑。',
      salience: 0.75,
      verifiedQuotes: [
        { speaker: 'peer_su', text: '剑借你，命可别轻易抵给旁人。', floor: 25, verified: true },
      ],
    },
  );

  const before = listPeerVoiceCorpus(ledger, 'peer_su', { activeCount: 2 });
  assert.equal(before.length, 3);
  const clicheItem = before.find(x => x.obsId === 'obs_cliche');
  assert.equal(clicheItem.isActiveAnchor, true);

  // Delete the cliché quote
  const delRes = deleteObservationQuote(ledger, clicheItem.obsId, {
    quoteIndex: clicheItem.quoteIndex,
    quoteText: clicheItem.fullText,
  });
  assert.equal(delRes.deleted, true);
  assert.equal(ledger.staticPrefixSnapshot, null);

  // Active anchors immediately exclude the deleted cliché and promote obs_good2
  const after = listPeerVoiceCorpus(ledger, 'peer_su', { activeCount: 2 });
  assert.equal(after.length, 2);
  assert.ok(after.every(x => !x.fullText.includes('成功引起了我的注意')));
  assert.ok(after.every(x => x.isActiveAnchor === true));

  // Re-applying an Observer delta to obs_cliche MUST NOT resurrect the deleted quote (verifiedQuotes is locked!)
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    observations: [
      {
        id: 'obs_cliche',
        category: 'conflict',
        visibility: 'spoken',
        knownBy: ['user', 'peer_su'],
        fact: '苏清寒说了一句八股台词。',
        verifiedQuotes: [
          { speaker: 'peer_su', text: '女人，你成功引起了我的注意。', floor: 10, verified: true },
        ],
      },
    ],
  });
  const afterReapply = selectPeerVoiceAnchors(ledger, 'peer_su', { maxQuotes: 5 });
  assert.ok(afterReapply.every(x => !x.text.includes('成功引起了我的注意')));
});

test('Voice Anchors: retroactive multi-character card speaker attribution & User 5-anchor anti-OOC dossier', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_voice_multi', boundChatId: 'chat_voice_multi' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [
      { id: 'user', name: '白泽', role: '主角', appearance: '青布长衫，后脑微伤', summary: '行事冷静，善用律法反制' },
      { id: 'peer_su_wantang', name: '苏晚棠', tier: 'core' },
    ],
    observations: [
      {
        id: 'obs_m1',
        category: 'conflict',
        visibility: 'spoken',
        knownBy: ['user', 'peer_su_wantang'],
        fact: '苏晚棠当街援引大明律驳斥退婚。',
        verifiedQuotes: [
          { speaker: '残明余烬1.9', text: '右手猛地一挥，“啪”地一声砸在桌上。', floor: 1, verified: true },
          { speaker: '残明余烬1.9', text: '<img>苏晚棠:日常</img> 苏晚棠丝毫不让，上前一步喝道：“大明律定得明白，夫家五年无故不娶，才准退婚！”', floor: 1, verified: true },
        ],
      },
      {
        id: 'obs_u1',
        category: 'conflict',
        visibility: 'spoken',
        knownBy: ['user', 'peer_su_wantang'],
        fact: '白泽当众反唇相讥并提出公堂对质。',
        verifiedQuotes: [
          { speaker: '白泽', text: '“我看你确实什么都敢，大明律都成了拿来压你的东西，要不咱们堂上走一遭？”', floor: 1, verified: true },
          { speaker: '白泽', text: '“账目一笔是一笔，少拿陈年旧话糊弄人。”', floor: 2, verified: true },
          { speaker: '白泽', text: '“我既然进了这扇门，就没打算空手出去。”', floor: 3, verified: true },
          { speaker: '白泽', text: '“三日为期，字据按手印，谁反悔谁去衙门领板子。”', floor: 4, verified: true },
          { speaker: '白泽', text: '“别拿长辈身份压我，讲理就坐下说。”', floor: 5, verified: true },
          { speaker: '白泽', text: '“这事到此为止，再提便休怪我翻脸。”', floor: 6, verified: true },
        ],
      },
    ],
  });

  // 1. User peer is created & pinned as core/active
  assert.equal(ledger.peers.user?.name, '白泽');
  assert.equal(ledger.peers.user?.tier, 'core');
  assert.equal(ledger.peers.user?.status, 'active');

  // 2. Retroactive NPC speaker attribution extracts 苏晚棠's line even when speaker is the card name "残明余烬1.9",
  // strips <img> tags, and ignores short onomatopoeia “啪”
  const npcAnchors = selectPeerVoiceAnchors(ledger, 'peer_su_wantang', { maxQuotes: 2, userName: '白泽' });
  assert.equal(npcAnchors.length, 1);
  assert.ok(npcAnchors[0].text.includes('大明律定得明白'));
  assert.ok(!npcAnchors[0].text.includes('<img>'));

  // 3. User voice anchors default to up to 5 active anchors (more than NPC's 2)
  const userAnchors = selectPeerVoiceAnchors(ledger, 'user', { userName: '白泽' });
  assert.equal(userAnchors.length, 5);
  const userCorpus = listPeerVoiceCorpus(ledger, 'user', { userName: '白泽' });
  assert.equal(userCorpus.length, 6);
  assert.equal(userCorpus.filter(x => x.isActiveAnchor).length, 5);

  // 4. @D1 dynamic injection includes Protagonist dossier + 5 User Voice Anchors for anti-OOC
  const dyn = compileDynamicInjection({
    ledger,
    latestUserText: '苏晚棠怎么看？',
    currentChatLength: 8,
    mode: 'pure_wide_prefix',
    options: { userName: '白泽', enableVoiceAnchors: true },
  });
  assert.ok(dyn.text.includes('主角原声锚点(防抢话OOC参考)：'), 'must inject user voice anchors in @D1');
  assert.ok(dyn.text.includes('青布长衫，后脑微伤'), 'must include user appearance in @D1');
  assert.ok(dyn.text.includes('大明律定得明白'), 'must include retroactively attributed NPC voice anchor in @D1');
});

test('Dual-track mood decay & Reflector anti-bias: stale currentMindset softens/decays in @D1 unless backed by high-intensity knot', async () => {
  const { buildReflectorSystemPrompt } = await import('../src/write-agents.js');
  const reflPrompt = buildReflectorSystemPrompt();
  assert.ok(reflPrompt.includes('证伪'), 'Reflector prompt must include anti-echo-chamber falsification guidance');
  assert.ok(reflPrompt.includes('短期即时心境') && reflPrompt.includes('长期关系定性'), 'Reflector prompt must separate short-term mood and long-term sentiment');

  const ledger = createEmptyLedger({ ledgerId: 'lg_mood_decay', boundChatId: 'chat_mood_decay' });
  applyObserverDelta(ledger, 10, {
    frame: 'present',
    peerSignals: [
      { id: 'peer_a', name: '林小婉', tier: 'core', currentMindset: '因打翻茶盏一时懊恼' },
      { id: 'peer_b', name: '沈墨', tier: 'core', currentMindset: '因遭背叛杀意未消' },
    ],
    relations: [
      { fromId: 'peer_a', toId: 'user', label: '表妹', surfaceAttitude: '亲近爱笑', innerAttitude: '信赖依赖' },
      {
        fromId: 'peer_b',
        toId: 'user',
        label: '旧友',
        surfaceAttitude: '冷淡疏离',
        innerAttitude: '仍存恨意',
        openKnots: [{ id: 'k_betray', desc: '当年失约导致满门被抄', intensity: 'high', status: 'open' }],
      },
    ],
  });
  assert.equal(ledger.peers.peer_a.mindsetFloor, 10);
  assert.equal(ledger.peers.peer_b.mindsetFloor, 10);

  // At floor 20 (age 10 <= 24): both show fresh currentMindset
  const dFresh = compileDynamicInjection({
    ledger,
    latestUserText: '林小婉和沈墨都在吗？',
    currentChatLength: 21,
    mode: 'pure_wide_prefix',
  });
  assert.ok(dFresh.text.includes('心境:因打翻茶盏一时懊恼'));
  assert.ok(dFresh.text.includes('心境:因遭背叛杀意未消'));

  // At floor 45 (age 35 in 25..48): peer_a softens to 此前曾有心境, peer_b stays active due to high knot
  const dMid = compileDynamicInjection({
    ledger,
    latestUserText: '林小婉和沈墨都在吗？',
    currentChatLength: 46,
    mode: 'pure_wide_prefix',
  });
  assert.ok(dMid.text.includes('此前曾有心境(#10楼·可能已缓和):因打翻茶盏一时懊恼'));
  assert.ok(dMid.text.includes('心境:因遭背叛杀意未消'));

  // At floor 70 (age 60 > 48): peer_a momentary mood decays completely while long-term attitude stays; peer_b still active
  const dOld = compileDynamicInjection({
    ledger,
    latestUserText: '林小婉和沈墨都在吗？',
    currentChatLength: 71,
    mode: 'pure_wide_prefix',
  });
  assert.ok(!dOld.text.includes('因打翻茶盏一时懊恼'), 'stale momentary mood (>48 floors, no high knot) must decay out of @D1');
  assert.ok(dOld.text.includes('亲近爱笑'), 'long-term attitude must remain intact');
  assert.ok(dOld.text.includes('心境:因遭背叛杀意未消'), 'high-intensity knot must keep mindset active');
});
