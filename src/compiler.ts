/**
 * ArcLedger v2 Checkpointed Frozen Wide-Prefix & Volatile @D1 Delta Compiler
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Prompt Architecture:
 *   1. Frozen Static Prefix (<arc_ledger_static>): byte-identical between Reflector cycles
 *      to keep KV Prompt Cache warm, never includes volatile worldState.sceneState, applies
 *      sliding-window dedup (cutoff = max(-1, lastArchivedFloor - recentWindow)), and enforces
 *      strict priority trimming within budgetTokens.
 *   2. Volatile @D1 Dynamic Injection (<arc_ledger_dynamic>):
 *      - Header: current sceneState + post-checkpoint observation delta + MVU recent deltas
 *        (never counts against the anti-recitation briefing cap).
 *      - Restrained Recall / Tension Briefing: Mode 1 (pure_wide_prefix, <= 4 items, gated
 *        habits) or Mode 2/3 (hybrid_subagent / native_main_tools, <= 5 items), with inline
 *        epistemic warnings that never consume extra cap slots.
 */

import {
  estimateTokens,
  extractSearchGrams,
  scoreQueryOverlap,
  hybridLocalRetrieveObservations,
  buildContextualizedQuery,
} from './local-search.js';
import { cleanFloorText } from './regex-cleaner.js';
import { recordObservationRecalls } from './ledger-store.js';
import { runConsistencyLinter } from './consistency-linter.js';
import { detectRecentRepetition } from './anti-slop.js';
import { resolveChatMessageRawText, stripInnerOnlyBlocksFromText } from './block-classifier.js';
import {
  isRecordAuthorizedForCurrentScene,
  resolvePresentNpcIds,
  isFloorAuthorizedForCurrentScene,
  collectFloorObservationsForVisibility,
} from './epistemic-policy.js';

export const BUDGET_PRESETS = Object.freeze({
  light: 6000,
  standard: 18000,
  deep_sandbox: 45000,
});

const DEFAULT_RECENT_WINDOW = 12;
const MODE1_BRIEFING_CAP = 4;
const MODE2_BRIEFING_CAP = 5;
const ANTI_RECITATION_INSTRUCTION =
  '以下为幕后事实与情绪参考，仅挑与眼前对话直接呼应的一两处细节自然化入语气与动作';
const RAW_FLOOR_TRUNCATION_SUFFIX = '…(已达单次原文上限截断)';
const RAW_FLOOR_NON_STORY_STRIP_PATTERNS = [
  /<think(?:\s[^>]*)?>[\s\S]*?<\/think>/gi,
  /<thinking(?:\s[^>]*)?>[\s\S]*?<\/thinking>/gi,
  /<thought(?:\s[^>]*)?>[\s\S]*?<\/thought>/gi,
  /<UpdateVariable(?:\s[^>]*)?>[\s\S]*?<\/UpdateVariable>/gi,
  /<JSONPatch(?:\s[^>]*)?>[\s\S]*?<\/JSONPatch>/gi,
  /<VariableUpdate(?:\s[^>]*)?>[\s\S]*?<\/VariableUpdate>/gi,
  /<style(?:\s[^>]*)?>[\s\S]*?<\/style>/gi,
  /<script(?:\s[^>]*)?>[\s\S]*?<\/script>/gi,
];

function resolveBudgetTokens(options: Record<string, any> = {}) {
  if (Number.isFinite(options?.budgetTokens) && Number(options.budgetTokens) > 0) {
    return Math.floor(Number(options.budgetTokens));
  }
  const preset = options?.budgetPreset;
  if (preset && Object.prototype.hasOwnProperty.call(BUDGET_PRESETS, preset)) {
    return BUDGET_PRESETS[preset];
  }
  return BUDGET_PRESETS.standard;
}

function resolvePeerLabel(ledger, peerId) {
  if (!peerId) return '';
  if (peerId === 'user') return 'user';
  const peer = ledger?.peers?.[peerId];
  return peer?.name ? `${peer.name}(${peerId})` : String(peerId);
}

function formatPeerList(ledger, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return '';
  return ids.map(id => resolvePeerLabel(ledger, id)).filter(Boolean).join(', ');
}

function buildMvuTrackedSets(ledger, options: Record<string, any> = {}) {
  if (options?.mvuDedup === false) {
    return { exactSet: new Set<any>(), leafSet: new Set<any>() };
  }
  const rawKeys = [
    ...(Array.isArray(ledger?.mvuMirror?.trackedKeys) ? ledger.mvuMirror.trackedKeys : []),
    ...(Array.isArray(options?.mvuTrackedKeys) ? options.mvuTrackedKeys : []),
    ...(Array.isArray(options?.mvuMirror?.trackedKeys) ? options.mvuMirror.trackedKeys : []),
  ];
  const exactSet = new Set<any>();
  const leafSet = new Set<any>();
  for (const raw of rawKeys) {
    if (typeof raw !== 'string') continue;
    const norm = raw.trim().toLowerCase();
    if (!norm) continue;
    exactSet.add(norm);
    const dotIdx = norm.lastIndexOf('.');
    if (dotIdx >= 0 && dotIdx < norm.length - 1) {
      leafSet.add(norm.slice(dotIdx + 1));
    }
  }
  return { exactSet, leafSet };
}

function isColumnMvuTracked(col, primaryKey, mvuSets) {
  const keyLower = String(col?.key || '').trim().toLowerCase();
  const labelLower = String(col?.label || '').trim().toLowerCase();
  const isPk = keyLower && keyLower === String(primaryKey || '').trim().toLowerCase();
  if (keyLower && mvuSets.exactSet.has(keyLower)) return true;
  if (labelLower && mvuSets.exactSet.has(labelLower)) return true;
  if (!isPk && ((keyLower && mvuSets.leafSet.has(keyLower)) || (labelLower && mvuSets.leafSet.has(labelLower)))) {
    return true;
  }
  return false;
}

function formatClaimText(claim) {
  if (!claim) return '';
  if (typeof claim === 'string') return claim.trim();
  const body = claim.claim ?? claim.text ?? claim.statement ?? claim.content ?? '';
  if (!body) return '';
  return claim.speaker ? `${claim.speaker}:${body}` : String(body);
}

function formatBeliefOverridesSegment(ledger, beliefOverrides) {
  if (!beliefOverrides || typeof beliefOverrides !== 'object') return '';
  const parts = [];
  for (const [pid, entry] of (Object.entries(beliefOverrides) as [string, any][])) {
    if (!entry || typeof entry !== 'object' || !entry.content) continue;
    const peerName = ledger?.peers?.[pid]?.name || pid;
    const sourceType = entry.sourceType || 'distorted';
    parts.push(`${peerName}(${sourceType}):「${entry.content}」`);
  }
  return parts.length > 0 ? ` [误信/传闻: ${parts.join('；')}]` : '';
}

function formatConflictRumorsSegment(ledger, conflictRumors) {
  if (!conflictRumors || typeof conflictRumors !== 'object') return '';
  const parts = [];
  for (const [pid, list] of (Object.entries(conflictRumors) as [string, any][])) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const peerName = ledger?.peers?.[pid]?.name || pid;
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.content) continue;
      parts.push(`${peerName}:「${item.content}」`);
    }
  }
  return parts.length > 0 ? ` [冲突传闻: ${parts.join('；')}]` : '';
}

function formatObservationLine(ledger, obs, { maxQuotes = Infinity, maxQuoteChars = Infinity, includePrivateMeta = true }: Record<string, any> = {}) {
  const floorTag = obs.sourceFloor != null ? `#${obs.sourceFloor}楼` : '全局';
  const frameTag = obs.frame && obs.frame !== 'present' ? `|框架:${obs.frame}` : '';
  const timeTag = obs.storyTime ? `|${obs.storyTime}` : '';
  const pinTag = obs.pinned ? '|置顶' : '';
  const knownText = formatPeerList(ledger, obs.knownBy);
  const knownSegment = knownText ? ` [知情:${knownText}]` : '';

  const claimParts = Array.isArray(obs.claims)
    ? obs.claims.map(formatClaimText).filter(Boolean)
    : [];
  const claimSegment = claimParts.length > 0 ? ` [声称:${claimParts.join('；')}]` : '';
  const beliefSegment = includePrivateMeta ? formatBeliefOverridesSegment(ledger, obs.beliefOverrides) : '';
  const rumorSegment = includePrivateMeta ? formatConflictRumorsSegment(ledger, obs.conflictRumors) : '';

  const quoteLines = [];
  if (Array.isArray(obs.verifiedQuotes) && maxQuotes > 0 && maxQuoteChars > 0) {
    let usedChars = 0;
    for (const q of obs.verifiedQuotes) {
      if (!q || !q.text || q.verified === false) continue;
      if (quoteLines.length >= maxQuotes) break;
      let text = String(q.text).trim();
      if (!text) continue;
      const rem = maxQuoteChars - usedChars;
      if (rem <= 0) break;
      if (text.length > rem) {
        text = `${text.slice(0, Math.max(12, rem - 1))}…`;
      }
      usedChars += text.length;
      quoteLines.push(`  「${q.speaker ? `${resolvePeerLabel(ledger, q.speaker)}：` : ''}${text}」`);
    }
  }

  const header = `- [${obs.id}|${floorTag}|${obs.category || 'event'}${timeTag}${frameTag}${pinTag}] ${obs.fact || ''}${knownSegment}${claimSegment}${beliefSegment}${rumorSegment}`;
  return quoteLines.length > 0 ? `${header}\n${quoteLines.join('\n')}` : header;
}

function resolveUserRelationLabel(ledger, peerId) {
  if (!ledger || !peerId || peerId === 'user') return '';
  const rels = Array.isArray(ledger.relations) ? ledger.relations : [];
  const outgoing = rels.find(r => r && r.fromId === peerId && r.toId === 'user' && r.label && String(r.label).trim());
  if (outgoing) return String(outgoing.label).trim();
  const incoming = rels.find(r => r && r.fromId === 'user' && r.toId === peerId && r.label && String(r.label).trim());
  if (incoming) return String(incoming.label).trim();
  return '';
}

const BLIND_SPOT_NOTE_RE = /不知|未知|误以为|误信|错认|瞒|隐瞒|未察觉|没察觉|尚不知|并不知|蒙在鼓里|盲区|被骗|未得知|还没听说|仍以为|只知.*不知/;

function extractBlindSpotNotes(peer, { maxNotes = 2, maxChars = 60 }: Record<string, any> = {}) {
  if (!Array.isArray(peer?.epistemicNotes) || maxNotes <= 0) return [];
  const out = [];
  for (let i = peer.epistemicNotes.length - 1; i >= 0; i--) {
    const n = peer.epistemicNotes[i];
    const t = String(typeof n === 'string' ? n : (n?.text || '')).trim();
    if (!t || !BLIND_SPOT_NOTE_RE.test(t)) continue;
    out.push(t.length > maxChars ? `${t.slice(0, maxChars - 1)}…` : t);
    if (out.length >= maxNotes) break;
  }
  return out;
}

function resolveLocationDisplayName(ledger, locId) {
  const raw = String(locId || '').trim();
  if (!raw) return '';
  const locs = Array.isArray(ledger?.worldState?.locations) ? ledger.worldState.locations : [];
  const hit = locs.find(l => l && (l.id === raw || l.name === raw));
  return hit?.name ? String(hit.name).trim() : raw;
}

function formatCompactPeerIndexLine(peer, ledger = null) {
  const aliases = Array.isArray(peer.aliases) ? peer.aliases.filter(Boolean).slice(0, 3) : [];
  const aliasText = aliases.length > 0 ? ` (别名:${aliases.join('/')})` : '';
  const relLabel = resolveUserRelationLabel(ledger, peer.id);
  const roleTag = peer.role && String(peer.role).trim() ? `|身份:${String(peer.role).trim()}` : '';
  const relTag = relLabel ? `|与主角:${relLabel}` : '';
  const rawSummary = String(peer.summary || '').trim();
  const summaryText = rawSummary ? ` | 简述:${rawSummary.length > 60 ? `${rawSummary.slice(0, 59)}…` : rawSummary}` : '';
  return `- [角色:${peer.name}(${peer.id})|${peer.tier}${roleTag}${relTag}${aliasText}]${summaryText}`;
}

function formatCompactRelationIndexLine(ledger, rel) {
  const fromLabel = resolvePeerLabel(ledger, rel.fromId);
  const toLabel = resolvePeerLabel(ledger, rel.toId);
  const parts = [];
  if (rel.label) parts.push(`关系:${rel.label}`);
  if (rel.surfaceAttitude) parts.push(`表层:${rel.surfaceAttitude}`);
  const openKnots = Array.isArray(rel.openKnots)
    ? rel.openKnots.filter(k => k && (k.status || 'open') === 'open' && k.desc)
    : [];
  if (openKnots.length > 0) {
    const rank = k => (k.intensity === 'high' ? 3 : (k.intensity === 'medium' ? 2 : 1));
    const sorted = [...openKnots].sort((a, b) => (rank(b) - rank(a)) || ((b.sinceFloor ?? 0) - (a.sinceFloor ?? 0)));
    const top = sorted.slice(0, 2);
    const more = sorted.length > 2 ? `（+${sorted.length - 2}）` : '';
    parts.push(`心结:${top.map(k => k.desc).join('；')}${more}`);
  }
  return `- [关系:${fromLabel} -> ${toLabel}] ${parts.join(' | ')}`;
}

