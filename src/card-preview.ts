// M01: synchronous, read-only inspection. No prompt, ledger, or provider access.
import { extractMvuFromCharacterScripts } from './mvu-bridge.js';

const fields = {
  金钱: ['余额', '金钱', '金币', '灵石', 'money', 'balance', 'gold'],
  库存: ['背包', '库存', '物品栏', 'inventory', 'items'],
  时间: ['时间', '日期', '当前时间', 'time', 'date'],
  关系: ['关系', '人际关系', '好感度', 'relations', 'affection'],
  伤势: ['伤势', '伤病', '负伤', 'injuries', 'injury', 'wounded'],
};

const containers = ['主角', '玩家', '人物', '角色', '世界', '世界状态', '状态', 'player', 'world', 'status'];
const own = (value: unknown, key: string) =>
  value != null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key);
const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);

type Snapshot = {
  source: 'message' | 'metadata' | 'unresolved' | 'none';
  data?: Record<string, unknown>;
};

// A missing selected branch is a boundary, never a reason to use swipe 0 or a cached mirror.
function currentSnapshot(chat: any[], metadata: any): Snapshot {
  for (let i = chat.length - 1; i >= 0; i--) {
    const msg = chat[i];
    if (!msg) continue;
    const id = msg.swipe_id ?? 0;
    const vars = msg.variables;
    const indexed = Array.isArray(vars) || own(vars, String(id)) || own(vars, '0');
    const branched = id !== 0 || msg.swipes?.length > 1;
    if (indexed || branched) {
      if (own(vars, String(id)) && record(vars[id]?.stat_data)) {
        return { source: 'message', data: vars[id].stat_data };
      }
      return { source: 'unresolved' };
    }
    const data = vars?.stat_data ?? msg.extra?.variables?.stat_data;
    if (record(data)) return { source: 'message', data };
  }
  const data = metadata?.variables?.stat_data;
  return record(data) ? { source: 'metadata', data } : { source: 'none' };
}

// Enumerate trusted labels only. Arbitrary keys may contain names, spoilers or secrets.
function pathsFor(data: Record<string, unknown>, aliases: string[]) {
  const paths: string[] = [];
  function visit(obj: unknown, prefix: string, depth: number) {
    if (!record(obj)) return;
    for (const key of aliases) {
      if (own(obj, key) && obj[key] != null) paths.push(prefix + key);
    }
    if (depth < 2) {
      for (const key of containers) {
        if (own(obj, key)) visit(obj[key], prefix + key + '.', depth + 1);
      }
    }
  }
  visit(data, 'stat_data.', 0);
  return paths;
}

export function previewCard(ctx: any) {
  if (!ctx || ctx.groupId || !Array.isArray(ctx.chat)) return null;
  const card = ctx.characters?.[ctx.characterId];
  const declared = new Set(extractMvuFromCharacterScripts(card, 0).schemaKeys);
  const { source, data } = currentSnapshot(ctx.chat, ctx.chatMetadata);
  const rows = Object.entries(fields).map(([label, aliases]) => {
    const paths = pathsFor(data, aliases);
    const schema = aliases.some(key => declared.has(key));
    const reason = source === 'unresolved' ? 'branch'
      : paths.length > 1 ? 'ambiguous'
      : paths.length === 1 ? 'observed'
      : schema ? 'declared' : 'unknown';
    return {
      label, reason, paths,
      owner: reason === 'observed' ? 'MVU 变量' : '待确认',
      suggestion: reason === 'observed' ? '只读' : '暂不接管',
    };
  });
  return { source, rows };
}
