import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { applyBlockRulesToText } from '../src/block-classifier.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
  setEntityFieldLock,
  upsertCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';
import { compileStaticPrefixSnapshot } from '../src/compiler.js';
import { createReadTools } from '../src/read-tools.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import { parseRobustJson } from '../src/llm-agents.js';
import { redactSensitiveData } from '../src/diag-logger.js';
import { detectRecentRepetition } from '../src/anti-slop.js';
import { extractSearchGrams } from '../src/local-search.js';
import { lintGeneratedReply } from '../src/consistency-linter.js';
import { resolveJsonPath, extractStatDataFromMessage } from '../src/mvu-bridge.js';
import { verifyAndResolveQuotes } from '../src/message-key.js';
import { applySchemaProposal } from '../src/schema-bootstrap.js';

test('C1/C2 Static UI regression: modals-api snapshotLiveSlotSettings scope & workbench drift dismiss', () => {
  const baseDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const modalsApiSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/modals-api.js'), 'utf8');
  const snapIdx = modalsApiSrc.indexOf('const snapshotLiveSlotSettings = () =>');
  const bindIdx = modalsApiSrc.indexOf('const bindBody = () =>');
  assert.ok(snapIdx > 0 && bindIdx > 0 && snapIdx < bindIdx, 'snapshotLiveSlotSettings must be declared before bindBody');
  assert.ok(!modalsApiSrc.includes('id="arc-slot-key" placeholder="sk-..." value='), 'API key must not be interpolated into HTML value attribute');

  const workbenchSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/workbench.js'), 'utf8');
  assert.ok(!workbenchSrc.includes('onRefresh?.()'), 'workbench.js must not call undefined onRefresh');
});

test('C3 Block classifier: sibling <details> preserves intervening story prose, handles styled summary & img_inline order', () => {
  const raw = [
    '<details><summary>前置旁白</summary>无关内容</details>',
    '林雪推开木门，将密信递给主角。',
    '<details><summary><b>状态栏</b></summary>HP: 100</details>',
    '<img>林雪:微笑</img>',
  ].join('\n');

  const res = applyBlockRulesToText(raw, [
    { key: 'details:状态栏', kind: 'details', match: '状态栏', role: 'state_panel' },
    { key: 'img:img_tag', kind: 'img', match: 'img_tag', role: 'drop' },
    { key: 'img:img_inline', kind: 'img', match: 'img_inline', role: 'drop' },
  ]);

  assert.ok(res.text.includes('林雪推开木门，将密信递给主角。'), 'intervening story prose must never be deleted');
  assert.ok(res.statePanels.some(s => s.includes('HP: 100')), 'styled <summary><b>状态栏</b></summary> must match');
  assert.ok(!res.text.includes('林雪:微笑') && !res.text.includes('</img>'), 'img_inline must run before img_tag');
});

test('C4 Prototype pollution guards across ledger-store, schema-bootstrap, and mvu-bridge', () => {
  const ledger = createEmptyLedger();
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [{ id: '__proto__', name: 'Evil', status: 'active' }, { id: 'constructor', name: 'Bad' }],
    observations: [{ fact: 'normal', knownBy: ['user'] }],
  });
  assert.equal(({}).status, undefined, 'Object.prototype must not be polluted');
  assert.equal(setEntityFieldLock(ledger, 'peer', '__proto__', 'polluted', true), false);
  assert.equal(setEntityFieldLock(ledger, 'peer', 'user', '__proto__', true), false);

  const schemaRes = upsertCustomTableSchema(ledger, {
    tableId: 't1',
    name: 'T1',
    primaryKey: '__proto__',
    columns: [{ key: 'id', label: 'ID' }],
  });
  assert.equal(schemaRes.schema.primaryKey, 'id');

  const pathRes = resolveJsonPath({ a: 1 }, '__proto__.polluted');
  assert.equal(pathRes.exists, false);
});