function hasHighIntensityOpenKnot(ledger, peerId) {
  if (!ledger || !peerId || !Array.isArray(ledger.relations)) return false;
  return ledger.relations.some(rel =>
    rel &&
    (rel.fromId === peerId || rel.toId === peerId) &&
    Array.isArray(rel.openKnots) &&
    rel.openKnots.some(k => k && (k.status || 'open') === 'open' && k.intensity === 'high'),
  );
}

function formatSpotlightMindsetSegment(peer, ledger = null, currentFloor = null) {
  const raw = String(peer?.currentMindset || '').trim();
  if (!raw) return '';
  const isLocked = peer?.userLocked === true || (Array.isArray(peer?.lockedFields) && peer.lockedFields.includes('currentMindset'));
  if (isLocked || !Number.isFinite(currentFloor)) {
    return ` | 心境:${raw}`;
  }
  const mFloor = Number.isFinite(peer?.mindsetFloor)
    ? peer.mindsetFloor
    : (Number.isFinite(peer?.lastReflectedFloor)
      ? peer.lastReflectedFloor
      : (Number.isFinite(peer?.lastSeenFloor) ? peer.lastSeenFloor : null));
  if (!Number.isFinite(mFloor)) {
    return ` | 心境:${raw}`;
  }
  const age = Math.max(0, currentFloor - mFloor);
  if (age <= 24 || hasHighIntensityOpenKnot(ledger, peer.id)) {
    return ` | 心境:${raw}`;
  }
  if (age <= 48) {
    return ` | 此前曾有心境(#${mFloor}楼·可能已缓和):${raw}`;
  }
  // Short-term mood older than 48 floors with no supporting high-intensity knot decays cleanly;
  // stable long-term surfaceAttitude / innerAttitude / emotionalArc carry the relationship.
  return '';
}

function formatActivePeerLine(peer, ledger = null, currentFloor = null) {
  const aliasText = Array.isArray(peer.aliases) && peer.aliases.length > 0
    ? ` (别名:${peer.aliases.slice(0, 6).join('/')})`
    : '';
  const relLabel = resolveUserRelationLabel(ledger, peer.id);
  const roleTag = peer.role && String(peer.role).trim() ? `|身份:${String(peer.role).trim()}` : '';
  const relTag = relLabel ? `|与主角:${relLabel}` : '';
  const locName = resolveLocationDisplayName(ledger, peer.currentLocationId);
  const locText = locName ? ` | 位置:${locName}` : '';
  const appearanceText = peer.appearance && String(peer.appearance).trim()
    ? ` | 外貌体态:${String(peer.appearance).trim().slice(0, 240)}`
    : '';
  const summaryText = peer.summary ? ` | 简述:${peer.summary}` : '';
  const goalsText = Array.isArray(peer.goals) && peer.goals.length > 0 ? ` | 核心诉求:${peer.goals.slice(0, 2).join('；')}` : '';
  const redLinesText = Array.isArray(peer.redLines) && peer.redLines.length > 0 ? ` | 底线忌讳:${peer.redLines.slice(0, 2).join('；')}` : '';
  const mindsetText = formatSpotlightMindsetSegment(peer, ledger, currentFloor);
  return `- [角色:${peer.name}(${peer.id})|${peer.tier}${roleTag}${relTag}${aliasText}]${locText}${appearanceText}${summaryText}${goalsText}${redLinesText}${mindsetText}`;
}

function formatRelationLine(ledger, rel, { includeSharedHabits = true, surfaceOnly = false }: Record<string, any> = {}) {
  const fromLabel = resolvePeerLabel(ledger, rel.fromId);
  const toLabel = resolvePeerLabel(ledger, rel.toId);
  const parts = [];
  if (rel.label) parts.push(`关系:${rel.label}`);
  if (rel.surfaceAttitude) parts.push(`表层:${rel.surfaceAttitude}`);
  if (surfaceOnly) {
    return `- [关系:${fromLabel} -> ${toLabel}] ${parts.join(' | ')}`;
  }
  if (rel.innerAttitude) parts.push(`内在:${rel.innerAttitude}`);
  if (rel.emotionalArc) parts.push(`走向:${rel.emotionalArc}`);
  if (Array.isArray(rel.attitudeHistory) && rel.attitudeHistory.length > 0) {
    const trail = rel.attitudeHistory
      .slice(-4)
      .map(h => {
        const seg = [h.surfaceAttitude ? `表:${h.surfaceAttitude}` : '', h.innerAttitude ? `里:${h.innerAttitude}` : ''].filter(Boolean).join('/');
        return `#${h.floor ?? 0}楼[${seg}]`;
      })
      .filter(Boolean);
    if (trail.length > 0) parts.push(`过往态度轨迹:${trail.join(' → ')}`);
  }

  const openKnots = Array.isArray(rel.openKnots)
    ? rel.openKnots.filter(k => k && (k.status || 'open') === 'open' && k.desc)
    : [];
  if (openKnots.length > 0) {
    const rank = k => (k.intensity === 'high' ? 3 : (k.intensity === 'medium' ? 2 : 1));
    const sortedKnots = [...openKnots].sort((a, b) => (rank(b) - rank(a)) || ((b.sinceFloor ?? 0) - (a.sinceFloor ?? 0)));
    const topKnots = sortedKnots.slice(0, 4);
    const moreTag = sortedKnots.length > 4 ? `（另有${sortedKnots.length - 4}条次要心结）` : '';
    parts.push(`未解心结:${topKnots.map(k => `${k.desc}(${k.intensity || 'medium'})`).join('；')}${moreTag}`);
  }
  if (Array.isArray(rel.secretsWithheld) && rel.secretsWithheld.length > 0) {
    parts.push(`隐瞒:${rel.secretsWithheld.slice(-5).join('；')}`);
  }
  if (Array.isArray(rel.debtsAndPromises) && rel.debtsAndPromises.length > 0) {
    parts.push(`债约:${rel.debtsAndPromises.slice(-5).join('；')}`);
  }
  if (includeSharedHabits && Array.isArray(rel.sharedHabits) && rel.sharedHabits.length > 0) {
    const habitTexts = rel.sharedHabits.map(h => `${h.cue}->${h.behavior}`);
    parts.push(`默契习惯:${habitTexts.join('；')}`);
  }
  return `- [关系:${fromLabel} -> ${toLabel}] ${parts.join(' | ')}`;
}

function formatThreadLine(ledger, th) {
  const peersText = formatPeerList(ledger, th.involvedPeers);
  const knownText = formatPeerList(ledger, th.knownBy);
  const cuesText = Array.isArray(th.triggerCues) && th.triggerCues.length > 0
    ? ` | 触发词:${th.triggerCues.join('/')}`
    : '';
  return `- [${th.status}|${th.type || 'plot'}|${th.id}] ${th.title || ''}：${th.detail || ''}${peersText ? ` (涉及:${peersText})` : ''}${knownText ? ` [知情:${knownText}]` : ''}${cuesText}`;
}

const INACTIVE_WORLD_STATUS_RE = /destroyed|lost|broken|disbanded|collapsed|ruined|consumed|已毁|遗失|损毁|烧毁|解散|覆灭|已消耗/i;

function isInactiveWorldEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return INACTIVE_WORLD_STATUS_RE.test(String(entry.status || '').trim());
}

function formatWorldEntryLine(kind, entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (kind === 'locations') {
    const extras = [entry.status, entry.description, Array.isArray(entry.clues) ? entry.clues.join('；') : '']
      .filter(Boolean).join(' | ');
    return `- [地点:${entry.name || entry.id}]${extras ? ` ${extras}` : ''}`;
  }
  if (kind === 'factions') {
    const statusTag = entry.status && String(entry.status).trim().toLowerCase() !== 'active'
      ? `状态:${entry.status}`
      : '';
    const extras = [statusTag, entry.stance, entry.currentActivity, entry.relationsSummary, entry.description]
      .filter(Boolean).join(' | ');
    return `- [势力:${entry.name || entry.id}]${extras ? ` ${extras}` : ''}`;
  }
  if (kind === 'items') {
    const statusTag = entry.status && String(entry.status).trim().toLowerCase() !== 'active'
      ? `状态:${entry.status}`
      : '';
    const extras = [
      statusTag,
      entry.owner ? `持有:${entry.owner}` : '',
      entry.origin,
      entry.description,
    ].filter(Boolean).join(' | ');
    return `- [物品:${entry.name || entry.id}]${extras ? ` ${extras}` : ''}`;
  }
  return '';
}

function collectPeerCustomTableLines(ledger, peerId, mvuSets) {
  const customTables = ledger?.customTables;
  if (!customTables || typeof customTables !== 'object' || !peerId) return [];
  const peer = ledger?.peers?.[peerId];
  const matchSet = new Set([String(peerId).trim().toLowerCase()]);
  if (peer?.name) matchSet.add(String(peer.name).trim().toLowerCase());
  for (const alias of Array.isArray(peer?.aliases) ? peer.aliases : []) {
    if (typeof alias === 'string' && alias.trim()) matchSet.add(alias.trim().toLowerCase());
  }

  const lines = [];
  for (const table of (Object.values(customTables) as any[])) {
    const schema = table?.schema;
    if (!schema || !Array.isArray(table.rows) || table.rows.length === 0) continue;
    const pkKey = String(schema.primaryKey || '').trim();
    const isPeerKeyed = /^(?:peer_?id|character|char_?id|role|name)$/i.test(pkKey)
      || (Array.isArray(schema.columns) && schema.columns.some(c => /^peer_?id$/i.test(String(c?.key || ''))));
    if (!isPeerKeyed) continue;

    const visibleCols = (Array.isArray(schema.columns) ? schema.columns : [])
      .filter(col => !isColumnMvuTracked(col, pkKey, mvuSets) && !/^peer_?id$/i.test(String(col?.key || '')) && String(col?.key || '') !== 'name');
    if (visibleCols.length === 0) continue;

    for (const row of table.rows) {
      if (!row || typeof row !== 'object') continue;
      const pkVal = String(row[pkKey] ?? '').trim().toLowerCase();
      const peerColVal = String(row.peer_id ?? row.peerId ?? '').trim().toLowerCase();
      const nameVal = String(row.name ?? '').trim().toLowerCase();
      const matched = (pkVal && matchSet.has(pkVal))
        || (peerColVal && matchSet.has(peerColVal))
        || (nameVal && matchSet.has(nameVal));
      if (!matched) continue;

      const pairs = [];
      for (const col of visibleCols) {
        const val = row[col.key];
        if (val === undefined || val === null || val === '') continue;
        const formatted = Array.isArray(val) ? val.join('、') : String(val);
        const clipped = formatted.length > 140 ? `${formatted.slice(0, 138)}…` : formatted;
        pairs.push(`${col.label || col.key}:${clipped}`);
      }
      if (pairs.length > 0) {
        lines.push(`  [表·${schema.name || schema.tableId}] ${pairs.join(' | ')}`);
      }
      break; // At most 1 primary row per table per peer in spotlight
    }
  }
  return lines;
}

function formatCustomTableRows(table, mvuSets) {
  const schema = table?.schema;
  if (!schema || schema.injectInPrefix === false) return [];
  const rows = Array.isArray(table.rows) ? table.rows : [];
  if (rows.length === 0) return [];

  const maxRows = Number.isFinite(schema.maxRowsInPrefix) ? Math.max(0, schema.maxRowsInPrefix) : 60;
  const visibleCols = (Array.isArray(schema.columns) ? schema.columns : [])
    .filter(col => !isColumnMvuTracked(col, schema.primaryKey, mvuSets));

  if (visibleCols.length === 0) return [];

  const lines = [];
  for (const row of rows.slice(0, maxRows)) {
    if (!row || typeof row !== 'object') continue;
    const pairs = [];
    for (const col of visibleCols) {
      const val = row[col.key];
      if (val === undefined || val === null || val === '') continue;
      const formatted = Array.isArray(val) ? val.join('、') : String(val);
      pairs.push(`${col.label || col.key}:${formatted}`);
    }
    if (pairs.length > 0) {
      lines.push(`- [${schema.name || schema.tableId}] ${pairs.join(' | ')}`);
    }
  }
  return lines;
}

