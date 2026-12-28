/**
 * Mode 2: Isolated Read-Only Memory Subagent & Implicit Gate (ArcLedger v2)
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Features:
 * - Composite implicit gate (`shouldRunSubagent`) combining thread urgency, open knots,
 *   archived/dormant cue hits, significant MVU deltas, and terse replies with open knots.
 * - 1-turn scene-transition peer union (`resolveActiveTurnPeers`).
 * - Bounded multi-turn tool-calling loop (`runMemorySubagent`) over the 4 unified read tools,
 *   with automatic single-shot JSON fallback, AbortSignal cancellation, and per-run timeout.
 * - Review Focus #3c: Local authoritative `knownBy` re-hydration from ledger records,
 *   off-screen secret dropping, and inline dramatic-irony epistemic warnings (<= 5 items).
 */

import { createReadTools } from './read-tools.js';
import { cleanChatRange } from './regex-cleaner.js';
import { redactChatSliceInnerOnly, resolveChatMessageRawText } from './block-classifier.js';
import { isRecordAuthorizedForCurrentScene } from './epistemic-policy.js';
import { callSecondaryLLM, parseRobustJson, assertNotTruncated, FOXFOLIO_ENVELOPE_RULE } from './llm-agents.js';
import { normalizeTextForCompare } from './message-key.js';
import { buildContextualizedQuery } from './local-search.js';

const DEFAULT_MAX_TURNS = 2;
const DEFAULT_TIMEOUT_MS = 600000;
const MAX_UNARCHIVED_CONTEXT_CHARS = 60000;
const MAX_TOOL_HISTORY_CHARS = 18000;
const MAX_VERIFIED_ITEMS = 5;
const TERSE_REPLY_MAX_CHARS = 12;
const TOOLS_UNSUPPORTED_RE = /tools|function_call|unsupported|tool_choice|\b400\b/i;

function resolveCanonicalPeerId(ledger, rawPeerId) {
  if (!rawPeerId || typeof rawPeerId !== 'string') return '';
  const trimmed = rawPeerId.trim();
  if (!trimmed) return '';
  if (trimmed === 'user') return 'user';

  const peers = ledger?.peers || {};
  let candidateId = trimmed;

  if (!peers[candidateId]) {
    const byName = (Object.values(peers) as any[]).find(
      p => p && p.status !== 'merged' && (p.name === trimmed || (Array.isArray(p.aliases) && p.aliases.includes(trimmed))),
    );
    if (!byName) return trimmed;
    candidateId = byName.id;
  }

  let cur = candidateId;
  const visited = new Set<any>();
  while (peers[cur]?.status === 'merged' && peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = peers[cur].mergedInto;
  }
  return cur;
}

function getPeerDisplayName(ledger, peerId) {
  if (!peerId) return '';
  if (peerId === 'user') return 'user';
  return ledger?.peers?.[peerId]?.name || peerId;
}