test('H5/H7 Non-present frame gates peerSignals/threads/relations, and truncateFromFloor rolls back attitudeHistory & sagas', () => {
  const ledger = createEmptyLedger();
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [{ id: 'p_lin', name: '林雪', status: 'active', tier: 'core' }],
    relations: [{ fromId: 'p_lin', toId: 'user', surfaceAttitude: '友善', innerAttitude: '信任' }],
    threads: [{ id: 'th_1', title: '查明真凶', status: 'open', knownBy: ['user'] }],
    observations: [{ fact: '林雪在茶馆相见', knownBy: ['user', 'p_lin'] }],
  });

  // Dream floor must NOT kill peer, resolve present thread, or alter relation attitude
  applyObserverDelta(ledger, 2, {
    frame: 'dream',
    peerSignals: [{ id: 'p_lin', name: '林雪', status: 'deceased' }],
    relations: [{ fromId: 'p_lin', toId: 'user', surfaceAttitude: '仇恨', innerAttitude: '杀意' }],
    threads: [{ id: 'th_1', title: '查明真凶', status: 'resolved', knownBy: ['user'] }],
    observations: [{ fact: '梦中林雪陨落', frame: 'dream', knownBy: ['user'] }],
  });
  assert.equal(ledger.peers.p_lin.status, 'active');
  assert.equal(ledger.relations[0].surfaceAttitude, '友善');
  assert.equal(ledger.threads[0].status, 'open');

  // Present floor 5 mutates relation attitude; truncateFromFloor(5) must restore floor 1 attitude
  applyObserverDelta(ledger, 5, {
    frame: 'present',
    relations: [{ fromId: 'p_lin', toId: 'user', surfaceAttitude: '冷淡', innerAttitude: '戒备' }],
    observations: [{ fact: '两人产生误会', knownBy: ['user', 'p_lin'] }],
  });
  assert.equal(ledger.relations[0].surfaceAttitude, '冷淡');

  // Simulate a saga ending at floor 6 folding an earlier epoch
  ledger.epochs = [{ id: 'ep_1', startFloor: 1, endFloor: 4, title: '第一幕', foldedIntoSagaId: 'saga_1' }];
  ledger.sagas = [{ id: 'saga_1', startFloor: 1, endFloor: 6, title: '第一卷', summary: '测试', foldedEpochIds: ['ep_1'] }];
  truncateFromFloor(ledger, 5, { mode: 'delete' });
  assert.equal(ledger.relations[0].surfaceAttitude, '友善');
  assert.equal(ledger.relations[0].innerAttitude, '信任');
  assert.equal(ledger.sagas.length, 0);
  assert.equal(ledger.epochs[0].foldedIntoSagaId, undefined, 'foldedIntoSagaId must be cleared when saga rolls back');
});

test('C5/C6 Epistemic isolation: pinned inner_only never leaks in static prefix; read-tools filters inner_only & reads clocks', async () => {
  const ledger = createEmptyLedger();
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    observations: [
      { id: 'obs_secret', fact: '绝密内心独白XYZ', visibility: 'inner_only', pinned: true, knownBy: ['p_a'] },
      { id: 'obs_pub', fact: '公开集市对话', visibility: 'spoken', knownBy: ['user'] },
    ],
    threads: [
      { id: 'th_hidden', title: '隐藏内心阴谋', visibility: 'inner_only', status: 'open', knownBy: ['p_a'] },
    ],
  });
  ledger.worldState.clocks = [{ id: 'clk_1', name: '围城倒计时', current: 2, max: 6, status: 'active' }];

  const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 8000, recentWindow: 0 });
  assert.ok(!snap.text.includes('绝密内心独白XYZ'), 'pinned inner_only observation must not leak into static prefix');
  assert.ok(!snap.text.includes('隐藏内心阴谋'), 'inner_only thread must not leak into static prefix');
  assert.ok(snap.text.includes('公开集市对话'));

  const tools = createReadTools({ ledger, chat: [] });
  const rawSearch = await tools.executeTool('search_ledger', { query: '绝密内心独白XYZ' });
  const searchRes = typeof rawSearch === 'string' ? JSON.parse(rawSearch) : (rawSearch?.result || rawSearch);
  const hits = searchRes.results || searchRes.hits || [];
  assert.ok(!hits.some(h => h.id === 'obs_secret' || h.id === 'th_hidden'), 'read-tools must not expose inner_only observations or threads');

  const rawInspect = await tools.executeTool('inspect_entities_and_tables', { includeWorldEvolution: true });
  const inspectRes = typeof rawInspect === 'string' ? JSON.parse(rawInspect) : (rawInspect?.result || rawInspect);
  assert.equal(inspectRes.worldEvolution.progressClocks.length, 1);
  assert.equal(inspectRes.worldEvolution.progressClocks[0].name, '围城倒计时');
});

test('H11/H12 Storage adapter: saveLedger thin ref keeps ledgerId loadable from IDB & loadLedger breaks equal-timestamp ties by floor', async () => {
  const mem = new Map();
  const idb = {
    async get(k) { return mem.has(k) ? structuredClone(mem.get(k)) : null; },
    async set(k, v) { mem.set(k, structuredClone(v)); },
    async delete(k) { mem.delete(k); },
  };
  const longLedgerId = 'lg_' + 'a'.repeat(120);
  const longChatId = 'chat_' + 'b'.repeat(450);
  const adapter = createStorageAdapter({ idb, fetchImpl: null });
  const ledger = createEmptyLedger({ ledgerId: longLedgerId, boundChatId: longChatId });
  const savedRef = await adapter.saveLedger(ledger, { chatId: longChatId });
  assert.equal(savedRef.ledgerId, ledger.ledgerId, 'thin ref must keep ledgerId aligned with IDB key');
  assert.ok(mem.has(savedRef.ledgerId), 'IDB must contain the exact thin ref ledgerId key');
  const loaded = await adapter.loadLedger(savedRef, longChatId);
  assert.equal(loaded.status, 'ok');
  assert.ok(loaded.ledger, 'saved ledger must be retrievable via thin ref');

  const lLocal = createEmptyLedger({ ledgerId: 'lg_tie', boundChatId: 'c1' });
  lLocal.updatedAt = 1000;
  lLocal.lastArchivedFloor = 10;
  lLocal.contentHash = 'hash_local';
  const lRemote = createEmptyLedger({ ledgerId: 'lg_tie', boundChatId: 'c1' });
  lRemote.updatedAt = 1000;
  lRemote.lastArchivedFloor = 5;
  lRemote.contentHash = 'hash_remote';

  await idb.set('lg_tie', lLocal);
  const tieAdapter = createStorageAdapter({
    idb,
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify(lRemote) }),
  });
  const res = await tieAdapter.loadLedger({ ledgerId: 'lg_tie', fileName: 'arc_test.json', boundChatId: 'c1' }, 'c1');
  assert.equal(res.status, 'ok');
  assert.equal(res.ledger.lastArchivedFloor, 10);
});