const STATIC_SECTION_HEADERS = Object.freeze({
  overrides: '【⚠️ 已发生不可逆世界变更（优先级严格高于开局角色卡与原世界书设定）】',
  epochs: '【宏观篇章骨架】',
  observations: '【高保真核心记忆（滑窗外与置顶）】',
  peers: '【在场与核心人物档案及关系图谱（截至当前最新演化；若外貌/身份/关系与开局世界书冲突，以本区及 @D1 为准，原世界书仅作基础性格与口癖参考）】',
  threads: '【未完线程与悬念】',
  clocks: '【⏳ 世界暗线进度钟（可结合剧情时机通过传闻/信使自然引出）】',
  world: '【静态世界设定与自定义状态表】',
});

const STATIC_SECTION_ORDER = ['overrides', 'epochs', 'observations', 'peers', 'threads', 'clocks', 'world'];

function renderStaticPrefixText(acceptedBlocks) {
  if (acceptedBlocks.length === 0) return '';
  const bySection = new Map(STATIC_SECTION_ORDER.map(s => [s, []]));
  for (const blk of acceptedBlocks) {
    if (bySection.has(blk.section)) {
      bySection.get(blk.section).push(blk);
    }
  }

  const sectionTexts = [];
  for (const sec of STATIC_SECTION_ORDER) {
    const items = bySection.get(sec);
    if (!items || items.length === 0) continue;
    items.sort((a, b) => a.orderIndex - b.orderIndex);
    sectionTexts.push(`${STATIC_SECTION_HEADERS[sec]}\n${items.map(i => i.text).join('\n')}`);
  }

  if (sectionTexts.length === 0) return '';
  return `<arc_ledger_static>\n${sectionTexts.join('\n\n')}\n</arc_ledger_static>`;
}

function clockVisibility(options: Record<string, any>) {
  if (options?.progressClocksEnabled !== true) return 'off';
  return options.progressClocksRevealActive === true ? 'director' : 'triggered';
}

/**
 * Compiles a frozen checkpointed static prefix snapshot (<arc_ledger_static>) strictly
 * within budgetTokens priority order, omitting volatile worldState.sceneState and
 * ordinary non-pinned observations inside the recentWindow sliding window.
 *
 * @param {object} ledger
 * @param {object} [options]
 * @returns {{ text: string, checkpointFloor: number, tokenEstimate: number, generatedAt: number, reusedTurns: number }}
 */
export function compileStaticPrefixSnapshot(ledger: Record<string, any> = {}, options: Record<string, any> = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const budgetTokens = resolveBudgetTokens(options);
  const recentWindow = Number.isFinite(options?.recentWindow)
    ? Math.max(0, Math.floor(Number(options.recentWindow)))
    : DEFAULT_RECENT_WINDOW;
  const checkpointFloor = Number.isFinite(safeLedger.lastArchivedFloor) ? safeLedger.lastArchivedFloor : -1;
  const cutoff = Math.max(-1, checkpointFloor - recentWindow);
  const mvuSets = buildMvuTrackedSets(safeLedger, options);

  const candidates = [];
  let orderSeq = 0;

  // Priority 0: Irreversible canonical world overrides (always outranks opening card & static worldbook)
  const overrides = Array.isArray(safeLedger.worldState?.canonicalOverrides)
    ? safeLedger.worldState.canonicalOverrides.filter(
      o =>
        o &&
        o.active !== false &&
        o.summary &&
        o.visibility !== 'inner_only' &&
        o.visibility !== 'private_to_subset' &&
        o.knowledgeScope !== 'inner_only' &&
        o.knowledgeScope !== 'subset_private' &&
        o.knowledgeScope !== 'scene_witnessed',
    )
    : [];
  for (const ovr of overrides) {
    const floorTag = ovr.sourceFloor != null ? `#${ovr.sourceFloor}楼` : '全局';
    const catTag = ovr.category || 'status';
    const text = `- [${catTag}|${floorTag}] ${ovr.subject ? `${ovr.subject}：` : ''}${ovr.summary}`;
    candidates.push({ priority: 0, subPriority: 0, orderIndex: orderSeq++, section: 'overrides', text });
  }

  // Priority 1: Sagas (folded macro-volumes) + active unfolded Epochs skeleton
  const sagas = Array.isArray(safeLedger.sagas) ? [...safeLedger.sagas] : [];
  sagas.sort((a, b) => (a?.startFloor ?? 0) - (b?.startFloor ?? 0));
  for (const sg of sagas) {
    if (!sg || typeof sg !== 'object') continue;
    const extras = [
      Array.isArray(sg.keyTurns) && sg.keyTurns.length > 0 ? `关键转折:${sg.keyTurns.join('、')}` : '',
      Array.isArray(sg.consequences) && sg.consequences.length > 0 ? `后续影响:${sg.consequences.join('、')}` : '',
    ].filter(Boolean).join(' | ');
    const text = `- [大卷:${sg.id || 'saga'}|#${sg.startFloor ?? 0}~${sg.endFloor ?? 0}楼] ${sg.title || '大卷'}：${sg.summary || ''}${extras ? ` (${extras})` : ''}`;
    candidates.push({ priority: 1, subPriority: 0, orderIndex: orderSeq++, section: 'epochs', text });
  }

  const epochs = (Array.isArray(safeLedger.epochs) ? [...safeLedger.epochs] : []).filter(ep => ep && !ep.foldedIntoSagaId);
  epochs.sort((a, b) => (a?.startFloor ?? 0) - (b?.startFloor ?? 0));
  for (const ep of epochs) {
    if (!ep || typeof ep !== 'object') continue;
    const extras = [
      Array.isArray(ep.keyTurns) && ep.keyTurns.length > 0 ? `关键转折:${ep.keyTurns.join('、')}` : '',
      Array.isArray(ep.consequences) && ep.consequences.length > 0 ? `后续影响:${ep.consequences.join('、')}` : '',
    ].filter(Boolean).join(' | ');
    const text = `- [${ep.id || 'ep'}|#${ep.startFloor ?? 0}~${ep.endFloor ?? 0}楼] ${ep.title || '篇章'}：${ep.summary || ''}${extras ? ` (${extras})` : ''}`;
    candidates.push({ priority: 1, subPriority: 1, orderIndex: orderSeq++, section: 'epochs', text });
  }

  // Priority 2 (pinned) / Priority 4 (out-of-window public active observations; ranked below core peers & world tables)
  const activeObs = (Array.isArray(safeLedger.observations) ? safeLedger.observations : [])
    .filter(obs => {
      if (!obs || typeof obs !== 'object') return false;
      if (Boolean(obs.supersededBy)) return false;
      if (obs.frame === 'ooc') return false;
      if (obs.visibility === 'inner_only' || obs.knowledgeScope === 'inner_only') return false;
      if (obs.visibility === 'private_to_subset' || obs.knowledgeScope === 'subset_private' || obs.knowledgeScope === 'scene_witnessed') return false;
      if (obs.pinned === true) return true;
      if (obs.archived === true) return false;
      if (obs.sourceFloor === null || obs.sourceFloor === undefined) return true;
      return obs.sourceFloor <= cutoff;
    })
    .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

  for (const obs of activeObs) {
    const isPinned = obs.pinned === true;
    candidates.push({
      priority: isPinned ? 2 : 4,
      subPriority: isPinned ? 0 : (obs.priority === 'high' ? 0 : 1),
      orderIndex: orderSeq++,
      section: 'observations',
      text: formatObservationLine(safeLedger, obs, { maxQuotes: 2, maxQuoteChars: 160, includePrivateMeta: false }),
    });
  }

  // Priority 2.5 (core/recurring peers & directed relations, guaranteed ahead of mundane observations)
  const allPeers = (Object.values(safeLedger.peers || {}) as any[]).filter(p => p && typeof p === 'object' && p.status !== 'merged');
  const activeCorePeers = allPeers.filter(
    p => p.status !== 'dormant' && p.status !== 'deceased' && (p.tier === 'core' || p.tier === 'recurring'),
  );
  activeCorePeers.sort((a, b) => {
    const tierDiff = (a.tier === 'core' ? 0 : 1) - (b.tier === 'core' ? 0 : 1);
    return tierDiff !== 0 ? tierDiff : String(a.id).localeCompare(String(b.id));
  });

  for (const peer of activeCorePeers) {
    candidates.push({
      priority: 2.5,
      subPriority: peer.tier === 'core' ? 0 : 2,
      orderIndex: orderSeq++,
      section: 'peers',
      text: formatCompactPeerIndexLine(peer, safeLedger),
    });
  }

  const inactivePeerIds = new Set(
    (Object.values(safeLedger.peers || {}) as any[])
      .filter(p => p && (p.status === 'merged' || p.status === 'dormant'))
      .map(p => p.id),
  );
  for (const rel of Array.isArray(safeLedger.relations) ? safeLedger.relations : []) {
    if (!rel || typeof rel !== 'object') continue;
    if (inactivePeerIds.has(rel.fromId) || inactivePeerIds.has(rel.toId)) continue;
    const involvesUser = rel.fromId === 'user' || rel.toId === 'user';
    candidates.push({
      priority: 2.5,
      subPriority: involvesUser ? 1 : 3,
      orderIndex: orderSeq++,
      section: 'peers',
      text: formatCompactRelationIndexLine(safeLedger, rel),
    });
  }

  const dormantPeers = allPeers.filter(p => p.status === 'dormant');
  if (dormantPeers.length > 0) {
    const foldedEntries = dormantPeers.map(
      p => `${p.name || p.id}(${p.id}/${p.tier || 'transient'}${p.lastSeenFloor != null ? `/#${p.lastSeenFloor}楼` : ''})`,
    );
    candidates.push({
      priority: 2.5,
      subPriority: 4,
      orderIndex: orderSeq++,
      section: 'peers',
      text: `- [休眠人物索引] ${foldedEntries.join('；')}`,
    });
  }

  // Priority 2: Open / armed threads (preserved ahead of non-pinned observations under tight budgets)
  const openThreads = (Array.isArray(safeLedger.threads) ? safeLedger.threads : [])
    .filter(th => th && (th.status === 'armed' || th.status === 'open') && th.visibility !== 'inner_only' && th.visibility !== 'private_to_subset')
    .sort((a, b) => (a.status === 'armed' ? 0 : 1) - (b.status === 'armed' ? 0 : 1));

  for (const th of openThreads) {
    candidates.push({
      priority: 2,
      subPriority: th.status === 'armed' ? 1 : 2,
      orderIndex: orderSeq++,
      section: 'threads',
      text: formatThreadLine(safeLedger, th),
    });
  }

  // Priority 2: Progress Clocks (only when explicitly enabled in settings)
  // By default (progressClocksRevealActive !== true), only `triggered` clocks are injected into @D0
  // so unfulfilled faction plots never spoil the main model. When `progressClocksRevealActive === true`,
  // `active` clocks show name + progress for director foreshadowing while still hiding `triggerEffect`.
  if (options?.progressClocksEnabled === true) {
    const revealActive = options?.progressClocksRevealActive === true;
    const visibleClocks = (Array.isArray(safeLedger.worldState?.clocks) ? safeLedger.worldState.clocks : [])
      .filter(c => c && (c.status === 'triggered' || (revealActive && c.status === 'active')))
      .sort((a, b) => (a.status === 'triggered' ? 0 : 1) - (b.status === 'triggered' ? 0 : 1));
    for (const clk of visibleClocks) {
      const ownerTag = clk.owner ? `(${clk.owner})` : '';
      const statusTag = clk.status === 'triggered' ? '🔥已满格触发' : '推进中';
      const effectTag = clk.status === 'triggered' && clk.triggerEffect ? ` | 满格后果:${clk.triggerEffect}` : '';
      candidates.push({
        priority: 2,
        subPriority: clk.status === 'triggered' ? 3 : 4,
        orderIndex: orderSeq++,
        section: 'clocks',
        text: `- [${statusTag}|${clk.current ?? 0}/${clk.max ?? 4}] ${clk.name || clk.id}${ownerTag}${effectTag}`,
      });
    }
  }

  // Priority 5: Static world tables (never sceneState!) & customTables (respecting disabledBuiltins & mvuTrackedKeys)
  const disabledSet = new Set(
    (Array.isArray(safeLedger.disabledBuiltins) ? safeLedger.disabledBuiltins : [])
      .map(s => String(s).trim().toLowerCase()),
  );
  const worldState = safeLedger.worldState || {};
  for (const kind of ['locations', 'factions', 'items']) {
    if (disabledSet.has(kind)) continue;
    for (const entry of Array.isArray(worldState[kind]) ? worldState[kind] : []) {
      const line = formatWorldEntryLine(kind, entry);
      if (line) {
        const subPriority = isInactiveWorldEntry(entry) ? 2 : 0;
        candidates.push({ priority: 5, subPriority, orderIndex: orderSeq++, section: 'world', text: line });
      }
    }
  }

  for (const table of (Object.values(safeLedger.customTables || {}) as any[])) {
    for (const line of formatCustomTableRows(table, mvuSets)) {
      candidates.push({ priority: 5, subPriority: 1, orderIndex: orderSeq++, section: 'world', text: line });
    }
  }

  // Strict priority allocation pass
  const ordered = [...candidates].sort(
    (a, b) => (a.priority - b.priority) || (a.subPriority - b.subPriority) || (a.orderIndex - b.orderIndex),
  );

  const wrapperReserve = estimateTokens('<arc_ledger_static>\n\n</arc_ledger_static>') + 25;
  let remaining = Math.max(0, budgetTokens - wrapperReserve);
  const accepted = [];

  for (const blk of ordered) {
    const cost = estimateTokens(blk.text) + 2;
    if (cost <= remaining) {
      accepted.push(blk);
      remaining -= cost;
    }
  }

  // Exact verification & trim guarantee: tokenEstimate <= budgetTokens
  let text = renderStaticPrefixText(accepted);
  while (accepted.length > 0 && estimateTokens(text) > budgetTokens) {
    accepted.pop();
    text = renderStaticPrefixText(accepted);
  }

  if (estimateTokens(text) > budgetTokens) {
    text = '';
  }

  return {
    text,
    checkpointFloor,
    tokenEstimate: estimateTokens(text),
    generatedAt: Date.now(),
    reusedTurns: 0,
    clockVisibility: clockVisibility(options),
  };
}