function dedupeIds(list) {
  const seen = new Set<any>();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isSignificantNumericChange(before, after) {
  const diff = Math.abs(after - before);
  if (diff === 0) return false;
  const rel = before !== 0 ? diff / Math.abs(before) : diff;
  return diff >= 5 || rel >= 0.1;
}

function isSignificantMvuDelta(delta) {
  if (!delta) return false;
  if (typeof delta === 'string') {
    const trimmed = delta.trim();
    if (!trimmed) return false;
    const numMatch = trimmed.match(/(-?\d+(?:\.\d+)?)\s*->\s*(-?\d+(?:\.\d+)?)/);
    if (numMatch) {
      return isSignificantNumericChange(Number(numMatch[1]), Number(numMatch[2]));
    }
    return true;
  }
  if (typeof delta !== 'object') return false;
  if (delta.significant === false) return false;
  if (delta.significant === true) return true;
  if (typeof delta.before === 'number' && typeof delta.after === 'number') {
    return isSignificantNumericChange(delta.before, delta.after);
  }
  if (delta.before !== undefined || delta.after !== undefined) {
    return JSON.stringify(delta.before) !== JSON.stringify(delta.after);
  }
  if (typeof delta.formatted === 'string' && delta.formatted.trim()) {
    return isSignificantMvuDelta(delta.formatted);
  }
  return false;
}

function textMentionsAnyTerm(cleanLower, terms) {
  if (!cleanLower) return false;
  for (const raw of terms) {
    if (typeof raw !== 'string') continue;
    const term = raw.trim().toLowerCase();
    if (term && cleanLower.includes(term)) return true;
  }
  return false;
}

/**
 * Resolves the deduplicated union of active-turn peer IDs:
 * `sceneState.presentPeers`, any non-merged peer whose name/alias appears in `latestUserText`
 * (covering 1-turn scene transitions), and `'user'`.
 *
 * @param {object} ledger
 * @param {string} [latestUserText]
 * @returns {string[]}
 */
export function resolveActiveTurnPeers(ledger, latestUserText = '') {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const cleanLower = normalizeTextForCompare(latestUserText).toLowerCase();
  const collected = [];

  const presentPeers = Array.isArray(safeLedger.worldState?.sceneState?.presentPeers)
    ? safeLedger.worldState.sceneState.presentPeers
    : [];
  for (const pid of presentPeers) {
    const canonical = resolveCanonicalPeerId(safeLedger, pid);
    if (canonical) collected.push(canonical);
  }

  if (cleanLower) {
    for (const peer of (Object.values(safeLedger.peers || {}) as any[])) {
      if (!peer || typeof peer !== 'object' || peer.status === 'merged') continue;
      const names = [peer.name, ...(Array.isArray(peer.aliases) ? peer.aliases : [])];
      if (textMentionsAnyTerm(cleanLower, names)) {
        const canonical = resolveCanonicalPeerId(safeLedger, peer.id);
        if (canonical) collected.push(canonical);
      }
    }
  }

  collected.push('user');
  return dedupeIds(collected);
}

/**
 * Composite implicit gate deciding whether the Mode 2 memory subagent should run this turn.
 * Never triggers solely on message length or question marks.
 *
 * @param {object} params
 * @returns {{ trigger: boolean, reasons: string[] }}
 */
export function shouldRunSubagent({
  ledger,
  latestUserText = '',
  recentMvuDeltas,
  forceDeepRecall = false,
  gateMode = 'auto',
  enableMvuGate = true,
}: Record<string, any> = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const mode = gateMode || 'auto';

  if (forceDeepRecall === true) {
    return { trigger: true, reasons: ['force_deep_recall'] };
  }
  if (mode === 'manual') {
    return { trigger: false, reasons: [] };
  }
  if (mode === 'always') {
    return { trigger: true, reasons: ['gate_mode_always'] };
  }

  const reasons = [];
  const cleanText = normalizeTextForCompare(latestUserText);
  const cleanLower = cleanText.toLowerCase();
  const threads = Array.isArray(safeLedger.threads) ? safeLedger.threads : [];
  const relations = Array.isArray(safeLedger.relations) ? safeLedger.relations : [];
  const observations = Array.isArray(safeLedger.observations) ? safeLedger.observations : [];
  const peers = (Object.values(safeLedger.peers || {}) as any[]);

  // (a) Open/armed urgent thread or high-intensity open knot
  const hasUrgentThread = threads.some(
    th =>
      th &&
      (th.status === 'armed' ||
        (th.status === 'open' &&
          (th.urgent === true ||
            th.priority === 'urgent' ||
            th.priority === 'high' ||
            Number(th.importance) >= 4))),
  );
  const hasHighKnot = relations.some(
    rel =>
      rel &&
      Array.isArray(rel.openKnots) &&
      rel.openKnots.some(
        k => k && (k.status === 'open' || !k.status) && String(k.intensity || '').toLowerCase() === 'high',
      ),
  );
  if (hasUrgentThread || hasHighKnot) {
    reasons.push('urgent_thread_or_high_knot');
  }

  // (b) Archived observations or dormant peers exist AND latestUserText mentions peer/item/location/triggerCue
  const hasArchivedObs = observations.some(o => o && o.archived === true);
  const hasDormantPeers = peers.some(p => p && p.status === 'dormant');
  if ((hasArchivedObs || hasDormantPeers) && cleanLower) {
    const candidateTerms = [];
    for (const p of peers) {
      if (!p || p.status === 'merged') continue;
      if (p.name) candidateTerms.push(p.name);
      if (Array.isArray(p.aliases)) candidateTerms.push(...p.aliases);
    }
    for (const item of safeLedger.worldState?.items || []) {
      if (typeof item === 'string') candidateTerms.push(item);
      else if (item && typeof item === 'object') {
        if (item.name) candidateTerms.push(item.name);
        if (item.title) candidateTerms.push(item.title);
      }
    }
    for (const loc of safeLedger.worldState?.locations || []) {
      if (typeof loc === 'string') candidateTerms.push(loc);
      else if (loc && typeof loc === 'object') {
        if (loc.name) candidateTerms.push(loc.name);
        if (loc.title) candidateTerms.push(loc.title);
      }
    }
    for (const th of threads) {
      if (!th || th.status === 'resolved' || th.status === 'dropped') continue;
      if (Array.isArray(th.triggerCues)) candidateTerms.push(...th.triggerCues);
    }

    if (textMentionsAnyTerm(cleanLower, candidateTerms)) {
      reasons.push('archived_or_dormant_cue_match');
    }
  }

  // (c) Significant recentMvuDeltas present
  if (enableMvuGate !== false) {
    const deltas = Array.isArray(recentMvuDeltas)
      ? recentMvuDeltas
      : (Array.isArray(safeLedger.mvuMirror?.recentDeltas) ? safeLedger.mvuMirror.recentDeltas : []);
    if (deltas.some(isSignificantMvuDelta)) {
      reasons.push('significant_mvu_deltas');
    }
  }

  // (d) Terse reply (<= 12 trimmed chars) while any present peer has an open knot
  if (cleanText.length > 0 && cleanText.length <= TERSE_REPLY_MAX_CHARS) {
    const presentSet = new Set(
      (Array.isArray(safeLedger.worldState?.sceneState?.presentPeers)
        ? safeLedger.worldState.sceneState.presentPeers
        : []
      )
        .map(pid => resolveCanonicalPeerId(safeLedger, pid))
        .filter(pid => pid && pid !== 'user'),
    );
    const presentPeerHasOpenKnot =
      presentSet.size > 0 &&
      relations.some(rel => {
        if (!rel || !Array.isArray(rel.openKnots)) return false;
        const fromId = resolveCanonicalPeerId(safeLedger, rel.fromId);
        const toId = resolveCanonicalPeerId(safeLedger, rel.toId);
        if (!presentSet.has(fromId) && !presentSet.has(toId)) return false;
        return rel.openKnots.some(k => k && (k.status === 'open' || !k.status));
      });
    if (presentPeerHasOpenKnot) {
      reasons.push('terse_reply_with_open_knot');
    }
  }

  return {
    trigger: reasons.length > 0,
    reasons,
  };
}

export function buildSubagentSystemPrompt() {
  return `你是角色扮演记忆系统的「只读幕后检索子代理」。
你的职责是使用只读工具（或提供的记忆目录）检索与当前对话最相关的历史事实、未完线程、人物关系与原话线索，最终输出严格 JSON。
核心约束：
1. 只能输出合法 JSON，格式为 { "items": [ { "sourceObsIds": ["obs_..."], "sourceThreadIds": ["th_..."], "summary": "简明事实或伏笔(<=100字)", "quote": "可选原话", "quoteFloor": 1 } ] }。
2. 每条 item 必须至少引用一个真实存在的 sourceObsIds 或 sourceThreadIds，严禁编造不存在的 ID。
3. 严禁泄露仅由不在场角色知晓的幕后秘密。
4. 最多返回 5 条最关键的记忆项。
5. ${FOXFOLIO_ENVELOPE_RULE}`;
}

function buildUnarchivedFloorsContext({
  ledger,
  chat = [],
  nativeRegex = null,
  cleanerOptions = {},
  maxChars = MAX_UNARCHIVED_CONTEXT_CHARS,
}: Record<string, any> = {}) {
  if (!Array.isArray(chat) || chat.length === 0) return [];
  const lastArchived = Number.isInteger(ledger?.lastArchivedFloor) ? ledger.lastArchivedFloor : -1;
  const startFloor = Math.max(0, lastArchived + 1);
  const endFloor = chat.length - 1;
  if (startFloor > endFloor) return [];

  const blockRules = Array.isArray(cleanerOptions?.blockRules) ? cleanerOptions.blockRules : [];
  const { chatCopy: maskedChat } = redactChatSliceInnerOnly(chat, startFloor, endFloor, blockRules);

  let cleanedRows;
  try {
    cleanedRows = cleanChatRange(maskedChat, startFloor, endFloor, {
      ...(cleanerOptions || {}),
      nativeRegex: nativeRegex || undefined,
    });
  } catch {
    cleanedRows = [];
    for (let f = startFloor; f <= endFloor; f++) {
      const m = maskedChat[f];
      if (!m) continue;
      cleanedRows.push({
        floor: f,
        role: m.is_user ? 'user' : 'assistant',
        name: m.name || '',
        text: resolveChatMessageRawText(m),
      });
    }
  }

  const selected = [];
  let usedChars = 0;
  for (let i = cleanedRows.length - 1; i >= 0; i--) {
    const row = cleanedRows[i];
    const text = String(row?.text || '').trim();
    if (!text) continue;
    const remaining = maxChars - usedChars;
    if (remaining <= 0) break;
    const clipped = text.length > remaining ? `${text.slice(0, remaining)}…` : text;
    selected.push({
      floor: row.floor,
      role: row.role || (chat[row.floor]?.is_user ? 'user' : 'assistant'),
      name: row.name || chat[row.floor]?.name || '',
      text: clipped,
    });
    usedChars += clipped.length;
  }
  return selected.reverse();
}

function buildCompactLedgerIndex(ledger, mvuMirror = null) {
  const peers = (Object.values(ledger?.peers || {}) as any[]).filter(p => p && p.status !== 'merged');
  const tables = (Object.entries(ledger?.customTables || {}) as [string, any][]).map(([tid, t]) => ({
    tableId: tid,
    name: t?.schema?.name || tid,
    rows: Array.isArray(t?.rows) ? t.rows.length : 0,
  }));
  const recentDeltas = Array.isArray(mvuMirror?.recentDeltas)
    ? mvuMirror.recentDeltas.slice(0, 6)
    : (Array.isArray(ledger?.mvuMirror?.recentDeltas) ? ledger.mvuMirror.recentDeltas.slice(0, 6) : []);
  return {
    lastArchivedFloor: ledger?.lastArchivedFloor ?? -1,
    observations: Array.isArray(ledger?.observations) ? ledger.observations.length : 0,
    epochs: Array.isArray(ledger?.epochs) ? ledger.epochs.length : 0,
    peers: peers.length,
    relations: Array.isArray(ledger?.relations) ? ledger.relations.length : 0,
    threads: Array.isArray(ledger?.threads) ? ledger.threads.length : 0,
    customTables: tables,
    recentMvuDeltas: recentDeltas,
  };
}

function trimToolHistoryForBudget(toolHistory, maxChars = MAX_TOOL_HISTORY_CHARS) {
  if (!Array.isArray(toolHistory) || toolHistory.length === 0) return [];
  const raw = JSON.stringify(toolHistory);
  if (raw.length <= maxChars) return toolHistory;

  return toolHistory.map(entry => ({
    ...entry,
    toolResults: (entry.toolResults || []).map(tr => {
      const s = JSON.stringify(tr.output);
      const perItemCap = Math.max(1200, Math.floor(maxChars / Math.max(1, (entry.toolResults || []).length)));
      if (s.length <= perItemCap) return tr;
      return {
        ...tr,
        output: {
          truncated: true,
          preview: `${s.slice(0, perItemCap)}…`,
        },
      };
    }),
  }));
}

function buildToolTurnUserPrompt({
  ledger,
  latestUserText,
  activeTurnPeers,
  unarchivedRecentFloors = [],
  ledgerIndex = null,
  hydeCueHints = [],
  toolHistory,
  turn,
  maxTurns,
}: Record<string, any>) {
  return JSON.stringify({
    latestUserText,
    sceneState: ledger?.worldState?.sceneState || {},
    activeTurnPeers: activeTurnPeers.map(pid => ({ id: pid, name: getPeerDisplayName(ledger, pid) })),
    ...(turn === 0 && ledgerIndex ? { ledgerIndex } : {}),
    ...(turn === 0 && Array.isArray(hydeCueHints) && hydeCueHints.length > 0 ? { hydeCueHints } : {}),
    ...(turn === 0
      ? { unarchivedRecentFloors }
      : (Array.isArray(unarchivedRecentFloors) && unarchivedRecentFloors.length > 0
        ? { unarchivedRecentFloorsOmitted: true }
        : {})),
    turn: turn + 1,
    maxTurns,
    remainingTurns: Math.max(0, maxTurns - turn - 1),
    instruction:
      turn >= maxTurns - 1
        ? '这是最后一轮，请停止调用工具，直接基于已有 toolHistory 工具结果输出最终 JSON。'
        : (turn === 0
          ? 'ledgerIndex 与 unarchivedRecentFloors 已完整提供目录索引和尚未归档的近期原文，无需调用 list_memory_index 或用 read_raw_floors 重复读近楼；请直接用 search_ledger 检索久远历史记忆/伏笔/关系，信息足够时直接输出最终 JSON。'
          : '请基于已有 toolHistory 继续用 search_ledger 补充检索或直接输出最终 JSON。'),
    toolHistory: trimToolHistoryForBudget(toolHistory),
    outputSchema: {
      items: [
        {
          sourceObsIds: ['obs_id'],
          sourceThreadIds: ['th_id'],
          summary: '客观事实或未解线索摘要',
          quote: '可选原话引用',
          quoteFloor: 1,
        },
      ],
    },
  });
}

function buildSingleShotCatalogUserPrompt({ ledger, latestUserText, activeTurnPeers, unarchivedRecentFloors = [], hydeCueHints = [] }: Record<string, any>) {
  const obsCatalog = (Array.isArray(ledger?.observations) ? ledger.observations : [])
    .filter(o => o && typeof o === 'object' && !o.supersededBy && isRecordAuthorizedForCurrentScene(ledger, o))
    .slice(-80)
    .map(o => ({
      id: o.id,
      floor: o.sourceFloor ?? null,
      category: o.category || 'event',
      frame: o.frame || 'present',
      archived: Boolean(o.archived),
      knownBy: Array.isArray(o.knownBy) ? o.knownBy : [],
      fact: o.fact || '',
      quote: o.verifiedQuotes?.[0]?.text || undefined,
    }));

  const threadCatalog = (Array.isArray(ledger?.threads) ? ledger.threads : [])
    .filter(t => t && typeof t === 'object' && isRecordAuthorizedForCurrentScene(ledger, t))
    .map(t => ({
      id: t.id,
      type: t.type,
      status: t.status,
      title: t.title || '',
      detail: t.detail || '',
      knownBy: Array.isArray(t.knownBy) ? t.knownBy : [],
      involvedPeers: Array.isArray(t.involvedPeers) ? t.involvedPeers : [],
    }));

  const epochCatalog = (Array.isArray(ledger?.epochs) ? ledger.epochs : [])
    .slice(-16)
    .map(ep => ({
      id: ep.id,
      floors: `${ep.startFloor ?? 0}~${ep.endFloor ?? 0}`,
      title: ep.title || '',
      summary: String(ep.summary || '').slice(0, 160),
    }));

  return JSON.stringify({
    mode: 'single_shot_fallback',
    latestUserText,
    sceneState: ledger?.worldState?.sceneState || {},
    unarchivedRecentFloors,
    ...(Array.isArray(hydeCueHints) && hydeCueHints.length > 0 ? { hydeCueHints } : {}),
    activeTurnPeers: activeTurnPeers.map(pid => ({ id: pid, name: getPeerDisplayName(ledger, pid) })),
    ...(epochCatalog.length > 0 ? { epochs: epochCatalog } : {}),
    observations: obsCatalog,
    threads: threadCatalog,
    outputSchema: {
      items: [
        {
          sourceObsIds: ['obs_id'],
          sourceThreadIds: ['th_id'],
          summary: '客观事实或未解线索摘要',
          quote: '可选原话引用',
          quoteFloor: 1,
        },
      ],
    },
  });
}

function normalizeIdArray(primary, fallbackSingle) {
  const raw = Array.isArray(primary)
    ? primary
    : (typeof fallbackSingle === 'string' && fallbackSingle.trim() ? [fallbackSingle] : []);
  return dedupeIds(raw);
}

/**
 * Review Focus #3c Local Epistemic Verifier:
 * - Never trusts subagent-claimed `knownBy`.
 * - Re-hydrates authoritative `knownBy` from `ledger.observations` / `ledger.threads`.
 * - Computes intersection across cited records; drops ungrounded items or off-screen secrets
 *   with zero overlap against `activeTurnPeers`.
 * - Attaches inline `epistemicWarning` when an informed active-turn peer co-exists with
 *   at least one uninformed active-turn NPC.
 * - Caps final list at 5 items max.
 */
export function verifySubagentItems(rawItems, ledger, activeTurnPeers) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];

  const obsMap = new Map(
    (Array.isArray(ledger?.observations) ? ledger.observations : [])
      .filter(o => o && typeof o === 'object' && o.id)
      .map(o => [o.id, o]),
  );
  const threadMap = new Map(
    (Array.isArray(ledger?.threads) ? ledger.threads : [])
      .filter(t => t && typeof t === 'object' && t.id)
      .map(t => [t.id, t]),
  );

  const activeSet = new Set(activeTurnPeers);
  const verified = [];

  for (const raw of rawItems) {
    if (verified.length >= MAX_VERIFIED_ITEMS) break;
    if (!raw || typeof raw !== 'object') continue;

    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    if (!summary) continue;

    const candObsIds = normalizeIdArray(raw.sourceObsIds ?? raw.obsIds, raw.sourceObsId);
    const candThreadIds = normalizeIdArray(raw.sourceThreadIds ?? raw.threadIds, raw.sourceThreadId);

    const validObsIds = [];
    const validThreadIds = [];
    const citedKnownSets = [];

    let nonPresentFrame = null;
    let blockedByForbiddenObs = false;
    for (const oid of candObsIds) {
      const obs: any = obsMap.get(oid);
      if (!obs) continue;
      if (obs.supersededBy || !isRecordAuthorizedForCurrentScene(ledger, obs)) {
        blockedByForbiddenObs = true;
        break;
      }
      if (obs.frame && obs.frame !== 'present' && !nonPresentFrame) {
        nonPresentFrame = obs.frame;
      }
      validObsIds.push(oid);
      const canonicalKnown = dedupeIds(
        (Array.isArray(obs.knownBy) ? obs.knownBy : []).map(pid => resolveCanonicalPeerId(ledger, pid)),
      );
      citedKnownSets.push(canonicalKnown);
    }
    if (blockedByForbiddenObs) continue;

    for (const tid of candThreadIds) {
      const th: any = threadMap.get(tid);
      if (!th) continue;
      if (!isRecordAuthorizedForCurrentScene(ledger, th)) {
        blockedByForbiddenObs = true;
        break;
      }
      validThreadIds.push(tid);
      const rawKnown = Array.isArray(th.knownBy) && th.knownBy.length > 0
        ? th.knownBy
        : (Array.isArray(th.involvedPeers) ? th.involvedPeers : []);
      const canonicalKnown = dedupeIds(
        rawKnown.map(pid => resolveCanonicalPeerId(ledger, pid)),
      );
      citedKnownSets.push(canonicalKnown);
    }
    if (blockedByForbiddenObs) continue;

    // Must cite at least one valid ledger observation or thread
    if (citedKnownSets.length === 0) continue;

    // Intersection across all cited sources prevents piggybacking off-screen secrets onto public facts
    let authoritativeKnownBy = [...citedKnownSets[0]];
    for (let i = 1; i < citedKnownSets.length; i++) {
      const nextSet = new Set(citedKnownSets[i]);
      authoritativeKnownBy = authoritativeKnownBy.filter(pid => nextSet.has(pid));
    }

    // Drop off-screen secrets with zero overlap against activeTurnPeers
    const hasActiveOverlap = authoritativeKnownBy.some(pid => activeSet.has(pid));
    if (!hasActiveOverlap) continue;

    const authKnownSet = new Set(authoritativeKnownBy);
    const uninformedPresent = activeTurnPeers.filter(
      pid => pid && pid !== 'user' && !authKnownSet.has(pid),
    );

    const FRAME_TAG_ZH = { dream: '梦境', hypothetical: '假设', flashback: '闪回', ooc: '场外' };
    const taggedSummary = nonPresentFrame && FRAME_TAG_ZH[nonPresentFrame] && !summary.includes(FRAME_TAG_ZH[nonPresentFrame])
      ? `[${FRAME_TAG_ZH[nonPresentFrame]}] ${summary}`
      : summary;

    const outItem: Record<string, any> = {
      summary: taggedSummary,
      ...(typeof raw.quote === 'string' && raw.quote.trim() ? { quote: raw.quote.trim() } : {}),
      ...(Number.isFinite(Number(raw.quoteFloor)) ? { quoteFloor: Math.trunc(Number(raw.quoteFloor)) } : {}),
      ...(validObsIds.length > 0 ? { sourceObsIds: validObsIds } : {}),
      ...(validThreadIds.length > 0 ? { sourceThreadIds: validThreadIds } : {}),
      knownBy: authoritativeKnownBy,
    };

    if (uninformedPresent.length > 0) {
      const knownNames = authoritativeKnownBy.map(pid => getPeerDisplayName(ledger, pid)).join(', ');
      const uninformedNames = uninformedPresent.map(pid => getPeerDisplayName(ledger, pid)).join(', ');
      outItem.epistemicWarning = `⚠️ 仅[${knownNames}]知晓，[${uninformedNames}]处于该信息之外，请依其已知视角互动`;
    }

    verified.push(outItem);
  }

  return verified;
}

