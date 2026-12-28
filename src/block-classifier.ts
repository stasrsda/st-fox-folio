/**
 * FoxFolio Unified Semantic Block Classifier (正文语义区块分类器)
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Scans raw SillyTavern floor prose for ALL common non-prose / structured UI blocks:
 *   1. Collapsible <details><summary>Title</summary>...</details> blocks
 *   2. Custom XML-like tags (<ta_time>, <status>, <briefing>, <thought>, <inner>, etc.)
 *   3. Styled/classed frontend HTML containers (<div class="status-card">, <span class="timestamp">, <style>, <script>)
 *   4. Inline avatar/image markup (<img>角色名:表情</img>, <img class="avatar" ...>)
 *   5. Fenced markdown panels (```status / ```yaml / ```json)
 *
 * Classifies each block signature into 5 semantic roles:
 *   - `drop`        : Thinking/CoT, briefing, avatar/CSS/JS decoration, OOC/menu -> strip completely
 *   - `unwrap`      : Narrative prose wrapper (e.g. <ta_zh>, <story>) -> strip outer tags, keep prose
 *   - `meta`        : Preset timestamp / scene location header -> strip from prose, feed to Observer as metadata
 *   - `state_panel` : Hand-rolled text MVU / status/inventory panel -> strip from prose, feed to Observer for table updates
 *   - `inner_only`  : Character inner monologue / secret diary block -> strip from public prose, feed to Observer as inner_only
 *
 * Supports:
 *   - Deterministic 0ms heuristic priors for obvious blocks (zero LLM calls needed for common patterns)
 *   - One-shot LLM classification for unknown card/preset-specific blocks (cached in ledger.blockRules)
 *   - User manual override with `userLocked: true` (never overwritten by AI)
 */

import { callSecondaryLLM, parseRobustJson } from './llm-agents.js';

export const BLOCK_ROLES = Object.freeze(['drop', 'unwrap', 'meta', 'state_panel', 'inner_only']);

export const BLOCK_ROLE_LABELS = Object.freeze({
  drop: '🗑️ 彻底剥离（思考/简报/头像/装饰）',
  unwrap: '📖 剥壳当正文（保留公开叙事）',
  meta: '🕒 时间/场景元数据（供写档定位）',
  state_panel: '📊 文字状态栏 / 假MVU（供写档填表）',
  inner_only: '🔒 角色内心/私密块（强制 inner_only）',
});

const STANDARD_INLINE_HTML_TAGS = new Set([
  'p', 'br', 'hr', 'b', 'i', 'u', 's', 'em', 'strong', 'small', 'sub', 'sup', 'mark', 'del', 'ins',
  'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'ruby', 'rt', 'rp',
  'details', 'summary', 'div', 'span', 'section', 'article', 'aside', 'header', 'footer', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'img', 'style', 'script', 'svg', 'font', 'center',
]);

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministic 0ms heuristic prior for common block signatures.
 * Returns null when uncertain so AI or user can classify.
 */
export function inferHeuristicBlockRole(sig: Record<string, any> = {}) {
  const kind = String(sig.kind || '').trim();
  const match = String(sig.match || '').trim();
  const sample = String(sig.sample || '').trim();
  const keyText = `${match} ${sample.slice(0, 80)}`.toLowerCase();

  if (kind === 'img') return 'drop';
  if (kind === 'html' && /^(style|script|svg)$/i.test(match)) return 'drop';
  if (/avatar|头像|立绘|portrait|icon|emoji|deco|banner|divider/i.test(match)) return 'drop';
  if (/think|thinking|thought|cot|reasoning|plan|briefing|思考|思维|简报|推演|规划|大纲|导演|提示|选项|行动建议|ooc|系统提示|免责/i.test(match)) {
    return 'drop';
  }
  if (/inner|monologue|diary|heart|secret|内心|独白|心理|心声|日记|私密|暗想|潜台词|后台小剧场|小剧场/i.test(match)) {
    return 'inner_only';
  }
  if (/status|stat|mvu|panel|hud|inventory|bag|attribute|状态栏|属性|面板|背包|物品栏|好感|数值|资料卡|信息栏/i.test(match)) {
    return 'state_panel';
  }
  if (/time|timestamp|clock|date|weather|location|scene|时间|日期|节气|时辰|天气|地点|场景/i.test(match)) {
    return 'meta';
  }
  if (/^(?:ta_zh|story|content|prose|narrative|body|main_text|zh|cn)$/i.test(match)) {
    return 'unwrap';
  }
  if (kind === 'fence' && /^(?:yaml|yml|json|status|ini|toml|table)$/i.test(match)) {
    return /好感|hp|mp|金币|银两|地点|时间|状态|属性|背包/i.test(keyText) ? 'state_panel' : 'drop';
  }
  return null;
}