/**
 * Returns the frozen static prefix snapshot without rebuilding between Reflector cycles
 * (keeping snapshot.text byte-identical and incrementing reusedTurns), unless missing
 * or options.forceRefresh is truthy.
 *
 * @param {object} ledger
 * @param {object} [options]
 * @returns {{ snapshot: object, rebuilt: boolean }}
 */
export function getOrRefreshStaticPrefix(ledger, options: Record<string, any> = {}) {
  const existing = ledger?.staticPrefixSnapshot;
  const lastArchived = Number.isFinite(ledger?.lastArchivedFloor) ? Math.floor(Number(ledger.lastArchivedFloor)) : -1;
  const oldCheckpoint = existing && typeof existing === 'object'
    ? (Number.isFinite(existing.checkpointFloor) ? Math.floor(Number(existing.checkpointFloor)) : -1)
    : -1;
  const existingIsStaleEmpty =
    existing &&
    typeof existing === 'object' &&
    (
      (!String(existing.text || '').trim() && lastArchived > oldCheckpoint) ||
      (oldCheckpoint < 0 && lastArchived >= 0)
    );

  if (existing && typeof existing === 'object' && typeof existing.text === 'string' && !existingIsStaleEmpty &&
      existing.clockVisibility === clockVisibility(options) && !options?.forceRefresh) {
    existing.reusedTurns = (existing.reusedTurns || 0) + 1;
    return { snapshot: existing, rebuilt: false };
  }

  const snapshot = compileStaticPrefixSnapshot(ledger, options);
  if (ledger && typeof ledger === 'object') {
    ledger.staticPrefixSnapshot = snapshot;
  }
  return { snapshot, rebuilt: true };
}

function buildEpistemicWarningForKnownBy(ledger, knownBy, presentPeers, beliefOverrides = null) {
  if (!Array.isArray(knownBy) || knownBy.length === 0) return '';
  if (!Array.isArray(presentPeers) || presentPeers.length === 0) return '';
  const knownSet = new Set(knownBy);
  const uninformed = presentPeers.filter(pid => pid && pid !== 'user' && !knownSet.has(pid));
  if (uninformed.length === 0) return '';
  const knownNames = knownBy.map(pid => ledger?.peers?.[pid]?.name || pid).join(', ');
  const uninformedNames = uninformed.map(pid => ledger?.peers?.[pid]?.name || pid).join(', ');
  let warning = `⚠️ 仅[${knownNames}]知晓，[${uninformedNames}]不知情`;
  if (beliefOverrides && typeof beliefOverrides === 'object') {
    const misbeliefParts = [];
    for (const pid of uninformed) {
      const override = Object.prototype.hasOwnProperty.call(beliefOverrides, pid) ? beliefOverrides[pid] : null;
      if (override && typeof override === 'object' && override.content) {
        const peerName = ledger?.peers?.[pid]?.name || pid;
        misbeliefParts.push(`其中[${peerName}]误信「${override.content}」`);
      }
    }
    if (misbeliefParts.length > 0) {
      warning += `；${misbeliefParts.join('；')}`;
    }
  }
  return warning;
}

function selectMode1BriefingItems({ ledger, latestUserText, currentFloor, presentPeers, mutateHabitCooldown }: Record<string, any>) {
  const queryGrams = extractSearchGrams(latestUserText);
  const presentSet = new Set(presentPeers || []);
  const candidates = [];

  // 1. Urgent / armed / open threads
  for (const th of Array.isArray(ledger?.threads) ? ledger.threads : []) {
    if (!th || (th.status !== 'armed' && th.status !== 'open')) continue;
    if (!isRecordAuthorizedForCurrentScene(ledger, th, { presentPeers })) continue;
    const isArmed = th.status === 'armed';
    const lexical = scoreQueryOverlap(
      queryGrams,
      `${th.title || ''} ${th.detail || ''}`,
      [...(th.triggerCues || []), ...(th.involvedPeers || [])],
    );
    const peerBoost = (th.involvedPeers || []).some(pid => presentSet.has(pid)) ? 1.5 : 0;
    const score = (isArmed ? 10 : 1) + lexical * 3 + peerBoost;
    const epistemicWarning = buildEpistemicWarningForKnownBy(ledger, th.knownBy, presentPeers, th.beliefOverrides || null);
    const body = `[${isArmed ? '待推进线索' : '未完线程'}·${th.id}] ${th.title || ''}：${th.detail || ''}`;
    candidates.push({
      kind: 'thread',
      score,
      orderKey: `${isArmed ? '0' : '1'}_${th.id}`,
      text: epistemicWarning ? `${body} (${epistemicWarning})` : body,
    });
  }

  // 2. Open emotional knots on active relations
  const intensityRank = { high: 3.0, medium: 1.8, low: 0.8 };
  const mergedPeerIds = new Set(
    (Object.values(ledger?.peers || {}) as any[]).filter(p => p && p.status === 'merged').map(p => p.id),
  );
  for (const rel of Array.isArray(ledger?.relations) ? ledger.relations : []) {
    if (!rel || typeof rel !== 'object') continue;
    if (mergedPeerIds.has(rel.fromId) || mergedPeerIds.has(rel.toId)) continue;
    const involvesPresent = presentSet.has(rel.fromId) || presentSet.has(rel.toId);
    const peerBoost = involvesPresent ? 2.0 : 0;
    const fromLabel = ledger?.peers?.[rel.fromId]?.name || rel.fromId;
    const toLabel = ledger?.peers?.[rel.toId]?.name || rel.toId;

    for (const knot of Array.isArray(rel.openKnots) ? rel.openKnots : []) {
      if (!knot || knot.status !== 'open') continue;
      const lexical = scoreQueryOverlap(queryGrams, knot.desc || '', [fromLabel, toLabel]);
      const score = (intensityRank[knot.intensity] ?? 1.5) + peerBoost + lexical * 2.5;
      candidates.push({
        kind: 'knot',
        score,
        orderKey: `2_${knot.id}`,
        text: `[未解心结·${fromLabel}->${toLabel}] ${knot.desc || ''}（程度:${knot.intensity || 'medium'}）`,
      });
    }
  }

  // 3. Habit cues strictly gated by evidenceFloors.length >= 2 and cooldown
  let bestHabit = null;
  for (const rel of Array.isArray(ledger?.relations) ? ledger.relations : []) {
    if (!rel || typeof rel !== 'object') continue;
    const involvesPresent = presentSet.size === 0 || presentSet.has(rel.fromId) || presentSet.has(rel.toId);
    if (!involvesPresent) continue;
    const fromLabel = ledger?.peers?.[rel.fromId]?.name || rel.fromId;
    const toLabel = ledger?.peers?.[rel.toId]?.name || rel.toId;

    for (const habit of Array.isArray(rel.sharedHabits) ? rel.sharedHabits : []) {
      if (!habit || typeof habit !== 'object') continue;
      const evidenceCount = Array.isArray(habit.evidenceFloors) ? habit.evidenceFloors.length : 0;
      if (evidenceCount < 2) continue;
      const cooldown = Number.isFinite(habit.cooldownFloors) ? habit.cooldownFloors : 8;
      const lastFired = Number.isFinite(habit.lastTriggeredFloor) ? habit.lastTriggeredFloor : -Infinity;
      if (currentFloor - lastFired < cooldown) continue;

      const lexical = scoreQueryOverlap(queryGrams, `${habit.cue || ''} ${habit.behavior || ''}`, [habit.cue || '']);
      const score = 2.5 + lexical * 4.0 + (presentSet.has(rel.toId) || presentSet.has(rel.fromId) ? 1.0 : 0);
      if (!bestHabit || score > bestHabit.score) {
        bestHabit = {
          kind: 'habit',
          score,
          orderKey: `3_${habit.id}`,
          habitRef: habit,
          text: `[相处习惯参考·${fromLabel}/${toLabel}] 当「${habit.cue || ''}」时，${habit.behavior || ''}`,
        };
      }
    }
  }
  if (bestHabit) {
    candidates.push(bestHabit);
  }

  candidates.sort((a, b) => (b.score - a.score) || a.orderKey.localeCompare(b.orderKey));
  const selected = candidates.slice(0, MODE1_BRIEFING_CAP);

  if (mutateHabitCooldown) {
    for (const item of selected) {
      if (item.kind === 'habit' && item.habitRef) {
        item.habitRef.lastTriggeredFloor = currentFloor;
      }
    }
  }

  return selected.map(item => `- ${item.text}`);
}

function formatSubagentBriefingItems(subagentBriefing) {
  const rawItems = Array.isArray(subagentBriefing?.items) ? subagentBriefing.items : [];
  const lines = [];
  for (const item of rawItems) {
    if (lines.length >= MODE2_BRIEFING_CAP) break;
    if (!item) continue;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) lines.push(`- ${trimmed}`);
      continue;
    }
    if (typeof item !== 'object') continue;
    const titlePart = item.title ? `[${item.title}] ` : '';
    const body = item.content ?? item.text ?? item.summary ?? item.detail ?? item.desc ?? item.cue ?? '';
    const quoteText = typeof item.quote === 'string' ? item.quote.trim() : '';
    const quoteFloorTag = item.quoteFloor != null && Number.isFinite(Number(item.quoteFloor))
      ? `[F${Number(item.quoteFloor)}]`
      : '';
    const quotePart = quoteText ? ` 「${quoteText}」${quoteFloorTag}` : '';
    const mainText = `${titlePart}${body}${quotePart}`.trim();
    if (!mainText && !item.epistemicWarning) continue;
    const warning = item.epistemicWarning ? ` (${String(item.epistemicWarning).trim()})` : '';
    lines.push(`- ${mainText}${warning}`);
  }
  return lines;
}

function cleanRawFloorStoryText(msg, { floor, chatLength, cleanerOptions = {}, nativeRegex = null, blockRules = null }: Record<string, any> = {}) {
  if (!msg || typeof msg !== 'object' || (msg.is_system === true && msg.extra?.foxfolioAutoHidden !== true)) return '';
  const rawText = resolveChatMessageRawText(msg);
  if (!rawText.trim()) return '';

  const safeCleanerOpts = cleanerOptions && typeof cleanerOptions === 'object' ? cleanerOptions : {};
  const effectiveBlockRules = Array.isArray(blockRules)
    ? blockRules
    : (Array.isArray(safeCleanerOpts.blockRules) ? safeCleanerOpts.blockRules : []);
  // Strip explicit inner_only tags BEFORE cleanFloorText so UNWRAP_SHELL_RE can never unwrap <ta_inner>
  const preRedacted = stripInnerOnlyBlocksFromText(rawText, effectiveBlockRules).text;
  if (!preRedacted.trim()) return '';

  const effectiveNativeRegex = nativeRegex ?? safeCleanerOpts.nativeRegex ?? null;
  const cleaned = cleanFloorText(preRedacted, {
    ...safeCleanerOpts,
    isUser: Boolean(msg.is_user),
    depth: Number.isFinite(safeCleanerOpts.depth)
      ? safeCleanerOpts.depth
      : Math.max(0, chatLength - 1 - floor),
    nativeRegex: effectiveNativeRegex,
  });

  let text = typeof cleaned?.text === 'string' ? cleaned.text : '';
  for (const pattern of RAW_FLOOR_NON_STORY_STRIP_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, '');
  }
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function resolveCanonicalPeerId(ledger, rawPeerId) {
  if (typeof rawPeerId !== 'string') return '';
  const trimmed = rawPeerId.trim();
  if (!trimmed) return '';
  if (trimmed === 'user') return 'user';
  const peers = ledger?.peers && typeof ledger.peers === 'object' ? ledger.peers : null;
  if (!peers) return trimmed;
  let cur = trimmed;
  const visited = new Set<any>();
  while (
    Object.prototype.hasOwnProperty.call(peers, cur) &&
    peers[cur]?.status === 'merged' &&
    typeof peers[cur].mergedInto === 'string' &&
    peers[cur].mergedInto.trim()
  ) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = peers[cur].mergedInto.trim();
  }
  return cur;
}

