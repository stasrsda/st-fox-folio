import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import {
  splitLedgerForTables,
  rehydrateLedgerFromTables,
  createDexieLedgerStore,
} from '../src/storage/db.js';
import { createSearchWorkerClient } from '../src/workers/search-client.js';
import { createReadTools } from '../src/read-tools.js';

test('Phase 2 Dexie Split-Table: splits observations, voiceCorpus, and embeddings cleanly and rehydrates losslessly', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_split_1', boundChatId: 'chat_split_1' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [{ id: 'p_su', name: '苏晚棠', tier: 'core' }],
    observations: [
      { id: 'obs_1', fact: '城西茶楼初遇苏晚棠', visibility: 'spoken', knownBy: ['user', 'p_su'] },
      { id: 'obs_2', fact: '苏晚棠交付青铜密令', visibility: 'spoken', knownBy: ['user', 'p_su'], archived: true },
    ],
  });
  ledger.voiceCorpus = [
    { id: 'vc_1', floor: 1, speaker: 'p_su', text: '这茶凉了，换一壶吧。', speakerVerified: true },
  ];
  ledger.embeddingIndex = {
    _meta: { model: 'BAAI/bge-m3', dimensions: 3 },
    obs_1: { vec: [0.1, 0.2, 0.3], textHash: 'h1' },
    obs_2: { vec: [0.4, 0.5, 0.6], textHash: 'h2' },
  };

  const { coreRecord, obsRecords, voiceRecords, embeddingRecords } = splitLedgerForTables('lg_split_1', ledger);
  assert.equal(coreRecord.core.observations, undefined, 'core record must not duplicate observations');
  assert.equal(coreRecord.core.voiceCorpus, undefined, 'core record must not duplicate voiceCorpus');
  assert.equal(coreRecord.core.embeddingIndex, undefined, 'core record must not duplicate embeddingIndex');
  assert.equal(obsRecords.length, 2);
  assert.equal(voiceRecords.length, 1);
  assert.equal(embeddingRecords.length, 3); // _meta + 2 vectors

  const rehydrated = rehydrateLedgerFromTables(coreRecord, obsRecords, voiceRecords, embeddingRecords);
  assert.ok(rehydrated);
  assert.equal(rehydrated.observations.length, 2);
  assert.equal(rehydrated.observations[0].id, 'obs_1');
  assert.equal(rehydrated.voiceCorpus.length, 1);
  assert.equal(rehydrated.voiceCorpus[0].text, '这茶凉了，换一壶吧。');
  assert.deepEqual(rehydrated.embeddingIndex?.obs_1, { vec: [0.1, 0.2, 0.3], textHash: 'h1' });
});

test('Phase 2 Legacy Auto-Migration: transparently migrates legacy blob ledger on first read and isolates embedding clearing', async () => {
  const legacyBlob = createEmptyLedger({ ledgerId: 'lg_legacy_1', boundChatId: 'chat_leg_1' });
  applyObserverDelta(legacyBlob, 10, {
    frame: 'present',
    observations: [{ id: 'obs_leg_10', fact: '旧档第10楼关键约定', visibility: 'spoken', knownBy: ['user'] }],
  });
  legacyBlob.embeddingIndex = {
    obs_leg_10: { vec: [1, 0, 0], textHash: 'hash_leg' },
  };

  let legacyReadCount = 0;
  const store = createDexieLedgerStore({
    legacyStore: {
      getLedger: async (k) => {
        legacyReadCount++;
        return k === 'lg_legacy_1' ? structuredClone(legacyBlob) : null;
      },
    },
  });

  // First read migrates from legacyStore into split tables
  const first = await store.getLedger('lg_legacy_1');
  assert.equal(legacyReadCount, 1);
  assert.equal(first?.observations.length, 1);
  assert.equal(first?.embeddingIndex?.obs_leg_10?.textHash, 'hash_leg');

  // Second read hits split store directly without re-reading legacyStore
  const second = await store.getLedger('lg_legacy_1');
  assert.equal(legacyReadCount, 1);
  assert.equal(second?.observations[0].fact, '旧档第10楼关键约定');

  // Clearing embeddings leaves core ledger & observations intact
  await store.clearEmbeddingsForLedger('lg_legacy_1');
  const afterClear = await store.getLedger('lg_legacy_1');
  assert.equal(afterClear?.observations.length, 1);
  assert.equal(afterClear?.embeddingIndex, undefined);
});

test('Phase 2 Search Worker Client: executes hybridRetrieve and cosineRank with seamless sync fallback in Node + integrates with read-tools', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_worker_1' });
  applyObserverDelta(ledger, 5, {
    frame: 'present',
    observations: [
      { id: 'obs_w1', fact: '主角在城西破庙发现密道机关', visibility: 'spoken', knownBy: ['user'] },
      { id: 'obs_w2', fact: '城东茶楼举行中秋诗会', visibility: 'spoken', knownBy: ['user'] },
    ],
  });

  const client = createSearchWorkerClient();
  const hits = await client.hybridRetrieve('城西破庙密道', ledger, { topK: 5 });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].obs.id, 'obs_w1');

  const ranked = await client.cosineRank({
    queryVec: [1, 0, 0],
    entries: [
      { id: 'obs_w1', vec: [0.98, 0.1, 0] },
      { id: 'obs_w2', vec: [0, 1, 0] },
    ],
    topK: 5,
    minScore: 0.2,
  });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, 'obs_w1');

  // Integrates cleanly with createReadTools
  const tools = createReadTools({ ledger, searchClient: client });
  const rawRes = await tools.executeTool('search_ledger', { query: '破庙密道', limit: 5 });
  const parsed = JSON.parse(rawRes);
  assert.ok(parsed.hits.some((h) => h.id === 'obs_w1'));
  client.terminate();
});

test('Phase 2 Real 203-floor save split/rehydrate + Worker search stress check (if present on disk)', async () => {
  const realSavePath = 'd:\\微信聊天记录\\xwechat_files\\wxid_xalg7jvcog9n22_8d4e\\msg\\file\\2026-12\\foxfolio-ledger-20261218-112959.json';
  if (!fs.existsSync(realSavePath)) return;
  const raw = JSON.parse(fs.readFileSync(realSavePath, 'utf8'));
  const ledger = raw.ledger || raw;

  const t0 = performance.now();
  const { coreRecord, obsRecords, voiceRecords, embeddingRecords } = splitLedgerForTables('real_203', ledger);
  const rehydrated = rehydrateLedgerFromTables(coreRecord, obsRecords, voiceRecords, embeddingRecords);
  const splitMs = performance.now() - t0;

  assert.ok(rehydrated);
  assert.equal(rehydrated.observations.length, ledger.observations.length);
  assert.ok(splitMs < 200, `split+rehydrate should be fast (<200ms), took ${splitMs.toFixed(1)}ms`);

  const client = createSearchWorkerClient();
  const t1 = performance.now();
  const hits = await client.hybridRetrieve('苏晚棠', rehydrated, { topK: 10 });
  const searchMs = performance.now() - t1;
  assert.ok(Array.isArray(hits));
  assert.ok(searchMs < 200, `hybridRetrieve on 203-floor save should be fast (<200ms), took ${searchMs.toFixed(1)}ms`);
  client.terminate();
});