/**
 * Scans raw floor texts and extracts distinct structured block signatures with short samples.
 *
 * @param {Array<string|{ text?: string, rawText?: string, mes?: string }>} inputs
 * @param {{ maxBlocks?: number }} [options]
 * @returns {Array<{ key: string, kind: 'details'|'tag'|'html'|'img'|'fence', match: string, count: number, sample: string, suggestedRole: string|null }>}
 */
export function scanMarkupBlocks(inputs: any[] = [], { maxBlocks = 30 }: Record<string, any> = {}) {
  const texts = (Array.isArray(inputs) ? inputs : [inputs])
    .map(item => (typeof item === 'string' ? item : String(item?.rawText ?? item?.mes ?? item?.text ?? '')))
    .filter(Boolean);

  const found = new Map<any, any>();
  const record = (kind, match, sampleText) => {
    const cleanMatch = String(match || '').trim();
    if (!cleanMatch) return;
    const key = `${kind}:${cleanMatch}`;
    const existing = found.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    const sample = String(sampleText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const entry = {
      key,
      kind,
      match: cleanMatch,
      count: 1,
      sample,
      suggestedRole: null,
    };
    entry.suggestedRole = inferHeuristicBlockRole(entry);
    found.set(key, entry);
  };

  for (const raw of texts) {
    // 1. <details><summary>Title</summary>...</details>
    const detailsRe = /<details\b[^>]*>[\s\S]*?<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
    let m;
    while ((m = detailsRe.exec(raw)) !== null) {
      const title = String(m[1] || '').replace(/<[^>]+>/g, '').trim().slice(0, 40);
      if (title) record('details', title, m[2]);
    }

    // 2. <style> / <script> & classed/id'd frontend HTML containers
    const styleScriptRe = /<(style|script)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    while ((m = styleScriptRe.exec(raw)) !== null) {
      record('html', m[1].toLowerCase(), m[2]);
    }
    const htmlBoxRe = /<(div|span|section|aside|header|footer|table)\b[^>]*\b(?:class|id)\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\1>/gi;
    while ((m = htmlBoxRe.exec(raw)) !== null) {
      const tag = m[1].toLowerCase();
      const firstToken = String(m[2] || '').trim().split(/\s+/)[0];
      if (firstToken) record('html', `${tag}.${firstToken}`, m[3]);
    }

    // 3. Inline avatar / image markup: <img>Name:Mood</img> or <img ...>
    if (/<img>[^<\n]{1,60}<\/img>/i.test(raw)) {
      const im = raw.match(/<img>([^<\n]{1,60})<\/img>/i);
      record('img', 'img_inline', im?.[0] || '<img>...</img>');
    }
    if (/<img\b[^>]*>/i.test(raw)) {
      const im = raw.match(/<img\b[^>]*>/i);
      record('img', 'img_tag', im?.[0] || '<img ...>');
    }

    // 4. Custom XML-like tags (<tagName>...</tagName>)
    const customTagRe = /<([a-zA-Z][a-zA-Z0-9_-]{1,32})\b[^>]*>([\s\S]*?)<\/\1>/g;
    while ((m = customTagRe.exec(raw)) !== null) {
      const tagName = m[1];
      if (STANDARD_INLINE_HTML_TAGS.has(tagName.toLowerCase())) continue;
      record('tag', tagName, m[2]);
    }

    // 5. Fenced code blocks (```yaml / ```status / ```json ...)
    const fenceRe = /```([a-zA-Z0-9_-]{0,20})\s*\r?\n([\s\S]*?)```/g;
    while ((m = fenceRe.exec(raw)) !== null) {
      const lang = String(m[1] || 'text').trim().toLowerCase();
      record('fence', lang, m[2]);
    }
  }

  return Array.from(found.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, maxBlocks);
}

/**
 * Applies classified block rules to a raw floor text, stripping/unwrapping blocks and
 * returning separated structured channels (`meta`, `statePanels`, `innerBlocks`) for Observer.
 *
 * @param {string} rawText
 * @param {Array<{ key: string, kind: string, match: string, role: string }>} rules
 * @returns {{ text: string, meta: string[], statePanels: string[], innerBlocks: string[], appliedRules: string[] }}
 */
export function applyBlockRulesToText(rawText, rules: any[] = []) {
  let text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  const meta = [];
  const statePanels = [];
  const innerBlocks = [];
  const appliedSet = new Set<any>();

  if (!text || !Array.isArray(rules) || rules.length === 0) {
    return { text, meta, statePanels, innerBlocks, appliedRules: [] };
  }

  const routeContent = (rule, innerText) => {
    const cleanInner = String(innerText || '').replace(/<[^>]+>/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
    appliedSet.add(`${rule.key}->${rule.role}`);
    if (rule.role === 'unwrap') return `\n${String(innerText || '').trim()}\n`;
    if (rule.role === 'meta' && cleanInner) meta.push(`[${rule.match}] ${cleanInner.slice(0, 200)}`);
    else if (rule.role === 'state_panel' && cleanInner) statePanels.push(`[${rule.match}] ${cleanInner.slice(0, 600)}`);
    else if (rule.role === 'inner_only' && cleanInner) innerBlocks.push(`[${rule.match}] ${cleanInner.slice(0, 500)}`);
    return '';
  };

  // Ensure img_inline rules run before generic img_tag rules so `<img>Name:Mood</img>` is not half-stripped.
  const orderedRules = [...rules].sort((a, b) => {
    const rank = (r) => (r?.kind === 'img' && r?.match === 'img_inline' ? 0 : (r?.kind === 'img' ? 1 : 0));
    return rank(a) - rank(b);
  });

  for (const rule of orderedRules) {
    if (!rule || !BLOCK_ROLES.includes(rule.role) || !rule.match) continue;
    const esc = escapeRegExp(rule.match);

    if (rule.kind === 'details') {
      // Match each <details>...</details> individually without crossing </details> boundaries
      // so intervening story prose between sibling <details> blocks is never consumed.
      const matchLower = String(rule.match).toLowerCase();
      text = text.replace(/<details\b[^>]*>([\s\S]*?)<\/details>/gi, (whole, inner) => {
        const sumMatch = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*)/i);
        if (!sumMatch) return whole;
        const summaryPlain = String(sumMatch[1] || '').replace(/<[^>]+>/g, '').trim().toLowerCase();
        if (!summaryPlain.includes(matchLower)) return whole;
        return routeContent(rule, sumMatch[2]);
      });
    } else if (rule.kind === 'tag') {
      const re = new RegExp(`<${esc}\\b[^>]*>([\\s\\S]*?)<\\/${esc}>`, 'gi');
      text = text.replace(re, (_, body) => routeContent(rule, body));
    } else if (rule.kind === 'html') {
      if (/^(style|script|svg)$/i.test(rule.match)) {
        const re = new RegExp(`<${esc}\\b[^>]*>([\\s\\S]*?)<\\/${esc}>`, 'gi');
        text = text.replace(re, (_, body) => routeContent(rule, body));
      } else if (rule.match.includes('.')) {
        const [tag, cls] = rule.match.split('.');
        const re = new RegExp(
          `<${escapeRegExp(tag)}\\b[^>]*\\b(?:class|id)\\s*=\\s*["'][^"']*\\b${escapeRegExp(cls)}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/${escapeRegExp(tag)}>`,
          'gi',
        );
        text = text.replace(re, (_, body) => routeContent(rule, body));
      }
    } else if (rule.kind === 'img') {
      if (rule.match === 'img_inline') {
        text = text.replace(/<img>([^<\n]{1,60})<\/img>/gi, (_, body) => routeContent(rule, body));
      } else {
        text = text.replace(/<img\b[^>]*>/gi, (whole) => routeContent(rule, whole));
      }
    } else if (rule.kind === 'fence') {
      const re = new RegExp('```' + esc + '\\s*\\r?\\n([\\s\\S]*?)```', 'gi');
      text = text.replace(re, (_, body) => routeContent(rule, body));
    }
  }

  return {
    text: text.replace(/\n{3,}/g, '\n\n').trim(),
    meta,
    statePanels,
    innerBlocks,
    appliedRules: Array.from(appliedSet),
  };
}