function buildRawFloorEpistemicWarning(ledger, knownBy, presentPeers, beliefOverrides) {
  const baseWarning = buildEpistemicWarningForKnownBy(ledger, knownBy, presentPeers, beliefOverrides);
  if (!baseWarning) return '';
  if (baseWarning.includes('不知情；')) {
    return baseWarning.replace('不知情；', '处于该信息之外，请依其已知视角互动；');
  }
  return baseWarning.replace(/不知情$/, '处于该信息之外，请依其已知视角互动');
}

/**
 * Selects high-confidence out-of-window raw chat floors gated by per-peer epistemic rules
 * (`knownBy` & `visibility !== 'inner_only'`), stripping only non-story metadata tags while
 * preserving complete story prose up to `maxChars`.
 *
 * @param {object} [params]
 * @returns {Array<{ floor: number, speaker: string, text: string, matchedObsIds: string[], epistemicWarning: string }>}
 */
export function selectRawFloorExcerpts({
  ledger = {},
  chat = [],
  latestUserText = '',
  presentPeers = [],
  recentWindow = DEFAULT_RECENT_WINDOW,
  maxFloors = 2,
  maxChars = 18000,
  minScore = 0.85,
  cleanerOptions = {},
  nativeRegex = null,
}: Record<string, any> = {}) {
  if (
    !Array.isArray(chat) ||
    chat.length === 0 ||
    !String(latestUserText || '').trim() ||
    !Number.isFinite(Number(maxFloors)) ||
    Number(maxFloors) <= 0 ||
    !Number.isFinite(Number(maxChars)) ||
    Number(maxChars) <= 0
  ) {
    return [];
  }

  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const safeRecentWindow = Number.isFinite(Number(recentWindow))
    ? Math.max(0, Math.floor(Number(recentWindow)))
    : DEFAULT_RECENT_WINDOW;
  const safeMaxFloors = Math.floor(Number(maxFloors));
  const safeMaxChars = Math.floor(Number(maxChars));
  const safeMinScore = Number.isFinite(Number(minScore)) ? Number(minScore) : 0.85;
  const lastArchivedFloor = Number.isFinite(safeLedger.lastArchivedFloor) ? safeLedger.lastArchivedFloor : -1;
  const cutoff = Math.max(-1, lastArchivedFloor - safeRecentWindow);
  if (cutoff < 0) return [];

  const safePresentPeers = Array.isArray(presentPeers)
    ? [...new Set(presentPeers.map(pid => resolveCanonicalPeerId(safeLedger, pid)).filter(Boolean))]
    : [];
  const hits = hybridLocalRetrieveObservations(latestUserText, safeLedger, {
    topK: Math.max(32, safeMaxFloors * 16),
    presentPeers: safePresentPeers,
    includeArchived: true,
    recentSpineCount: 0,
    ...(String(latestUserText || '').trim().length <= 24 ? { chat, contextualize: true } : { contextualize: false }),
  });
  if (!Array.isArray(hits) || hits.length === 0) return [];

  const floorGroups = new Map<any, any>();
  for (const hit of hits) {
    const obs = hit?.obs;
    const floor = obs?.sourceFloor;
    if (!Number.isInteger(floor) || floor < 0 || floor > cutoff || floor >= chat.length) continue;
    const score = Number.isFinite(hit?.score) ? hit.score : 0;
    let group = floorGroups.get(floor);
    if (!group) {
      group = { floor, bestNonInnerScore: -Infinity, observations: [] };
      floorGroups.set(floor, group);
    }
    if (obs.visibility !== 'inner_only' && score > group.bestNonInnerScore) {
      group.bestNonInnerScore = score;
    }
    group.observations.push(obs);
  }

  if (floorGroups.size === 0) return [];

  // Index ALL ledger observations for candidate floors (including superseded, archived, and ooc)
  // because superseding or marking an observation ooc never decrypts the raw chat floor.
  const allObservationsByFloor = collectFloorObservationsForVisibility(safeLedger, { floorSet: floorGroups });

  const activeTurnPeers = new Set([...safePresentPeers, 'user']);
  const eligible = [];

  for (const group of floorGroups.values()) {
    const matchedNonInner = group.observations.filter(obs => obs.visibility !== 'inner_only');
    if (matchedNonInner.length === 0) continue;
    if (group.bestNonInnerScore < safeMinScore) continue;

    const allFloorObs = allObservationsByFloor.get(group.floor) || group.observations;
    // Raw-floor visibility gate uses ALL observations on the floor (including superseded & ooc).
    if (!isFloorAuthorizedForCurrentScene(safeLedger, allFloorObs, { presentPeers: safePresentPeers })) continue;
    const floorObs = allFloorObs.filter(obs => !obs.supersededBy);
    if (floorObs.length === 0) continue;
    const nonPresentFrame = floorObs.find(obs => obs.frame && obs.frame !== 'present')?.frame || 'present';

    let knownByIntersection = null;
    let mergedBeliefOverrides = null;

    for (const obs of floorObs) {
      const obsKnown = [];
      const obsKnownSet = new Set<any>();
      if (Array.isArray(obs.knownBy)) {
        for (const pid of obs.knownBy) {
          if (typeof pid !== 'string') continue;
          const cleanPid = resolveCanonicalPeerId(safeLedger, pid.trim());
          if (!cleanPid || obsKnownSet.has(cleanPid)) continue;
          obsKnownSet.add(cleanPid);
          obsKnown.push(cleanPid);
        }
      }
      if (knownByIntersection === null) {
        knownByIntersection = obsKnown;
      } else {
        knownByIntersection = knownByIntersection.filter(pid => obsKnownSet.has(pid));
      }

      if (obs.beliefOverrides && typeof obs.beliefOverrides === 'object') {
        for (const [rawPid, entry] of (Object.entries(obs.beliefOverrides) as [string, any][])) {
          if (rawPid === '__proto__' || rawPid === 'constructor' || rawPid === 'prototype') continue;
          if (entry && typeof entry === 'object' && entry.content) {
            const cleanPid = resolveCanonicalPeerId(safeLedger, rawPid);
            if (!cleanPid || cleanPid === '__proto__' || cleanPid === 'constructor' || cleanPid === 'prototype') {
              continue;
            }
            if (!mergedBeliefOverrides) mergedBeliefOverrides = Object.create(null);
            mergedBeliefOverrides[cleanPid] = entry;
          }
        }
      }
    }

    if (!Array.isArray(knownByIntersection) || knownByIntersection.length === 0) continue;

    let hasOverlap = false;
    for (const pid of knownByIntersection) {
      if (activeTurnPeers.has(pid)) {
        hasOverlap = true;
        break;
      }
    }
    if (!hasOverlap) continue;

    const epistemicWarning = buildRawFloorEpistemicWarning(
      safeLedger,
      knownByIntersection,
      safePresentPeers,
      mergedBeliefOverrides,
    );

    eligible.push({
      floor: group.floor,
      frame: nonPresentFrame,
      bestScore: group.bestNonInnerScore,
      matchedObsIds: matchedNonInner.map(o => o.id).filter(Boolean),
      epistemicWarning,
    });
  }

  if (eligible.length === 0) return [];

  eligible.sort((a, b) => (b.bestScore - a.bestScore) || (a.floor - b.floor));

  const picked = [];
  for (const cand of eligible) {
    if (picked.length >= safeMaxFloors) break;
    const msg = chat[cand.floor];
    const cleanedText = cleanRawFloorStoryText(msg, {
      floor: cand.floor,
      chatLength: chat.length,
      cleanerOptions,
      nativeRegex,
      blockRules: Array.isArray(safeLedger?.blockRules) ? safeLedger.blockRules : undefined,
    });
    if (!cleanedText) continue;
    const speaker = msg.name || (msg.is_user ? 'User' : 'Char');
    picked.push({
      floor: cand.floor,
      frame: cand.frame || 'present',
      speaker,
      text: cleanedText,
      matchedObsIds: cand.matchedObsIds,
      epistemicWarning: cand.epistemicWarning,
    });
  }

  if (picked.length === 0) return [];

  picked.sort((a, b) => a.floor - b.floor);

  let remainingChars = safeMaxChars;
  const result = [];
  for (const item of picked) {
    if (remainingChars <= 0) break;
    let text = item.text;
    if (text.length > remainingChars) {
      if (remainingChars <= RAW_FLOOR_TRUNCATION_SUFFIX.length) {
        if (result.length > 0) break;
        text = text.slice(0, remainingChars);
      } else {
        text = `${text.slice(0, remainingChars - RAW_FLOOR_TRUNCATION_SUFFIX.length).trimEnd()}${RAW_FLOOR_TRUNCATION_SUFFIX}`;
      }
    }
    if (!text) continue;
    remainingChars -= text.length;
    result.push({
      floor: item.floor,
      frame: item.frame || 'present',
      speaker: item.speaker,
      text,
      matchedObsIds: item.matchedObsIds,
      epistemicWarning: item.epistemicWarning,
    });
  }

  return result;
}