function isFatalSubagentError(err) {
  return (
    err?.name === 'AssertionError' ||
    err?.code === 'ERR_ASSERTION' ||
    err?.message === 'ABORTED_BY_USER' ||
    err?.message === 'RACE_GUARD_ABORTED'
  );
}

/**
 * Runs the Mode 2 isolated read-only memory subagent with bounded tool-calling turns,
 * automatic single-shot JSON fallback, AbortSignal cancellation, per-run timeout,
 * and local authoritative `knownBy` / dramatic-irony verification.
 *
 * @param {object} params
 * @returns {Promise<{ items: object[], trace: object[], degradedToSingleShot: boolean, aborted: boolean }>}
 */
export async function runMemorySubagent({
  ledger,
  chat = [],
  latestUserText = '',
  apiConfig = {},
  nativeRegex,
  cleanerOptions,
  mvuMirror,
  embeddingRecall,
  decisionRouter,
  reranker,
  maxTurns = DEFAULT_MAX_TURNS,
  unarchivedMaxChars = MAX_UNARCHIVED_CONTEXT_CHARS,
  timeoutMs,
  customSystemPrompt = '',
  signal,
}: Record<string, any> = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const trace = [];

  if (signal?.aborted) {
    return { items: [], trace, degradedToSingleShot: false, aborted: true, timedOut: false, status: 'aborted' };
  }

  const effectiveMaxTurns =
    Number.isFinite(Number(maxTurns)) && Number(maxTurns) >= 1
      ? Math.trunc(Number(maxTurns))
      : DEFAULT_MAX_TURNS;
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : (Number.isFinite(Number(apiConfig?.timeoutMs)) && Number(apiConfig.timeoutMs) > 0
        ? Number(apiConfig.timeoutMs)
        : DEFAULT_TIMEOUT_MS);

  const runCtrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    runCtrl.abort();
  }, effectiveTimeoutMs);
  const onExternalAbort = () => runCtrl.abort();
  signal?.addEventListener?.('abort', onExternalAbort, { once: true });

  const effectiveApiConfig = {
    ...apiConfig,
    timeoutMs: effectiveTimeoutMs,
  };

  const activeTurnPeers = resolveActiveTurnPeers(safeLedger, latestUserText);
  const contextualQuery = buildContextualizedQuery({
    latestUserText,
    chat,
    ledger: safeLedger,
    presentPeers: activeTurnPeers,
    includeHydeCues: true,
  });
  const hydeCueHints = contextualQuery.hydeCues || [];
  const effectiveUnarchivedMaxChars =
    Number.isFinite(Number(unarchivedMaxChars)) && Number(unarchivedMaxChars) >= 1000
      ? Math.trunc(Number(unarchivedMaxChars))
      : MAX_UNARCHIVED_CONTEXT_CHARS;
  const unarchivedRecentFloors = buildUnarchivedFloorsContext({
    ledger: safeLedger,
    chat,
    nativeRegex,
    cleanerOptions,
    maxChars: effectiveUnarchivedMaxChars,
  });
  const ledgerIndex = buildCompactLedgerIndex(safeLedger, mvuMirror);
  const systemPrompt = String(customSystemPrompt || '').trim() || buildSubagentSystemPrompt();
  const readTools = createReadTools({
    ledger: safeLedger,
    chat,
    nativeRegex,
    cleanerOptions,
    mvuMirror,
    embeddingRecall,
    decisionRouter,
    reranker,
    onToolCall: entry => trace.push(entry),
  });

  const makeAbortOrTimeoutReturn = (degradedToSingleShot = false, forceTimedOut = false) => {
    const isAborted = Boolean(signal?.aborted);
    const isTimedOut = (Boolean(timedOut) || Boolean(forceTimedOut)) && !isAborted;
    return {
      items: [],
      trace,
      degradedToSingleShot,
      aborted: isAborted,
      timedOut: isTimedOut,
      status: isAborted ? 'aborted' : (isTimedOut ? 'timeout' : 'aborted'),
    };
  };

  try {
    let rawItems = null;
    let finalStatus = 'ok';
    let shouldFallbackToSingleShot = apiConfig?.supportsTools === false || effectiveMaxTurns <= 1;
    const toolHistory = [];

    if (!shouldFallbackToSingleShot) {
      for (let turn = 0; turn < effectiveMaxTurns; turn++) {
        if (signal?.aborted || timedOut) {
          return makeAbortOrTimeoutReturn(false);
        }

        const userPrompt = buildToolTurnUserPrompt({
          ledger: safeLedger,
          latestUserText,
          activeTurnPeers,
          unarchivedRecentFloors,
          ledgerIndex,
          hydeCueHints,
          toolHistory,
          turn,
          maxTurns: effectiveMaxTurns,
        });

        let choice;
        const isFinalTurn = turn >= effectiveMaxTurns - 1;
        try {
          choice = await callSecondaryLLM({
            role: 'retriever',
            systemPrompt,
            userPrompt,
            apiConfig: effectiveApiConfig,
            signal: runCtrl.signal,
            ...(isFinalTurn ? {} : { tools: readTools.definitions }),
            returnRawChoice: true,
          });
        } catch (err) {
          if (signal?.aborted || err?.message === 'ABORTED_BY_USER') {
            return makeAbortOrTimeoutReturn(false);
          }
          if (timedOut || err?.message === 'LLM_TIMEOUT') {
            return makeAbortOrTimeoutReturn(false, true);
          }
          if (turn === 0 && TOOLS_UNSUPPORTED_RE.test(String(err?.message || ''))) {
            shouldFallbackToSingleShot = true;
            break;
          }
          throw err;
        }

        if (signal?.aborted || timedOut) {
          return makeAbortOrTimeoutReturn(false);
        }

        const toolCalls = Array.isArray(choice?.toolCalls) ? choice.toolCalls : [];
        if (toolCalls.length > 0) {
          const resultsForTurn = [];
          for (const tc of toolCalls) {
            if (signal?.aborted || timedOut) {
              return makeAbortOrTimeoutReturn(false, timedOut);
            }
            const output = await readTools.executeTool(tc.name, tc.arguments, { signal: runCtrl.signal });
            resultsForTurn.push({
              id: tc.id,
              name: tc.name,
              output,
            });
          }
          toolHistory.push({
            turn: turn + 1,
            assistantToolCalls: toolCalls.map(tc => ({
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
            })),
            toolResults: resultsForTurn,
          });
          continue;
        }

        if (typeof choice?.content === 'string' && choice.content.trim()) {
          assertNotTruncated(choice, 'retriever');
          try {
            const parsed = parseRobustJson(choice.content);
            rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
            break;
          } catch (parseErr) {
            if (String(parseErr?.message || '').startsWith('LLM_OUTPUT_TRUNCATED')) {
              throw parseErr;
            }
            if (turn >= effectiveMaxTurns - 1) {
              rawItems = [];
              finalStatus = 'parse_error';
              break;
            }
            toolHistory.push({
              turn: turn + 1,
              parseError: '上轮输出不是合法JSON，请严格按 outputSchema 输出纯JSON对象（不要包含额外说明文字）。',
            });
          }
        } else {
          rawItems = [];
          break;
        }
      }
    }

    if (shouldFallbackToSingleShot) {
      if (signal?.aborted || timedOut) {
        return makeAbortOrTimeoutReturn(false);
      }

      const fallbackPrompt = buildSingleShotCatalogUserPrompt({
        ledger: safeLedger,
        latestUserText,
        activeTurnPeers,
        unarchivedRecentFloors,
        hydeCueHints,
      });

      try {
        const parsed = await callSecondaryLLM({
          role: 'retriever',
          systemPrompt,
          userPrompt: fallbackPrompt,
          apiConfig: effectiveApiConfig,
          signal: runCtrl.signal,
        });
        rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
      } catch (err) {
        if (signal?.aborted || err?.message === 'ABORTED_BY_USER') {
          return makeAbortOrTimeoutReturn(false);
        }
        if (timedOut || err?.message === 'LLM_TIMEOUT') {
          return makeAbortOrTimeoutReturn(true, true);
        }
        throw err;
      }

      const verifiedItems = verifySubagentItems(rawItems, safeLedger, activeTurnPeers);
      return {
        items: verifiedItems,
        trace,
        degradedToSingleShot: true,
        aborted: false,
        timedOut: false,
        status: 'ok',
      };
    }

    if (rawItems === null && finalStatus === 'ok') {
      finalStatus = 'max_turns_exhausted';
    }
    const verifiedItems = verifySubagentItems(rawItems || [], safeLedger, activeTurnPeers);
    return {
      items: verifiedItems,
      trace,
      degradedToSingleShot: false,
      aborted: false,
      timedOut: false,
      status: finalStatus,
    };
  } catch (err) {
    if (isFatalSubagentError(err) && err?.message !== 'ABORTED_BY_USER') {
      throw err;
    }
    if (signal?.aborted || err?.message === 'ABORTED_BY_USER') {
      return makeAbortOrTimeoutReturn(false);
    }
    if (timedOut || err?.message === 'LLM_TIMEOUT') {
      return makeAbortOrTimeoutReturn(false);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onExternalAbort);
  }
}