/**
 * Merges newly classified rules into existing `ledger.blockRules`, respecting `userLocked: true`.
 */
export function mergeBlockRules(existingRules: any[] = [], incomingRules: any[] = []) {
  const byKey = new Map<any, any>();
  for (const r of Array.isArray(existingRules) ? existingRules : []) {
    if (r && r.key && BLOCK_ROLES.includes(r.role)) {
      byKey.set(r.key, { ...r });
    }
  }
  for (const r of Array.isArray(incomingRules) ? incomingRules : []) {
    if (!r || !r.key || !BLOCK_ROLES.includes(r.role)) continue;
    const prev = byKey.get(r.key);
    if (prev && prev.userLocked === true && !r.fromUser) continue;
    byKey.set(r.key, {
      key: r.key,
      kind: r.kind || prev?.kind || 'tag',
      match: r.match || prev?.match || r.key.split(':').slice(1).join(':'),
      role: r.role,
      sample: r.sample || prev?.sample || '',
      userLocked: r.fromUser ? true : Boolean(prev?.userLocked),
    });
  }
  return Array.from(byKey.values());
}

/**
 * Classifies unknown scanned markup blocks using heuristics first, and optional secondary LLM
 * for ambiguous card/preset-specific blocks.
 */
export async function classifyScannedBlocks({
  scannedBlocks = [],
  existingRules = [],
  apiConfig = null,
  signal = null,
}: Record<string, any> = {}) {
  const existingByKey = new Map((Array.isArray(existingRules) ? existingRules : []).map(r => [r.key, r]));
  const heuristicResolved = [];
  const needLlm = [];

  for (const blk of scannedBlocks) {
    if (!blk || !blk.key) continue;
    const existing = existingByKey.get(blk.key);
    if (existing && existing.userLocked) continue;
    if (blk.suggestedRole && BLOCK_ROLES.includes(blk.suggestedRole)) {
      heuristicResolved.push({
        key: blk.key,
        kind: blk.kind,
        match: blk.match,
        role: blk.suggestedRole,
        sample: blk.sample,
      });
    } else if (!existing) {
      needLlm.push(blk);
    }
  }

  let llmResolved = [];
  if (needLlm.length > 0 && apiConfig && (apiConfig.customTransport || apiConfig.baseUrl || apiConfig.profileId)) {
    const sysPrompt = [
      '你是酒馆角色扮演正文区块分类器。请判断给定的折叠块/自定义标签/前端HTML块属于以下 5 类中的哪一类，仅输出合法 JSON：',
      '- drop：思考过程、思考简报、前端小头像/CSS/JS装饰、场外OOC、选项菜单（需彻底剥离）',
      '- unwrap：纯叙事正文外层包装壳（需剥壳保留正文）',
      '- meta：预设自带的时间戳、日期、天气、地点头尾条（从正文剥离，作为时间场景元数据给写档参考）',
      '- state_panel：纯文字手搓的假MVU、状态栏、属性背包好感面板（从正文剥离，供写档辅助填表）',
      '- inner_only：角色内心独白、心理活动、日记、暗中盘算块（从公开正文剥离，强制标为 inner_only 私密观察）',
      '输出格式：{ "classifications": [{ "key": "原样key", "role": "drop|unwrap|meta|state_panel|inner_only" }] }',
    ].join('\n');
    const userPrompt = JSON.stringify({
      blocks: needLlm.map(b => ({ key: b.key, kind: b.kind, match: b.match, sample: b.sample })),
    });
    try {
      const raw = await callSecondaryLLM({
        role: 'retriever',
        systemPrompt: sysPrompt,
        userPrompt,
        apiConfig,
        signal,
      });
      const parsed = (raw && typeof raw === 'object') ? raw : parseRobustJson(raw);
      const list = Array.isArray(parsed?.classifications) ? parsed.classifications : [];
      const byKey = new Map(needLlm.map(b => [b.key, b]));
      for (const item of list) {
        const blk = byKey.get(item?.key);
        if (blk && BLOCK_ROLES.includes(item?.role)) {
          llmResolved.push({
            key: blk.key,
            kind: blk.kind,
            match: blk.match,
            role: item.role,
            sample: blk.sample,
          });
        }
      }
    } catch {
      // Graceful fallback: leave unknown blocks unclassified rather than breaking init
    }
  }

  return mergeBlockRules(existingRules, [...heuristicResolved, ...llmResolved]);
}

