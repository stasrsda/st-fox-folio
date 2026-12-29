import test from 'node:test';
import assert from 'node:assert/strict';
import { previewCard } from '../src/card-preview.js';
import { renderCardPreview } from '../src/ui/tab-hub.js';

// Synthetic fixtures only. No chat export, API credentials or third-party character cards.
function sample(stat, scripts = []) {
  return {
    characterId: 0,
    characters: [{ data: { description: '校园卡', extensions: { tavern_helper: { scripts } } } }],
    chat: [{ mes: '余额 1234 · 未来剧情 SECRET', variables: [{ stat_data: stat }] }],
  };
}

test('plain text and panel labels never authorize a field or surface hidden text', () => {
  const ctx = sample(undefined);
  delete ctx.chat[0].variables;
  assert.equal(previewCard(ctx).rows.length, 5);
  assert.ok(previewCard(ctx).rows.every(row => row.reason === 'unknown'));
  assert.doesNotMatch(renderCardPreview(ctx), /1234|SECRET|未来剧情/);
  assert.equal(previewCard({ ...ctx, groupId: 'g' }), null);
  assert.equal(previewCard(null), null);
});

test('a partial MVU card preserves zero and false without claiming unbound fields', () => {
  const ctx = sample({ 玩家: { 余额: 0, 背包: [] }, 世界: { 时间: false } });
  const before = structuredClone(ctx);
  const a = previewCard(ctx);
  assert.deepEqual(a.rows.map(r => r.reason), ['observed','observed','observed','unknown','unknown']);
  assert.deepEqual(a.rows[0].paths, ['stat_data.玩家.余额']);
  assert.equal(a.rows[0].suggestion, '只读');
  assert.equal(a.rows[4].suggestion, '暂不接管');
  assert.deepEqual(previewCard(ctx), a);
  assert.deepEqual(ctx, before);
});

test('competing paths are unresolved and declarations alone are hints', () => {
  const ctx = sample({ 金钱: 1, player: { gold: 1 } }, [
    { name: 'MVU', content: 'throw Error("SECRET"); const schema = {伤势: z.string()}' },
    { name: 'MVU', enabled: false, content: '{关系: z.string()}' },
  ]);
  const rows = previewCard(ctx).rows;
  assert.equal(rows[0].reason, 'ambiguous');
  assert.equal(rows[0].owner, '待确认');
  assert.equal(rows[4].reason, 'declared');
  assert.equal(rows[3].reason, 'unknown');
  assert.doesNotMatch(renderCardPreview(ctx), /SECRET|schema/);
});

test('switching a swipe never inherits another branch, old message or metadata', () => {
  const ctx = sample({ 金币: 0 });
  ctx.chatMetadata = { variables: { stat_data: { 背包: ['SECRET'] } } };
  ctx.chat.push({ swipe_id: 1, variables: { 0: { stat_data: { 时间: 1 } }, 1: { stat_data: { 负伤: false } } } });
  assert.deepEqual(previewCard(ctx).rows.map(r => r.reason), ['unknown','unknown','unknown','unknown','observed']);
  ctx.chat[1].swipe_id = 2;
  assert.equal(previewCard(ctx).source, 'unresolved');
  assert.doesNotMatch(renderCardPreview(ctx), /stat_data|SECRET/);
  ctx.chat[1].swipe_id = 0;
  assert.deepEqual(previewCard(ctx).rows[2].paths, ['stat_data.时间']);
});

test('metadata fallback and fanfic card cannot disclose private keys or values', () => {
  const ctx = sample({});
  ctx.chat = [];
  ctx.chatMetadata = { variables: { stat_data: { 关系: { SECRET: '反派' }, apiKey: 'SECRET', '<script>': { gold: 3 } } } };
  const result = previewCard(ctx);
  assert.equal(result.source, 'metadata');
  assert.deepEqual(result.rows[3].paths, ['stat_data.关系']);
  assert.doesNotMatch(JSON.stringify(result) + renderCardPreview(ctx), /SECRET|反派|script|apiKey/);
});

test('an inherited field and an absent value cannot prove ownership', () => {
  const ctx = sample(Object.assign(Object.create({ balance: 88 }), { inventory: null }));
  assert.ok(previewCard(ctx).rows.every(row => row.reason === 'unknown'));
});