test('H14/H24/M1 LLM JSON parsing, diag-logger redaction, anti-slop, local-search, linter, mvu-bridge & message-key', () => {
  // Literal triple backticks inside <foxfolio_json>
  const raw = '<foxfolio_json>{"fact":"代码片段 ```js console.log(1)``` 已记录"}</foxfolio_json>';
  const parsed = parseRobustJson(raw);
  assert.ok(parsed.fact.includes('```js'));

  // Redaction covers x-goog-api-key, ?key=, sk-, AIza
  const redacted = redactSensitiveData({
    headers: { 'x-goog-api-key': 'AIzaSySecretKey1234567890123456789' },
    url: 'https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSySecretKey1234567890123456789',
    err: 'Failed with sk-1234567890abcdef123456',
  });
  assert.ok(!JSON.stringify(redacted).includes('AIzaSySecretKey'));
  assert.ok(!JSON.stringify(redacted).includes('sk-1234567890'));

  // Anti-slop detects repeated Chinese phrase inside long clauses
  const rep = detectRecentRepetition([
    { isUser: false, text: '窗外风雨大作她缓缓抬起头露出淡然微笑看着远方的山峦起伏不停。' },
    { isUser: false, text: '大厅灯火通明她缓缓抬起头露出淡然微笑听着众人的议论纷纷不止。' },
    { isUser: false, text: '庭院落叶满地她缓缓抬起头露出淡然微笑轻声回应了他的全部提问。' },
  ]);
  assert.equal(rep.detected, true);

  // 1-char CJK search gram preserved
  const grams = extractSearchGrams('一柄 剑 与 毒');
  assert.ok(grams.has('剑') && grams.has('毒'));

  // Linter checks alias + local window (distant "当年" doesn't mask live deceased action)
  const ledger = createEmptyLedger();
  ledger.peers.p_dead = { id: 'p_dead', name: '沈明', aliases: ['沈师兄'], status: 'deceased' };
  const reply = '当年他们曾一起游历江南，那是十年前的往事了。' + '夜色渐深，庭院里灯火摇曳，微风拂过青石板路，远处的更鼓敲了三下，院门缓缓敞开。' + '此时此刻，沈师兄走上前笑道：“我来接你了。”';
  const alerts = lintGeneratedReply({ ledger, replyText: reply });
  assert.equal(alerts.length, 1);

  // MVU bridge does not leak swipe 0 variables into swipe 1
  const mvu = extractStatDataFromMessage({ swipe_id: 1, variables: [{ stat_data: { hp: 99 } }, {}] });
  assert.equal(mvu, null);

  // message-key rejects cross-message range M0.S1-M1.S3
  const smap = new Map([
    ['M0.S1', { branchUid: 'b0', speaker: 'A', text: '句一。' }],
    ['M0.S2', { branchUid: 'b0', speaker: 'A', text: '句二。' }],
  ]);
  const vq = verifyAndResolveQuotes([{ ref: 'M0.S1-M1.S2' }], smap, new Map());
  assert.equal(vq.verifiedQuotes.length, 0);

  // schema-bootstrap aligns inline rows by tableId/name when an invalid table is skipped
  const bootLedger = createEmptyLedger();
  applySchemaProposal(bootLedger, {
    tables: [
      { tableId: 'bad_empty', name: '无效空表', columns: [] },
      { tableId: 'good_tbl', name: '有效表', primaryKey: 'id', columns: [{ key: 'id', label: 'ID' }], initialRows: [{ id: 'r1' }] },
    ],
  });
  const goodTblId = Object.keys(bootLedger.customTables)[0];
  assert.ok(goodTblId, 'valid table must be created');
  assert.equal(bootLedger.customTables[goodTblId].rows.length, 1);
  assert.equal(bootLedger.customTables[goodTblId].rows[0].id, 'r1');

  // _fieldBackups capped at 30
  for (let f = 1; f <= 40; f++) {
    upsertCustomTableRow(bootLedger, goodTblId, { id: 'r1', val: f }, { sourceFloor: f });
  }
  assert.ok(bootLedger.customTables[goodTblId].rows[0]._fieldBackups.length <= 30);
});