const DEFAULT_INNER_ONLY_TAG_RE = /<(?:ta_inner|inner|inner_monologue|inner_thought|character_thought|secret_thought)(?:\s[^>]*)?>[\s\S]*?<\/(?:ta_inner|inner|inner_monologue|inner_thought|character_thought|secret_thought)\s*>/gi;

/**
 * Strips ONLY explicitly marked `inner_only` blocks (from `blockRules` with `role === 'inner_only'`
 * plus built-in inner monologue XML tags) without leaving any "secret hidden" placeholder text.
 */
export function stripInnerOnlyBlocksFromText(rawText: string, blockRules: any[] = []): { text: string; changed: boolean } {
  const input = typeof rawText === 'string' ? rawText : '';
  if (!input) return { text: input, changed: false };

  let text = input;
  const innerRules = (Array.isArray(blockRules) ? blockRules : []).filter(r => r && r.role === 'inner_only');
  if (innerRules.length > 0) {
    const res = applyBlockRulesToText(text, innerRules);
    if (res.appliedRules.length > 0) {
      text = res.text;
    }
  }

  text = text.replace(DEFAULT_INNER_ONLY_TAG_RE, '');
  text = text.replace(/\n{3,}/g, '\n\n').trim();

  if (text === input.trim()) {
    return { text: input, changed: false };
  }
  return { text, changed: true };
}

