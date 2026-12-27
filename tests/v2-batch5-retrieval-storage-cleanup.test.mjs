import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { hybridLocalRetrieveObservations, detectTemporalCue } from '../src/local-search.js';
import { createEmbeddingRecall, DEFAULT_EMBEDDING_RECALL_CONFIG } from '../src/embedding-recall.js';
import { createReranker } from '../src/reranker.js';
import { createReadTools } from '../src/read-tools.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import { createEmptyLedger, applyObserverDelta, truncateFromFloor } from '../src/ledger-store.js';
import { stripTransAmAndMetaMarkup } from '../src/regex-cleaner.js';

describe('Batch 5: PPR Speed, Embedding/Reranker/Storage Hardening, & Regex Safety', () => {
  it('1. Temporal regex does not hijack Chinese money/age/distance numbers, and PPR runs fast without hub-clique blowup (Review Focus #1)', () => {
    const cue1 = detectTemporalCue('他掏出十二两银子放在柜台上，又问起十五岁的账房学徒走了三十步远。');
    assert.equal(cue1.hasTemporalCue, false, '十二两银子/十五岁/三十步 must NOT trigger temporal cue');

    const cue2 = detectTemporalCue('正月十五夜里我们在城隍庙见过。');
    assert.equal(cue2.hasTemporalCue, true, 'real lunar date 正月十五 should still trigger temporal cue');

    // Stress PPR with 250 observations all sharing the main character peer_hero
    const ledger = createEmptyLedger({ ledgerId: 'lg_ppr_fast', boundChatId: 'chat_ppr_fast' });
    ledger.peers.peer_hero = { id: 'peer_hero', name: '苏清寒', tier: 'core', status: 'active' };
    for (let i = 1; i <= 250; i++) {
      ledger.observations.push({
        id: `obs_ppr_${i}`,
        sourceFloor: i,
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'peer_hero'],
        entityIds: ['peer:peer_hero'],
        fact: `第${i}楼日常：苏清寒在客栈里翻看第${i}页药材账本并喝茶。`,
        archived: false,
      });
    }
    const t0 = performance.now();
    const hits = hybridLocalRetrieveObservations('苏清寒 药材账本', ledger, { topK: 6 });
    const elapsed = performance.now() - t0;
    assert.equal(hits.length, 6);
    assert.ok(elapsed < 80, `PPR on 250 hub-peer obs must stay fast (<80ms), got ${elapsed.toFixed(1)}ms`);
  });

  it('2. Embedding Recall omits default dimensions for OpenAI, stores _meta, GCs removed IDs, and filters negative cosines (Review Focus #2)', async () => {
    assert.equal(DEFAULT_EMBEDDING_RECALL_CONFIG.dimensions, null, 'default dimensions must be null (no hardcoded 768)');

    const sentBodies = [];
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      sentBodies.push(body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: inputs.map((t, idx) => ({
            index: idx,
            embedding: t.includes('负面') ? [-1, 0, 0, 0] : [1, 0, 0, 0],
          })),
        }),
      };
    };

    const emb = createEmbeddingRecall(
      { enabled: true, provider: 'openai', baseUrl: 'https://mock.local/v1', apiKey: 'sk', model: 'bge-m3' },
      { fetchImpl: mockFetch },
    );

    const store1 = await emb.indexRecords([
      { id: 'obs_keep', text: '正向相关事件' },
      { id: 'obs_neg', text: '负面无关事件' },
      { id: 'obs_stale', text: '将被删除的事件' },
    ]);
    assert.equal(sentBodies[0].dimensions, undefined, 'must NOT send hardcoded dimensions when unset');
    assert.equal(store1._meta?.model, 'bge-m3');
    assert.equal(store1._meta?.dim, 4);

    // Re-index without obs_stale -> GC must remove obs_stale
    const store2 = await emb.indexRecords(
      [{ id: 'obs_keep', text: '正向相关事件' }, { id: 'obs_neg', text: '负面无关事件' }],
      { existingStore: store1 },
    );
    assert.equal(store2.obs_stale, undefined, 'indexRecords must GC removed record IDs');

    // searchTopK must exclude negative cosine (-1.0)
    const hits = await emb.searchTopK('正向相关', store2, { topK: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 'obs_keep');

    // Legacy pre-20261224-10 store WITHOUT _meta (e.g. old Qwen 8-dim vectors) auto-rebuilds when a new floor archives with BGE 4-dim!
    const legacyQwenStore = {
      obs_keep: { vec: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8], textHash: store2.obs_keep.textHash },
    };
    const rebuilt = await emb.indexRecords(
      [{ id: 'obs_keep', text: '正向相关事件' }, { id: 'obs_new_floor', text: '新归档楼层事件' }],
      { existingStore: legacyQwenStore },
    );
    assert.equal(rebuilt.obs_keep.vec.length, 4, 'legacy 8-dim vector must be auto-rebuilt to 4-dim when BGE returns 4-dim');
    assert.equal(rebuilt.obs_new_floor.vec.length, 4);
    assert.equal(rebuilt._meta?.model, 'bge-m3');
    assert.equal(rebuilt._meta?.dim, 4);

    // Self-heal HTTP 400 when legacy persisted `dimensions: 768` is sent to a model like SiliconFlow BAAI/bge-m3 that rejects `dimensions`
    const bgeCalls = [];
    const bgeSelfHeal = createEmbeddingRecall(
      { enabled: true, provider: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sk', model: 'BAAI/bge-m3', dimensions: 768 },
      {
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          bgeCalls.push(body);
          if (body.dimensions !== undefined) {
            return new Response(JSON.stringify({ message: 'Model BAAI/bge-m3 does not support dimensions' }), { status: 400 });
          }
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          return new Response(JSON.stringify({
            data: inputs.map((_t, idx) => ({ index: idx, embedding: [0.5, 0.5, 0.5, 0.5] })),
          }), { status: 200 });
        },
      },
    );
    const conn = await bgeSelfHeal.testConnection();
    assert.equal(conn.ok, true, 'must auto-retry without dimensions on HTTP 400 and succeed');
    assert.equal(conn.dimensions, 4);
    assert.equal(bgeCalls.length, 2);
    assert.equal(bgeCalls[0].dimensions, 768);
    assert.equal(bgeCalls[1].dimensions, undefined);
    // Subsequent batch remembers server rejected dimensions and does not hit 400 again
    const bgeStore = await bgeSelfHeal.indexRecords([{ id: 'obs_bge', text: '测试 BGE-M3 向量提取' }], { existingStore: {} });
    assert.equal(bgeCalls.length, 3);
    assert.equal(bgeCalls[2].dimensions, undefined);
    assert.equal(bgeStore.obs_bge.vec.length, 4);
  });

  it('3. Reranker handles AbortSignal cleanly without TypeError, and search_ledger does not clobber Cross-Encoder with Decision Router (Review Focus #3)', async () => {
    const ac = new AbortController();
    const reranker = createReranker(
      { enabled: true, baseUrl: 'https://mock.local/v1/rerank', apiKey: 'sk', model: 'bge-reranker', strictHaltOnError: true },
      {
        fetchImpl: (_u, init) => new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            rej(err);
          });
        }),
      },
    );
    ac.abort();
    const abortRes = await reranker.rerankCandidates({
      query: '玉佩',
      candidates: [{ id: 'a', text: '玉佩' }, { id: 'b', text: '茶杯' }],
      signal: ac.signal,
    });
    assert.equal(abortRes.aborted, true, 'reranker must return aborted: true without throwing TypeError');

    // Verify search_ledger skips decisionRouter.rerankArchived when Cross-Encoder already applied
    const ledger = createEmptyLedger({ ledgerId: 'lg_rr', boundChatId: 'chat_rr' });
    applyObserverDelta(ledger, 1, {
      frame: 'present',
      observations: [
        { id: 'obs_1', fact: '城西青铜匣的秘密', visibility: 'spoken', knownBy: ['user'] },
        { id: 'obs_2', fact: '城西青铜匣的旧账', visibility: 'spoken', knownBy: ['user'] },
      ],
    });
    let drCalls = 0;
    const tools = createReadTools({
      ledger,
      chat: [],
      reranker: {
        isEnabled: () => true,
        rerankCandidates: async () => ({ applied: true, rankedIds: ['obs_2', 'obs_1'], scoresById: { obs_2: 0.95, obs_1: 0.2 } }),
      },
      decisionRouter: {
        isEnabled: () => true,
        rerankArchived: async () => {
          drCalls += 1;
          return { applied: true, rankedIds: ['obs_1', 'obs_2'] };
        },
      },
    });
    const searchRaw = await tools.executeTool('search_ledger', { query: '青铜匣', includeArchived: true });
    const searchRes = typeof searchRaw === 'string' ? JSON.parse(searchRaw) : searchRaw;
    const searchList = searchRes?.hits || searchRes?.result?.hits || [];
    assert.equal(drCalls, 0, 'decisionRouter.rerankArchived must NOT overwrite Cross-Encoder reranking');
    assert.equal(searchList[0]?.id, 'obs_2');
  });

  it('4. undoBuffer excludes embeddingIndex & staticPrefixSnapshot, and storage-adapter avoids false conflicts & uses cache: no-store (Review Focus #4)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_undo_lean', boundChatId: 'chat_ul' });
    applyObserverDelta(ledger, 1, { frame: 'present', observations: [{ id: 'obs_1', fact: '一楼' }] });
    applyObserverDelta(ledger, 2, { frame: 'present', observations: [{ id: 'obs_2', fact: '二楼' }] });
    ledger.embeddingIndex = { obs_1: { vec: [0.1, 0.2], textHash: 'h1' } };
    ledger.staticPrefixSnapshot = { text: '<arc_ledger_static>cached</arc_ledger_static>', checkpointFloor: 2, tokenEstimate: 50 };

    truncateFromFloor(ledger, 2, { mode: 'delete' });
    assert.equal(ledger.undoBuffer.snapshot.embeddingIndex, undefined, 'undoBuffer must NOT clone embeddingIndex');
    assert.equal(ledger.undoBuffer.snapshot.staticPrefixSnapshot, undefined, 'undoBuffer must NOT clone staticPrefixSnapshot');

    // Storage adapter: cache: 'no-store' + volatile fields ignored in contentHash + same-floor newer updatedAt wins
    const fetchOpts = [];
    const remoteFiles = new Map();
    const adapter = createStorageAdapter({
      fetchImpl: async (url, opts = {}) => {
        fetchOpts.push({ url, opts });
        if (url === '/api/files/upload') {
          const b = JSON.parse(opts.body);
          remoteFiles.set(b.name, b.data);
          return { ok: true, status: 200, text: async () => '{}' };
        }
        if (url.startsWith('/user/files/')) {
          const key = url.slice('/user/files/'.length);
          const raw = Buffer.from(remoteFiles.get(key), 'base64').toString('utf8');
          return { ok: true, status: 200, text: async () => raw };
        }
        return { ok: false, status: 404, text: async () => '' };
      },
      debounceMs: 0,
    });

    const baseLedger = createEmptyLedger({ ledgerId: 'lg_sync_1', boundChatId: 'chat_sync_1' });
    baseLedger.lastArchivedFloor = 10;
    baseLedger.updatedAt = 1000;
    const ref1 = await adapter.saveLedger(baseLedger, { chatMetadata: {}, currentChatId: 'chat_sync_1', immediate: true });

    // Mutate only volatile fields -> contentHash MUST remain identical
    const volatileOnly = {
      ...baseLedger,
      sessionToken: 'sess_different',
      staticPrefixSnapshot: { text: 'x', reusedTurns: 99 },
      mvuMirror: { ...baseLedger.mvuMirror, updatedAt: 999999 },
    };
    const ref2 = await adapter.saveLedger(volatileOnly, { chatMetadata: {}, currentChatId: 'chat_sync_1', immediate: true });
    assert.equal(ref2.contentHash, ref1.contentHash, 'volatile fields must not change contentHash');

    // Simulate remote having same floor (10) but newer updatedAt (2000) and a real edit
    const remoteNewer = { ...baseLedger, updatedAt: 2000, observations: [{ id: 'obs_remote_edit', fact: '远端同楼层编辑' }] };
    remoteFiles.set(ref1.fileName, Buffer.from(JSON.stringify(remoteNewer), 'utf8').toString('base64'));
    const loadRes = await adapter.loadLedger(ref1, 'chat_sync_1');
    assert.equal(loadRes.status, 'ok', 'same-floor newer remote should resolve cleanly without false conflict');
    assert.equal(loadRes.ledger.observations[0].id, 'obs_remote_edit');
    const getCall = fetchOpts.find(c => c.url.startsWith('/user/files/'));
    assert.equal(getCall?.opts?.cache, 'no-store', 'fetchRemoteLedger must pass cache: no-store');
  });

  it('5. regex-cleaner never wipes prose between void <img> and later </img>, uses \\1 on cot, and strips <think> before bilingual check (Review Focus #5)', () => {
    const imgCase = '<img src="avatar.png">苏婉轻声道：“这段剧情绝不能被吃掉！”</img>';
    const r1 = stripTransAmAndMetaMarkup(imgCase);
    assert.ok(r1.text.includes('这段剧情绝不能被吃掉'), `img_inline must not wipe prose, got: ${r1.text}`);

    const cotCase = '<my_cot>未闭合的思考\n苏婉接着说：“重要台词。”</cot>';
    const r2 = stripTransAmAndMetaMarkup(cotCase);
    assert.ok(r2.text.includes('重要台词'), `cot must use backreference \\1 and not swallow across mismatched tags, got: ${r2.text}`);

    const bilingualCase = '<think>不要输出 <ta_zh> 标签</think><ta_source>这是唯一的中文正文内容。</ta_source>';
    const r3 = stripTransAmAndMetaMarkup(bilingualCase);
    assert.ok(r3.text.includes('这是唯一的中文正文内容'), `<think> mentioning <ta_zh> must not delete <ta_source>, got: ${r3.text}`);
  });
});