const STRIP_ZW_RE = /[\u200B-\u200D\uFEFF]/g;
const IMG_TAG_SPEAKER_RE = /<img>\s*([^:<>\s]+)\s*:[^<]*<\/img>/i;
const IMG_TAG_STRIP_RE = /<img>[^<]*<\/img>\s*/gi;
const DIALOGUE_OPEN_QUOTE_RE = /[“「『"]/;

const SPOKEN_QUOTE_PAIR_RE = /“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"/g;
const NON_PUNCT_LEN = (s) => String(s || '').replace(/[“”「」『』"'，。？！?!…—、,.;:\s]/g, '').length;
const USER_SUBJECT_CLAUSE_RE = /(?:^|[，,；;。！？!?])(?:而|但|可|于是|这时|此时|随即|随后|只见)?\s*(你|我)(?![的之那这])/g;
const OBJECT_PREPOSITION_BEFORE_RE = /(?:的|之|替|向|朝|冲|对|跟|和|与|给|把|被|让|叫|回|往|在|进|离|距|从|于|面向|看向|望向|瞥向|瞥了眼|递给|交予|交给|抛给|丢给|塞给|塞进|碰了|按着|看着|盯着|望着|迎上|撞进|挡在|挡在了|拍了拍|拍在|问|拉着|拽着|哄着|抱着|搂着|扶着)\s*$/;
const CLAUSE_START_BEFORE_RE = /(?:^|[，,；;。！？!?])(?:而|但|可|于是|这时|此时|随即|随后|只见|紧接着|片刻后)?\s*$/;
const INLINE_TERM_MODIFIER_AFTER_RE = /^(?:的|之|字|二字|三字|四字|尖哨|暗号|手势|动作|规矩|名号|称呼|招牌)/;

function stripZeroWidth(str) {
  return String(str || '').replace(STRIP_ZW_RE, '');
}

/**
 * Extracts clean spoken dialogue for Voice Anchors / Voice Corpus:
 * - Always strips zero-width chars and inline `<img>...</img>` avatar tags.
 * - Whenever paired quotation marks (`“...”` / `「...」` / `『...』` / `"..."`) are present,
 *   extracts ONLY the spoken dialogue inside the quotes, stripping surrounding actions and OOC directives.
 * - When `requirePairedQuotes` is true (direct user input floors), only paired quotation marks are accepted
 *   to block OOC directives & pure action messages.
 * - When `allowUnclosedOpeningQuote` is true (AI-authored prose split across sentences), an unclosed
 *   opening quote (`……，“台词前半句。`) cleanly extracts the dialogue after the opening quote.
 */
function cleanAnchorDisplayText(rawText, { requirePairedQuotes = false, allowUnclosedOpeningQuote = true }: Record<string, any> = {}) {
  const clean = stripZeroWidth(rawText).replace(IMG_TAG_STRIP_RE, '').trim();
  if (!clean) return '';

  // 1. Extract all complete quoted dialogue spans
  SPOKEN_QUOTE_PAIR_RE.lastIndex = 0;
  const spans = [];
  let hadAnyCompletePair = false;
  let m;
  while ((m = SPOKEN_QUOTE_PAIR_RE.exec(clean)) !== null) {
    hadAnyCompletePair = true;
    const inner = String(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (!inner) continue;
    // Skip short inline term/concept quotes like `吹出一串“两短一长”尖哨`
    const afterMatch = clean.slice(m.index + m[0].length).trim();
    const beforeChar = m.index > 0 ? clean[m.index - 1] : '';
    const isSpokenBoundary = m.index === 0 || /[，,：:；;。！？!?\s—…]/.test(beforeChar);
    if (!isSpokenBoundary && NON_PUNCT_LEN(inner) <= 5 && INLINE_TERM_MODIFIER_AFTER_RE.test(afterMatch)) {
      continue;
    }
    spans.push(inner);
  }
  if (hadAnyCompletePair) {
    const substantial = spans.filter(s => NON_PUNCT_LEN(s) >= 3);
    return substantial.join(' ').trim();
  }

  // 2. For direct user-input floors, strictly require paired quotation marks to block OOC & actions
  if (requirePairedQuotes) return '';

  // 3. Handle split-sentence quotes in AI prose (e.g. `……，“台词前半句。` or `台词后半句。”`)
  const openIdx = clean.search(/[“「『]/);
  if (openIdx >= 0 && allowUnclosedOpeningQuote) {
    const tail = clean.slice(openIdx + 1).replace(/[”」』]+$/, '').trim();
    return NON_PUNCT_LEN(tail) >= 3 ? tail : '';
  }
  const closeIdx = clean.search(/[”」』]/);
  if (closeIdx > 0 && !requirePairedQuotes && allowUnclosedOpeningQuote) {
    const head = clean.slice(0, closeIdx).replace(/^[“「『]+/, '').trim();
    return NON_PUNCT_LEN(head) >= 3 ? head : '';
  }

  return clean;
}

function isDirectUserAuthoredQuote(quote, index) {
  const spkRaw = stripZeroWidth(quote?.speaker || '').trim().toLowerCase();
  return Boolean(spkRaw && index?.userNamesLower?.has(spkRaw));
}

function buildPeerMatchIndex(ledger, userName = '') {
  const peerTerms = [];
  const knownNamesLower = new Set(['user']);
  const userPeer = ledger?.peers?.user;
  const userNamesLower = new Set(['user']);
  const addUserName = (v) => {
    const t = stripZeroWidth(v).trim().toLowerCase();
    if (t) {
      userNamesLower.add(t);
      knownNamesLower.add(t);
    }
  };
  addUserName(userName);
  addUserName(userPeer?.name);
  for (const a of Array.isArray(userPeer?.aliases) ? userPeer.aliases : []) addUserName(a);

  const userTerms = [userName, userPeer?.name, ...(Array.isArray(userPeer?.aliases) ? userPeer.aliases : [])]
    .map(t => stripZeroWidth(t).trim())
    .filter(t => t.length >= 2)
    .sort((a, b) => b.length - a.length);
  if (userTerms.length > 0) {
    peerTerms.push({ id: 'user', terms: [...new Set(userTerms)] });
  }

  for (const p of (Object.values(ledger?.peers || {}) as any[])) {
    if (!p || !p.id || p.status === 'merged' || p.id === 'user') continue;
    const terms = [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])]
      .map(t => stripZeroWidth(t).trim())
      .filter(t => t.length >= 2)
      .sort((a, b) => b.length - a.length);
    knownNamesLower.add(p.id.toLowerCase());
    for (const t of terms) knownNamesLower.add(t.toLowerCase());
    peerTerms.push({ id: p.id, terms });
  }
  return { peerTerms, knownNamesLower, userNamesLower };
}

function resolveQuoteSpeakerPeerId(ledger, quote, index) {
  const spkRaw = stripZeroWidth(quote?.speaker || '').trim();
  const spkLower = spkRaw.toLowerCase();
  if (spkLower) {
    if (index.userNamesLower.has(spkLower)) return 'user';
    const spkCanon = resolveCanonicalPeerId(ledger, spkRaw);
    if (spkCanon && spkCanon !== 'user' && ledger?.peers?.[spkCanon]) return spkCanon;
    if (index.knownNamesLower.has(spkLower)) return spkCanon || spkRaw;
  }

  // Fallback for multi-character / RPG cards where floorItem.speaker is the card name
  // (e.g. "残明余烬1.9" or "福瑞大世界"): attribute spoken dialogue to the grammatical subject before the quote.
  const clean = stripZeroWidth(quote?.text || '').trim();
  if (!clean) return null;

  const imgMatch = clean.match(IMG_TAG_SPEAKER_RE);
  if (imgMatch) {
    const imgName = imgMatch[1].trim();
    const hit = index.peerTerms.find(pt => pt.terms.includes(imgName));
    if (hit) return hit.id;
  }

  const qIdx = clean.search(DIALOGUE_OPEN_QUOTE_RE);
  if (qIdx <= 0) return null;
  const afterQuote = clean.slice(qIdx + 1).replace(/[“”「」『』"'，。？！?!…—、\s]/g, '');
  if (afterQuote.length < 4) return null; // Filter out short onomatopoeia like “啪”/“呼”

  const prefix = clean.slice(0, qIdx);
  const quotedOpening = clean.slice(qIdx + 1).trim();
  // Check if the sentence explicitly opens with 3rd-person pronoun 他/她 (an NPC, not user)
  const startsWithThirdPersonPronoun = /^(?:而|但|可|于是|这时|此时|随即|随后)?\s*[他她它](?![的之])/.test(prefix);

  // Vocative anti-self-attribution: if the dialogue opens with "<Name>，/！/？", that person is the addressee, not the speaker.
  const vocativeExcludedIds = new Set<any>();
  for (const pt of index.peerTerms) {
    for (const term of pt.terms) {
      if (quotedOpening.startsWith(term)) {
        const nextCh = quotedOpening.slice(term.length, term.length + 1);
        if (nextCh && /[，,！!？?：:、\s]/.test(nextCh)) {
          vocativeExcludedIds.add(pt.id);
          break;
        }
      }
    }
  }

  let best = null;
  const consider = (id, priority, pos, len) => {
    if (vocativeExcludedIds.has(id)) return;
    const score = priority * 10000 + pos * 10 + len;
    if (!best || score > best.score) best = { id, score };
  };

  // Subject-first attribution:
  // Priority 3: Sentence-initial subject (e.g. `你转过身，面向青石阶上的狐苍，“...”` -> `你` wins!)
  // Priority 2: Explicit new-clause subject right after punctuation (e.g. `……，狐苍沉声道：“...”`)
  // Priority 1: Non-object fallback mention (only if no explicit subject exists)
  for (const pt of index.peerTerms) {
    for (const term of pt.terms) {
      let searchFrom = 0;
      while (searchFrom < prefix.length) {
        const idx = prefix.indexOf(term, searchFrom);
        if (idx < 0) break;
        searchFrom = idx + term.length;
        const before = prefix.slice(0, idx);
        const after = prefix.slice(idx + term.length);
        // Skip possessive ("白泽的...") or attributive/object ("青石阶上的狐苍", "递给狐烈", "瞧着你的狐霜")
        if (/^[的之]/.test(after) || OBJECT_PREPOSITION_BEFORE_RE.test(before)) continue;
        const isSentenceStart = /^(?:而|但|可|于是|这时|此时|随即|随后|只见)?\s*$/.test(before);
        const isClauseStart = !isSentenceStart && CLAUSE_START_BEFORE_RE.test(before);
        if (isSentenceStart) {
          consider(pt.id, 3, idx, term.length);
        } else if (isClauseStart) {
          consider(pt.id, 2, idx, term.length);
        } else {
          consider(pt.id, 1, idx, term.length);
        }
      }
    }
  }

  // Also detect 2nd/1st-person protagonist subject ("你..." / "我...") in AI prose!
  USER_SUBJECT_CLAUSE_RE.lastIndex = 0;
  let um;
  while ((um = USER_SUBJECT_CLAUSE_RE.exec(prefix)) !== null) {
    const pronounPos = um.index + um[0].lastIndexOf(um[1]);
    if (startsWithThirdPersonPronoun && pronounPos > 0) continue;
    const before = prefix.slice(0, pronounPos);
    if (OBJECT_PREPOSITION_BEFORE_RE.test(before)) continue;
    const isSentenceStart = /^(?:而|但|可|于是|这时|此时|随即|随后|只见)?\s*$/.test(before);
    consider('user', isSentenceStart ? 3 : 2, pronounPos, 1);
  }

  return best ? best.id : null;
}

/**
 * Selects up to `maxQuotes` verified distinctive spoken quotes for a peer (or 'user', 0ms deterministic)
 * to anchor character voice and prevent long-chat OOC persona drift in @D1 spotlight dossiers.
 *
 * @param {object} ledger
 * @param {string} peerId
 * @param {{ maxQuotes?: number, userName?: string }} [options]
 * @returns {Array<{ text: string, floor: number|null, score: number }>}
 */
export function selectPeerVoiceAnchors(ledger, peerId, options: Record<string, any> = {}) {
  if (!ledger || typeof ledger !== 'object' || !peerId) return [];
  const canonicalTarget = peerId === 'user' ? 'user' : resolveCanonicalPeerId(ledger, peerId);
  if (!canonicalTarget) return [];
  const defaultMax = canonicalTarget === 'user' ? 5 : 2;
  const maxQuotes = Number.isFinite(Number(options?.maxQuotes))
    ? Math.max(0, Math.floor(Number(options.maxQuotes)))
    : defaultMax;
  if (maxQuotes <= 0) return [];

  const matchIndex = buildPeerMatchIndex(ledger, options?.userName || '');
  const peer = ledger.peers?.[canonicalTarget];
  const matchNames = new Set([canonicalTarget.toLowerCase()]);
  if (canonicalTarget === 'user') {
    for (const un of matchIndex.userNamesLower) matchNames.add(un);
  }
  if (peer?.name) matchNames.add(stripZeroWidth(peer.name).trim().toLowerCase());
  for (const alias of Array.isArray(peer?.aliases) ? peer.aliases : []) {
    if (typeof alias === 'string' && alias.trim()) matchNames.add(stripZeroWidth(alias).trim().toLowerCase());
  }

  const candidates = [];

  const floorIndex = options.voiceFloorIndex ?? collectFloorObservationsForVisibility(ledger);
  const canQuote = (floor: number | null) => floor == null ||
    isFloorAuthorizedForCurrentScene(ledger, floorIndex.get(floor) ?? []);

  // Primary source: dedicated hybrid voiceCorpus (strictly speakerVerified === true; never unverified pending items)
  if (Array.isArray(ledger.voiceCorpus) && ledger.voiceCorpus.length > 0) {
    for (const vc of ledger.voiceCorpus) {
      if (!vc || typeof vc !== 'object' || vc.speakerVerified !== true || !vc.text) continue;
      const vcSpeaker = vc.speaker === 'user' ? 'user' : resolveCanonicalPeerId(ledger, vc.speaker);
      if (vcSpeaker !== canonicalTarget) continue;
      const text = stripZeroWidth(vc.text).trim();
      if (text.length < 4) continue;
      const len = text.length;
      let lenBonus = 0;
      if (len >= 10 && len <= 65) lenBonus = 0.35;
      else if ((len >= 6 && len < 10) || (len > 65 && len <= 110)) lenBonus = 0.15;
      else if (len < 6) lenBonus = -0.35;
      const toneBonus = /[？！?!…—]/.test(text) ? 0.1 : 0;
      const aiBonus = vc.source === 'ai_batch_verified' ? 0.08 : 0;
      const floor = vc.floor != null && Number.isFinite(Number(vc.floor)) ? Math.floor(Number(vc.floor)) : null;
      if (!canQuote(floor)) continue;
      const score = 0.6 + lenBonus + toneBonus + aiBonus;
      const clipped = text.length > 90 ? `${text.slice(0, 88)}…` : text;
      candidates.push({
        obsId: vc.id || '',
        quoteIndex: 0,
        fullText: text,
        text: clipped,
        floor,
        score,
        archived: false,
        grams: extractSearchGrams(clipped),
      });
    }
  }

  // Backwards-compatible fallback for older saves without dedicated voiceCorpus entries for this peer
  if (candidates.length === 0) {
  for (const obs of Array.isArray(ledger.observations) ? ledger.observations : []) {
    if (!obs || typeof obs !== 'object' || obs.supersededBy) continue;
    if ((obs.frame || 'present') !== 'present') continue;
    if (obs.visibility && obs.visibility !== 'spoken') continue;
    const quotes = Array.isArray(obs.verifiedQuotes) ? obs.verifiedQuotes : [];
    if (quotes.length === 0) continue;

    const salience = typeof obs.salience === 'number' && Number.isFinite(obs.salience) ? obs.salience : 0.45;
    const catBonus = ['conflict', 'promise'].includes(obs.category) ? 0.2 : 0;
    const prioBonus = obs.pinned ? 0.35 : (obs.priority === 'high' ? 0.25 : 0);

    for (let qIdx = 0; qIdx < quotes.length; qIdx++) {
      const q = quotes[qIdx];
      if (!q || typeof q !== 'object' || q.verified === false) continue;
      const resolvedSpk = resolveQuoteSpeakerPeerId(ledger, q, matchIndex);
      if (!resolvedSpk) continue;
      if (!matchNames.has(resolvedSpk.toLowerCase())) continue;
      const isDirectUser = canonicalTarget === 'user' && isDirectUserAuthoredQuote(q, matchIndex);
      const text = cleanAnchorDisplayText(q.text || '', {
        requirePairedQuotes: isDirectUser,
        allowUnclosedOpeningQuote: !isDirectUser,
      });
      if (text.length < 4) continue;

      const len = text.length;
      let lenBonus = 0;
      if (len >= 10 && len <= 65) lenBonus = 0.35;
      else if ((len >= 6 && len < 10) || (len > 65 && len <= 110)) lenBonus = 0.15;
      else if (len < 6) lenBonus = -0.35;
      const toneBonus = /[？！?!…—]/.test(text) ? 0.1 : 0;
      const floor = Number.isFinite(Number(q.floor ?? obs.sourceFloor))
        ? Math.floor(Number(q.floor ?? obs.sourceFloor))
        : null;
      // Verified spoken quotes are already scoped to their observation, unlike floor-only corpus entries.
      if (floor !== obs.sourceFloor && !canQuote(floor)) continue;
      const score = salience + catBonus + prioBonus + lenBonus + toneBonus;
      const clipped = text.length > 90 ? `${text.slice(0, 88)}…` : text;
      candidates.push({
        obsId: obs.id || '',
        quoteIndex: qIdx,
        fullText: text,
        text: clipped,
        floor,
        score,
        archived: Boolean(obs.archived),
        grams: extractSearchGrams(clipped),
      });
    }
  }
  }

  if (candidates.length === 0) return [];
  candidates.sort((a, b) => (b.score - a.score) || ((b.floor ?? -1) - (a.floor ?? -1)));

  const selected = [];
  for (const cand of candidates) {
    if (selected.length >= maxQuotes) break;
    let duplicate = false;
    for (const prev of selected) {
      if (prev.text === cand.text) {
        duplicate = true;
        break;
      }
      if (prev.grams.size > 0 && cand.grams.size > 0) {
        let inter = 0;
        for (const g of cand.grams) {
          if (prev.grams.has(g)) inter++;
        }
        const union = prev.grams.size + cand.grams.size - inter;
        if (union > 0 && inter / union >= 0.65) {
          duplicate = true;
          break;
        }
      }
    }
    if (!duplicate) {
      selected.push(cand);
    }
  }

  return selected.map(({ obsId, quoteIndex, text, fullText, floor, score, archived }: Record<string, any>) => ({
    obsId,
    quoteIndex,
    text,
    fullText,
    floor,
    score,
    archived,
  }));
}

/**
 * Lists all verified spoken quotes in a character's voice corpus (for Tab 3 Dossier UI
 * inspection & one-click deletion of cliché/八股 lines), marking which quotes are
 * currently active as @D1 Voice Anchors.
 *
 * @param {object} ledger
 * @param {string} peerId
 * @param {{ activeCount?: number }} [options]
 * @returns {Array<{ obsId: string, quoteIndex: number, text: string, fullText: string, floor: number|null, score: number, archived: boolean, isActiveAnchor: boolean }>}
 */
export function listPeerVoiceCorpus(ledger, peerId, options: Record<string, any> = {}) {
  if (!ledger || typeof ledger !== 'object' || !peerId) return [];
  const canonicalTarget = peerId === 'user' ? 'user' : resolveCanonicalPeerId(ledger, peerId);
  if (!canonicalTarget) return [];
  const defaultActive = canonicalTarget === 'user' ? 5 : 2;
  const activeCount = Number.isFinite(Number(options?.activeCount))
    ? Math.max(0, Math.floor(Number(options.activeCount)))
    : defaultActive;
  const userName = options?.userName || '';

  const activeAnchors = selectPeerVoiceAnchors(ledger, canonicalTarget, { maxQuotes: activeCount, userName });
  const activeKeys = new Set(activeAnchors.map(a => `${a.obsId}::${a.quoteIndex}`));

  const matchIndex = buildPeerMatchIndex(ledger, userName);
  const peer = ledger.peers?.[canonicalTarget];
  const matchNames = new Set([canonicalTarget.toLowerCase()]);
  if (canonicalTarget === 'user') {
    for (const un of matchIndex.userNamesLower) matchNames.add(un);
  }
  if (peer?.name) matchNames.add(stripZeroWidth(peer.name).trim().toLowerCase());
  for (const alias of Array.isArray(peer?.aliases) ? peer.aliases : []) {
    if (typeof alias === 'string' && alias.trim()) matchNames.add(stripZeroWidth(alias).trim().toLowerCase());
  }

  const allItems = [];

  // Primary source: dedicated verified voiceCorpus (never exposes pendingVoiceQuotes)
  if (Array.isArray(ledger.voiceCorpus) && ledger.voiceCorpus.length > 0) {
    for (const vc of ledger.voiceCorpus) {
      if (!vc || typeof vc !== 'object' || vc.speakerVerified !== true || !vc.text) continue;
      const vcSpeaker = vc.speaker === 'user' ? 'user' : resolveCanonicalPeerId(ledger, vc.speaker);
      if (vcSpeaker !== canonicalTarget) continue;
      const text = stripZeroWidth(vc.text).trim();
      if (!text) continue;
      const floor = vc.floor != null && Number.isFinite(Number(vc.floor)) ? Math.floor(Number(vc.floor)) : null;
      const key = `${vc.id || ''}::0`;
      allItems.push({
        obsId: vc.id || '',
        quoteIndex: 0,
        text: text.length > 90 ? `${text.slice(0, 88)}…` : text,
        fullText: text,
        floor,
        archived: false,
        isActiveAnchor: activeKeys.has(key),
      });
    }
  }

  // Backwards-compatible fallback for older saves
  if (allItems.length === 0) {
  for (const obs of Array.isArray(ledger.observations) ? ledger.observations : []) {
    if (!obs || typeof obs !== 'object' || obs.supersededBy) continue;
    if ((obs.frame || 'present') !== 'present') continue;
    if (obs.visibility && obs.visibility !== 'spoken') continue;
    const quotes = Array.isArray(obs.verifiedQuotes) ? obs.verifiedQuotes : [];
    for (let qIdx = 0; qIdx < quotes.length; qIdx++) {
      const q = quotes[qIdx];
      if (!q || typeof q !== 'object' || q.verified === false) continue;
      const resolvedSpk = resolveQuoteSpeakerPeerId(ledger, q, matchIndex);
      if (!resolvedSpk) continue;
      if (!matchNames.has(resolvedSpk.toLowerCase())) continue;
      const isDirectUser = canonicalTarget === 'user' && isDirectUserAuthoredQuote(q, matchIndex);
      const text = cleanAnchorDisplayText(q.text || '', {
        requirePairedQuotes: isDirectUser,
        allowUnclosedOpeningQuote: !isDirectUser,
      });
      if (!text) continue;

      const floor = Number.isFinite(Number(q.floor ?? obs.sourceFloor))
        ? Math.floor(Number(q.floor ?? obs.sourceFloor))
        : null;
      const key = `${obs.id || ''}::${qIdx}`;
      allItems.push({
        obsId: obs.id || '',
        quoteIndex: qIdx,
        text: text.length > 90 ? `${text.slice(0, 88)}…` : text,
        fullText: text,
        floor,
        archived: Boolean(obs.archived),
        isActiveAnchor: activeKeys.has(key),
      });
    }
  }
  }

  allItems.sort((a, b) => {
    if (a.isActiveAnchor !== b.isActiveAnchor) return a.isActiveAnchor ? -1 : 1;
    return (b.floor ?? -1) - (a.floor ?? -1);
  });
  return allItems;
}

/**
 * Compiles the volatile @D1 dynamic injection (<arc_ledger_dynamic>) consisting of:
 *   1. Header: worldState.sceneState + post-checkpoint observation deltas + MVU recent deltas
 *      (never counts against the anti-recitation briefing cap).
 *   2. Restrained Recall / Tension Briefing: Mode 1 (<= 4) or Mode 2/3 (<= 5), with inline
 *      epistemic warnings and anti-recitation playing instruction.
 *   3. Optional selective knownBy-gated raw-floor story excerpts (<recalled_raw_excerpts>).
 *
 * @param {object} params
 * @returns {{ text: string, tokenEstimate: number, deltaCount: number, briefingCount: number, rawExcerptCount: number, rawExcerptFloors: number[], consistencyWarningsCount: number }}
 */
export function compileDynamicInjection({
  ledger = {},
  latestUserText = '',
  currentChatLength,
  mode = 'pure_wide_prefix',
  subagentBriefing = null,
  mvuMirror = null,
  chat = null,
  options = {},
}: Record<string, any> = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  // Section 1: Header (Current Scene + Post-Checkpoint Delta + MVU Recent Deltas)
  const ss = safeLedger.worldState?.sceneState || {};
  const presentPeers = Array.isArray(ss.presentPeers) ? ss.presentPeers : [];
  const sceneParts = [];
  if (ss.storyTime) sceneParts.push(`时间:${ss.storyTime}`);
  if (ss.location) sceneParts.push(`地点:${ss.location}`);
  if (presentPeers.length > 0) sceneParts.push(`在场:${formatPeerList(safeLedger, presentPeers)}`);
  if (ss.atmosphere) sceneParts.push(`氛围:${ss.atmosphere}`);
  if (ss.ongoingActivity) sceneParts.push(`状态:${ss.ongoingActivity}`);

  const checkpointFloor = Number.isFinite(options?.checkpointFloor)
    ? options.checkpointFloor
    : (safeLedger.staticPrefixSnapshot?.checkpointFloor ?? safeLedger.lastArchivedFloor ?? -1);
  const dynamicMinFloor = Number.isFinite(options?.dynamicMinFloor)
    ? Math.floor(Number(options.dynamicMinFloor))
    : (checkpointFloor + 1);
  const maxPostCheckpointLines = Number.isFinite(options?.maxPostCheckpointLines)
    ? Math.max(1, Math.floor(Number(options.maxPostCheckpointLines)))
    : 40;

  const allPostCheckpointObs = (Array.isArray(safeLedger.observations) ? safeLedger.observations : [])
    .filter(obs => {
      if (!obs || obs.archived === true || obs.supersededBy || obs.sourceFloor == null || obs.sourceFloor < dynamicMinFloor) return false;
      return isRecordAuthorizedForCurrentScene(safeLedger, obs, { presentPeers });
    })
    .sort((a, b) => a.sourceFloor - b.sourceFloor);
  const postCheckpointObs = allPostCheckpointObs.length > maxPostCheckpointLines
    ? allPostCheckpointObs.slice(-maxPostCheckpointLines)
    : allPostCheckpointObs;

  const effectiveMvu = mvuMirror || safeLedger.mvuMirror;
  const mvuDeltas = Array.isArray(effectiveMvu?.recentDeltas) ? effectiveMvu.recentDeltas : [];

  const headerLines = [];
  if (sceneParts.length > 0) {
    headerLines.push(`- 当前场景：${sceneParts.join(' | ')}`);
  }
  for (const obs of postCheckpointObs) {
    const frameTag = obs.frame && obs.frame !== 'present' ? `|框架:${obs.frame}` : '';
    const knownSeg = obs.knownBy?.length ? ` [仅${formatPeerList(safeLedger, obs.knownBy)}知情]` : '';
    const rumorSeg = formatConflictRumorsSegment(safeLedger, obs.conflictRumors);
    headerLines.push(`- [快照后新增|#${obs.sourceFloor}楼${frameTag}] ${obs.fact || ''}${knownSeg}${rumorSeg}`);
  }
  if (mvuDeltas.length > 0) {
    const deltaStrings = mvuDeltas
      .map(d => (typeof d === 'string' ? d : (d?.formatted || (d?.path ? `${d.path}: ${d.before} -> ${d.after}` : ''))))
      .filter(Boolean);
    if (deltaStrings.length > 0) {
      headerLines.push(`- 近期数值变动：${deltaStrings.join('；')}`);
    }
  }

  // Section 2: Restrained Recall / Tension Briefing
  const currentFloor = Number.isFinite(options?.currentFloor)
    ? Math.floor(Number(options.currentFloor))
    : (Number.isFinite(currentChatLength) && currentChatLength > 0
      ? Math.floor(currentChatLength) - 1
      : (safeLedger.lastArchivedFloor ?? -1) + 1);

  const isDegradedSubagent = Boolean(
    subagentBriefing &&
    (subagentBriefing.status === 'timeout' ||
      subagentBriefing.status === 'parse_error' ||
      subagentBriefing.status === 'max_turns_exhausted'),
  );
  const useLocalBriefing =
    mode === 'pure_wide_prefix' ||
    (mode === 'hybrid_subagent' && (!subagentBriefing || isDegradedSubagent));
  const mode1QueryText = useLocalBriefing && Array.isArray(chat) && chat.length > 0
    ? buildContextualizedQuery({
      latestUserText,
      chat,
      ledger: safeLedger,
      presentPeers,
      includeHydeCues: true,
    }).text
    : latestUserText;
  const briefingLines = useLocalBriefing
    ? selectMode1BriefingItems({
      ledger: safeLedger,
      latestUserText: mode1QueryText,
      currentFloor,
      presentPeers,
      mutateHabitCooldown: Boolean(options?.mutateHabitCooldown),
    })
    : formatSubagentBriefingItems(subagentBriefing);

  // Section 3: Optional selective knownBy-gated raw-floor story recall
  let rawExcerpts = [];
  if (options?.enableRawFloorRecall !== false && Array.isArray(chat) && chat.length > 0) {
    rawExcerpts = selectRawFloorExcerpts({
      ledger: safeLedger,
      chat,
      latestUserText,
      presentPeers,
      recentWindow: options?.recentWindow ?? DEFAULT_RECENT_WINDOW,
      maxFloors: options?.rawRecallMaxFloors ?? 2,
      maxChars: options?.rawRecallMaxChars ?? 18000,
      minScore: options?.rawRecallMinScore ?? 0.85,
      cleanerOptions: options?.cleanerOptions,
      nativeRegex: options?.nativeRegex,
    });
  }

  if (options?.recordRecalls === true && rawExcerpts.length > 0) {
    const matchedObsIds = [
      ...new Set(
        rawExcerpts.flatMap(ex => (Array.isArray(ex?.matchedObsIds) ? ex.matchedObsIds : [])),
      ),
    ];
    if (matchedObsIds.length > 0) {
      recordObservationRecalls(safeLedger, matchedObsIds, currentFloor);
    }
  }

  const consistencyWarnings = options?.enableConsistencyLinter !== false
    ? runConsistencyLinter({
      ledger: safeLedger,
      latestUserText,
      currentFloor,
      maxWarnings: options?.consistencyMaxWarnings ?? 3,
    })
    : [];

function collectSpotlightPeers(ledger, presentPeers: any[] = [], latestUserText = '', chat = null, maxPeers = 6) {
  const seen = new Set<any>();
  const out = [];
  const add = pid => {
    if (!pid || pid === 'user' || seen.has(pid) || out.length >= maxPeers) return;
    const p = ledger?.peers?.[pid];
    if (!p || p.status === 'merged') return;
    seen.add(pid);
    out.push(pid);
  };
  for (const pid of presentPeers) add(pid);

  if (out.length < maxPeers) {
    const recentPieces = [String(latestUserText || '')];
    if (Array.isArray(chat) && chat.length > 0) {
      for (let i = Math.max(0, chat.length - 2); i < chat.length; i++) {
        const mes = String(chat[i]?.mes || '');
        if (mes) recentPieces.push(mes.slice(-600));
      }
    }
    const probe = recentPieces.join('\n').toLowerCase();
    if (probe.trim()) {
      const candidates = (Object.values(ledger?.peers || {}) as any[])
        .filter(p => p && p.id !== 'user' && p.status !== 'merged' && !seen.has(p.id))
        .sort((a, b) => ((a.tier === 'core' ? 0 : 1) - (b.tier === 'core' ? 0 : 1)) || ((b.lastSeenFloor ?? 0) - (a.lastSeenFloor ?? 0)));
      for (const p of candidates) {
        if (out.length >= maxPeers) break;
        const terms = [p.name, ...(Array.isArray(p.aliases) ? p.aliases.slice(0, 6) : [])]
          .map(t => String(t || '').trim())
          .filter(t => t.length >= 2);
        if (terms.some(t => probe.includes(t.toLowerCase()))) {
          add(p.id);
        }
      }
    }
  }
  return out;
}

function buildSpotlightPeerDossiers(ledger, spotlightPeerIds: any[] = [], { presentPeers, enableVoiceAnchors = true, maxVoiceAnchors = 2, maxUserVoiceAnchors = 5, userName = '', currentFloor = null, mvuSets = null }: Record<string, any> = {}) {
  const lines = [];
  const userPeer = ledger?.peers?.user;
  // Build once per scene, not once for every speaker.
  const voiceFloorIndex = enableVoiceAnchors !== false ? collectFloorObservationsForVisibility(ledger) : undefined;
  const userAnchors = enableVoiceAnchors !== false
    ? selectPeerVoiceAnchors(ledger, 'user', { maxQuotes: maxUserVoiceAnchors, userName, voiceFloorIndex })
    : [];
  if (userPeer || userAnchors.length > 0) {
    if (userPeer) {
      lines.push(formatActivePeerLine({ ...userPeer, name: userPeer.name || userName || '主角', tier: 'core' }, ledger, currentFloor));
    } else {
      lines.push(`- [主角] ${userName || '主角'}`);
    }
    if (userAnchors.length > 0) {
      const anchorText = userAnchors
        .map(a => `「${a.text}」${Number.isFinite(a.floor) ? `[#${a.floor}楼]` : ''}`)
        .join(' / ');
      lines.push(`  主角过往语态示例：${anchorText}`);
    }
    const userTableLines = collectPeerCustomTableLines(ledger, 'user', mvuSets || { exactSet: new Set<any>(), leafSet: new Set<any>() });
    for (const tl of userTableLines.slice(0, 4)) {
      lines.push(tl);
    }
  }

  if (!Array.isArray(spotlightPeerIds) || spotlightPeerIds.length === 0) return lines;
  const spotSet = new Set(['user', ...spotlightPeerIds]);
  const audience = resolvePresentNpcIds(ledger, presentPeers);
  for (const pid of spotlightPeerIds) {
    if (pid === 'user') continue;
    const p = ledger?.peers?.[pid];
    if (!p) continue;
    lines.push(formatActivePeerLine(p, ledger, currentFloor));
    if (enableVoiceAnchors !== false) {
      const anchors = selectPeerVoiceAnchors(ledger, pid, { maxQuotes: maxVoiceAnchors, userName, voiceFloorIndex });
      if (anchors.length > 0) {
        const anchorText = anchors
          .map(a => `「${a.text}」${Number.isFinite(a.floor) ? `[#${a.floor}楼]` : ''}`)
          .join(' / ');
        lines.push(`  原声锚点(语感参考)：${anchorText}`);
      }
    }
    const peerTableLines = collectPeerCustomTableLines(ledger, pid, mvuSets || { exactSet: new Set<any>(), leafSet: new Set<any>() });
    for (const tl of peerTableLines.slice(0, 4)) {
      lines.push(tl);
    }
    const rels = (Array.isArray(ledger?.relations) ? ledger.relations : [])
      .filter(r => r && ((r.fromId === pid && spotSet.has(r.toId)) || (r.toId === pid && r.fromId === 'user')));
    for (const rel of rels.slice(0, 4)) {
      const isIncoming = rel.fromId !== pid;
      lines.push(`  ${formatRelationLine(ledger, rel, { includeSharedHabits: false, surfaceOnly: isIncoming })}`);
    }
    const onStage = audience.includes(pid);
    const peerBeliefs = [];
    const seenBeliefs = new Set<any>();
    for (const obs of Array.isArray(ledger?.observations) ? ledger.observations : []) {
      if (!obs || obs.supersededBy || obs.frame === 'ooc') continue;
      const ov = obs.beliefOverrides && Object.prototype.hasOwnProperty.call(obs.beliefOverrides, pid)
        ? obs.beliefOverrides[pid]
        : null;
      const km = obs.knowledgeMeta && Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, pid)
        ? obs.knowledgeMeta[pid]
        : null;
      const content = typeof ov?.content === 'string' ? ov.content.trim() : '';
      if (content) {
        // A personal belief has its own audience, independent of the underlying fact.
        if (seenBeliefs.has(content)) continue;
        // Legacy unscoped role-play cues retain their subjective text only.
        if (obs.knowledgeScope || km || ov.updatedFloor != null || obs.visibility === 'inner_only') {
          if (!onStage || !audience.every(id => obs.beliefOverrides?.[id]?.content === content)) continue;
        } else if (audience.length && !onStage) continue;
        seenBeliefs.add(content);
        const status = ov?.status || 'believed';
        const prefix = status === 'doubted' ? '[存疑] ' : (status === 'denied' ? '[否认] ' : '');
        peerBeliefs.push(`${prefix}${content.slice(0, 100)}`);
      } else if (km && (km.stance === 'doubted' || km.stance === 'rejected') && obs.fact) {
        if (!onStage || !isRecordAuthorizedForCurrentScene(ledger, obs, { presentPeers })) continue;
        const factSnippet = String(obs.fact).trim().slice(0, 100);
        if (factSnippet && !seenBeliefs.has(factSnippet)) {
          seenBeliefs.add(factSnippet);
          const prefix = km.stance === 'rejected' ? '[拒绝相信] ' : '[怀疑自身所见/所闻] ';
          peerBeliefs.push(`${prefix}${factSnippet}`);
        }
      }
      if (peerBeliefs.length >= 4) break;
    }
    if (peerBeliefs.length > 0) {
      lines.push(`  当前主观认知：${peerBeliefs.join('；')}`);
    }
  }
  return lines;
}

  const spotlightMvuSets = buildMvuTrackedSets(safeLedger, { mvuMirror: effectiveMvu, mvuDedup: options?.mvuDedup });
  const spotlightPeerIds = collectSpotlightPeers(safeLedger, presentPeers, latestUserText, chat, options?.maxSpotlightPeers ?? 6);
  const spotlightLines = buildSpotlightPeerDossiers(safeLedger, spotlightPeerIds, {
    presentPeers,
    enableVoiceAnchors: options?.enableVoiceAnchors !== false,
    maxVoiceAnchors: options?.maxVoiceAnchors ?? 2,
    maxUserVoiceAnchors: options?.maxUserVoiceAnchors ?? 5,
    userName: options?.userName || '',
    currentFloor,
    mvuSets: spotlightMvuSets,
  });

  const sections = [];
  if (headerLines.length > 0) {
    sections.push(`【当前场景与近期增量】\n${headerLines.join('\n')}`);
  }
  if (spotlightLines.length > 0) {
    sections.push(`【在场与本轮焦点人物完整档案（展开）】\n（以下为截至第 #${Math.max(0, currentFloor)} 楼的最新演化状态：若外貌衣着、伤势、身份、心境或关系与开局角色卡/原世界书冲突，以本区为准；原世界书仅作基础性格、口癖与开局背景参考。）\n${spotlightLines.join('\n')}`);
  }
  if (consistencyWarnings.length > 0) {
    sections.push(`【防吃设定校验】\n${consistencyWarnings.map(w => `- ${w.message}`).join('\n')}`);
  }
  let antiSlopResult = null;
  if (options?.enableAntiSlop === true && Array.isArray(chat) && chat.length > 0) {
    const recentRowsForSlop = [];
    const startIdx = Math.max(0, chat.length - 12);
    for (let i = startIdx; i < chat.length; i++) {
      const m = chat[i];
      if (!m || m.is_user || (m.is_system === true && m.extra?.foxfolioAutoHidden !== true)) continue;
      const rawText = String(m.mes ?? (Array.isArray(m.swipes) ? m.swipes[m.swipe_id ?? 0] : '') ?? '');
      const cleaned = cleanFloorText(rawText, {
        ...(options?.cleanerOptions || {}),
        isUser: false,
        nativeRegex: options?.nativeRegex || null,
      });
      recentRowsForSlop.push({ floor: i, isUser: false, text: cleaned.text });
    }
    antiSlopResult = detectRecentRepetition(recentRowsForSlop);
    if (antiSlopResult.detected && antiSlopResult.positiveHint) {
      sections.push(antiSlopResult.positiveHint);
    }
  }

  if (briefingLines.length > 0) {
    sections.push(`【克制情绪与伏笔简报】\n（${ANTI_RECITATION_INSTRUCTION}）\n${briefingLines.join('\n')}`);
  }
  if (rawExcerpts.length > 0) {
    const FRAME_LABEL = { dream: '梦境·非现世', hypothetical: '假设·非现世', flashback: '回忆闪回' };
    const excerptBlocks = rawExcerpts.map(ex => {
      const frameTag = ex.frame && ex.frame !== 'present' && FRAME_LABEL[ex.frame]
        ? ` [${FRAME_LABEL[ex.frame]}]`
        : '';
      const header = ex.epistemicWarning
        ? `[第${ex.floor}楼 · ${ex.speaker}]${frameTag} (${ex.epistemicWarning})`
        : `[第${ex.floor}楼 · ${ex.speaker}]${frameTag}`;
      return `${header}\n${ex.text}`;
    });
    sections.push(`【精准回捞旧楼原文】\n<recalled_raw_excerpts>\n${excerptBlocks.join('\n\n')}\n</recalled_raw_excerpts>`);
  }

  const text = sections.length > 0
    ? `<arc_ledger_dynamic>\n${sections.join('\n\n')}\n</arc_ledger_dynamic>`
    : '';

  return {
    text,
    tokenEstimate: estimateTokens(text),
    deltaCount: postCheckpointObs.length,
    briefingCount: briefingLines.length,
    rawExcerptCount: rawExcerpts.length,
    rawExcerptFloors: rawExcerpts.map(ex => ex.floor),
    consistencyWarningsCount: consistencyWarnings.length,
  };
}