/**
 * Resolves a SillyTavern chat message's active raw text using the exact same nullish fallback chain
 * as `cleanChatRange` and `readRawFloorSlice`: `msg.mes ?? activeSwipe ?? msg.text ?? ''`.
 */
export function resolveChatMessageRawText(msg: any): string {
  if (!msg || typeof msg !== 'object') return '';
  const activeSwipe = Array.isArray(msg.swipes) ? msg.swipes[msg.swipe_id ?? 0] : undefined;
  const raw = msg.mes ?? activeSwipe ?? msg.text ?? '';
  return typeof raw === 'string' ? raw : String(raw);
}

/**
 * Non-destructively redacts explicit `inner_only` blocks across `[startFloor, endFloor]` on a shallow copy
 * of `chat`. Always writes redacted text (including `''` for pure inner-only messages) onto a cloned message
 * object's `mes` field so downstream `mes ?? activeSwipe ?? text` never falls back to unredacted `swipes`/`text`.
 * NEVER mutates the caller's `chat` array or any original message object.
 */
export function redactChatSliceInnerOnly(
  chat: any[],
  startFloor: number,
  endFloor: number,
  blockRules: any[] = [],
): { chatCopy: any[]; maskedCount: number } {
  if (!Array.isArray(chat) || chat.length === 0) {
    return { chatCopy: Array.isArray(chat) ? chat.slice() : [], maskedCount: 0 };
  }
  const safeStart = Math.max(0, Math.floor(Number(startFloor) || 0));
  const safeEnd = Math.min(chat.length - 1, Math.floor(Number(endFloor) || 0));
  const chatCopy = chat.slice();
  let maskedCount = 0;

  for (let i = safeStart; i <= safeEnd; i++) {
    const msg = chatCopy[i];
    if (!msg || typeof msg !== 'object') continue;
    const rawText = resolveChatMessageRawText(msg);
    if (!rawText) continue;
    const res = stripInnerOnlyBlocksFromText(rawText, blockRules);
    if (res.changed) {
      chatCopy[i] = { ...msg, mes: res.text };
      maskedCount += 1;
    }
  }

  return { chatCopy, maskedCount };
}

/**
 * Non-destructively masks explicit `inner_only` blocks on recent floors of a chat array.
 * Returns a new array where only modified entries are shallow-cloned (`{ ...msg, mes }`).
 * NEVER mutates the caller's `chat` array or any original message object inside it.
 */
export function maskInnerOnlyBlocksInChatCopy(
  chat: any[],
  ledger: Record<string, any> | null = null,
  { keepRecentFloors = 16 }: { keepRecentFloors?: number } = {},
): { maskedChat: any[]; maskedCount: number } {
  if (!Array.isArray(chat) || chat.length === 0) {
    return { maskedChat: Array.isArray(chat) ? chat.slice() : [], maskedCount: 0 };
  }
  const blockRules = Array.isArray(ledger?.blockRules) ? ledger.blockRules : [];
  const windowSize = Math.max(1, Math.floor(Number(keepRecentFloors) || 16));
  const startIdx = Math.max(0, chat.length - windowSize);
  const { chatCopy, maskedCount } = redactChatSliceInnerOnly(chat, startIdx, chat.length - 1, blockRules);
  return { maskedChat: chatCopy, maskedCount };
}
