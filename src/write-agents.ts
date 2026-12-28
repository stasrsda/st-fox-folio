/**
 * ArcLedger v2 Async Observer & Restrained Dialectic Reflector
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Enforces:
 * - Review Focus #3a: Quote verification against cleaned floor text, strict
 *   non-present (dream/flashback/hypothetical/ooc) guard on worldState/customTables,
 *   and safety-refusal/empty-output isolation via detectSafetyRefusal before JSON parsing.
 * - Review Focus #3b: Strict per-peer input isolation via buildPerPeerVisibleInput,
 *   restrained `no_new_anomaly` path without synthetic drama, anti-purple-prose prompt,
 *   and non-destructive Epoch compaction (archived: true, never deleted).
 * - Pre-flight Ruling 3: Optional duck-typed decisionRouter.auditWriteDraft hook.
 * - Pre-flight Ruling 5: returnRawChoice: true on all callSecondaryLLM calls so
 *   detectSafetyRefusal runs before parseRobustJson.
 */

import { resolveChatMessageRawText, stripInnerOnlyBlocksFromText } from './block-classifier.js';
import { cleanChatRange } from './regex-cleaner.js';
import {
  annotateMessagesForExtraction,
  verifyAndResolveQuotes,
  computeFingerprint,
  normalizeTextForCompare,
} from './message-key.js';
import { estimateTokens, hybridLocalRetrieveObservations } from './local-search.js';
import {
  ingestFloorVoiceQuotes,
  selectPendingVoiceBatch,
  applyVoiceAttributionResults,
} from './voice-corpus.js';
import {
  projectObservationForPeer,
  isCanonicalOverrideVisibleToPeer,
  isEpochVisibleToPeer,
  canPeerReadRecord,
} from './epistemic-policy.js';
import { DEFAULT_CUSTOM_TABLE_UPDATE_RULE } from './schema-bootstrap.js';
import {
  callSecondaryLLM,
  parseRobustJson,
  detectSafetyRefusal,
  assertNotTruncated,
  FOXFOLIO_ENVELOPE_RULE,
} from './llm-agents.js';
import {
  applyObserverDelta,
  applyReflectorUpdate,
  applyEpochCompaction,
  applyPeerLifecycleTransitions,
  consolidateRedundantObservations,
} from './ledger-store.js';

const VALID_FRAMES = new Set(['present', 'flashback', 'dream', 'hypothetical', 'ooc']);
const NON_PRESENT_FRAMES = new Set(['flashback', 'dream', 'hypothetical', 'ooc']);
const DEFAULT_OBSERVER_BATCH_SIZE = 10;
const DEFAULT_STATIC_BUDGET_TOKENS = 18000;
const DEFAULT_EPOCH_TRIGGER_RATIO = 0.55;

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for non-structured-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function isSessionTokenStale(ledger, expectedSessionToken) {
  return Boolean(
    expectedSessionToken !== undefined &&
    expectedSessionToken !== null &&
    ledger?.sessionToken &&
    expectedSessionToken !== ledger.sessionToken,
  );
}

function resolveCanonicalPeerId(ledger, peerId) {
  if (!peerId || typeof peerId !== 'string') return peerId;
  let cur = peerId;
  const visited = new Set<any>();
  while (ledger?.peers?.[cur]?.status === 'merged' && ledger.peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = ledger.peers[cur].mergedInto;
  }
  return cur;
}

function isSafetyOrEmptyChoice(rawChoice) {
  const content = typeof rawChoice?.content === 'string' ? rawChoice.content : '';
  const toolCalls = Array.isArray(rawChoice?.toolCalls) ? rawChoice.toolCalls : [];
  const trimmed = content.trim();

  if (!trimmed && toolCalls.length === 0) {
    return { blocked: true, reason: 'empty_output' };
  }

  const refusal = detectSafetyRefusal(content);
  if (refusal?.refused) {
    return { blocked: true, reason: refusal.matchedPattern || 'safety_refusal' };
  }

  if (
    rawChoice?.finishReason === 'content_filter' &&
    !trimmed.startsWith('{') &&
    !/^```(?:json)?\s*\{/i.test(trimmed)
  ) {
    return { blocked: true, reason: 'content_filter' };
  }

  return { blocked: false };
}

async function invokeAuditedLLM({
  role,
  systemPrompt,
  userPrompt,
  apiConfig,
  signal,
  expectedSessionToken,
  ledger,
}: Record<string, any>) {
  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { stale: true };
  }

  let rawChoice;
  try {
    rawChoice = await callSecondaryLLM({
      role,
      systemPrompt,
      userPrompt,
      apiConfig,
      signal,
      returnRawChoice: true,
      raceGuard: () => !isSessionTokenStale(ledger, expectedSessionToken),
    });
  } catch (err) {
    if (err?.message === 'RACE_GUARD_ABORTED' || isSessionTokenStale(ledger, expectedSessionToken)) {
      return { stale: true };
    }
    throw err;
  }

  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { stale: true };
  }

  assertNotTruncated(rawChoice, role);

  const safetyCheck = isSafetyOrEmptyChoice(rawChoice);
  if (safetyCheck.blocked) {
    return { skippedBySafety: true, reason: safetyCheck.reason };
  }

  const parsed = parseRobustJson(rawChoice.content);
  return { parsed, rawChoice };
}

function verifyObservationQuotes(obs, floorItem, floorSentenceMap, perFloorItemsByUid) {
  const verifiedQuotes = [];
  const seenKeys = new Set<any>();

  const pushUniqueQuote = (q) => {
    const norm = normalizeTextForCompare(q.text);
    if (!norm) return;
    const key = `${q.verified ? '1' : '0'}::${norm}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    verifiedQuotes.push(q);
  };

  if (Array.isArray(obs?.quotes)) {
    for (const entry of obs.quotes) {
      if (entry == null) continue;
      const entrySpeaker = typeof entry === 'object' ? String(entry.speaker || entry.peerId || entry.peer_id || '').trim() : '';
      const entryRef = typeof entry === 'object' ? String(entry.ref || entry.sentenceRef || entry.sentence || '').trim() : '';
      const entryText = typeof entry === 'string' ? entry : String(entry?.text ?? '');
      const isSentenceRef = Boolean(entryRef) || (typeof entry === 'string' && (
        floorSentenceMap?.has(entry.trim()) ||
        /^M\d+\.S\d+(?:-(?:M\d+\.)?S\d+)?$/.test(entry.trim())
      ));
      const quoteProbe = entryRef
        ? entryRef
        : ((typeof entry === 'string' && !isSentenceRef) ? { text: entry } : entry);
      const res = verifyAndResolveQuotes([quoteProbe], floorSentenceMap, perFloorItemsByUid);
      if (res.verifiedQuotes.length > 0) {
        for (const vq of res.verifiedQuotes) {
          pushUniqueQuote({
            speaker: entrySpeaker || vq.speaker || floorItem.speaker,
            text: vq.text,
            floor: floorItem.floor,
            verified: true,
            via: vq.via,
          });
        }
      } else if (entryText.trim()) {
        pushUniqueQuote({
          speaker: entrySpeaker || floorItem.speaker,
          text: entryText.trim(),
          floor: floorItem.floor,
          verified: false,
          via: 'unverified',
        });
      }
    }
  }

  const rawRefs = Array.isArray(obs?.quoteRefs)
    ? obs.quoteRefs
    : (Array.isArray(obs?.quote_refs) ? obs.quote_refs : []);

  if (rawRefs.length > 0) {
    for (const refItem of rawRefs) {
      if (refItem == null) continue;
      const isObj = typeof refItem === 'object' && !Array.isArray(refItem);
      const refToken = isObj
        ? String(refItem.ref || refItem.id || refItem.sentenceRef || refItem.sentence || '').trim()
        : String(refItem).trim();
      const refSpeaker = isObj
        ? String(refItem.speaker || refItem.peerId || refItem.peer_id || '').trim()
        : '';
      if (!refToken) continue;
      const refRes = verifyAndResolveQuotes([refToken], floorSentenceMap, perFloorItemsByUid);
      for (const vq of refRes.verifiedQuotes) {
        pushUniqueQuote({
          speaker: refSpeaker || vq.speaker || floorItem.speaker,
          text: vq.text,
          floor: floorItem.floor,
          verified: true,
          via: vq.via,
        });
      }
    }
  }

  return verifiedQuotes;
}

function normalizeFrame(rawFrame, fallback = 'present') {
  if (typeof rawFrame === 'string') {
    const trimmed = rawFrame.trim().toLowerCase();
    if (VALID_FRAMES.has(trimmed)) return trimmed;
  }
  return fallback;
}

function enforceNonPresentGuard(draft) {
  const rawObs = Array.isArray(draft.observations) ? draft.observations : [];
  const draftNonPresent = NON_PRESENT_FRAMES.has(draft.frame);
  const allObsNonPresent = rawObs.length > 0 && rawObs.every(o => NON_PRESENT_FRAMES.has(o.frame));
  if (draftNonPresent || allObsNonPresent) {
    delete draft.worldUpdates;
    delete draft.customTableOps;
    delete draft.supersedes;
    delete draft.resolvesBeliefs;
    delete draft.knowledgeTransfers;
  }
  return draft;
}

function normalizeFloorDraft(rawDelta, floorItem, floorSentenceMap, perFloorItemsByUid) {
  const safe = rawDelta && typeof rawDelta === 'object' ? rawDelta : {};
  const frame = normalizeFrame(safe.frame, 'present');

  const rawObs = Array.isArray(safe.observations)
    ? safe.observations
    : (Array.isArray(safe.observations_add) ? safe.observations_add : []);

  const seenFloorFacts = new Set<any>();
  const observations = [];
  for (const o of rawObs) {
    if (!o || typeof o !== 'object') continue;
    const obsFrame = normalizeFrame(o.frame, frame);
    const verifiedQuotes = verifyObservationQuotes(o, floorItem, floorSentenceMap, perFloorItemsByUid);
    let factText = String(o.fact ?? o.summary ?? o.content ?? o.description ?? o.text ?? '').trim();
    if (!factText && verifiedQuotes.length > 0) {
      factText = verifiedQuotes[0].text.slice(0, 120).trim();
    }
    if (!factText) continue;
    const dedupKey = normalizeTextForCompare(factText);
    if (dedupKey && seenFloorFacts.has(dedupKey)) continue;
    if (dedupKey) seenFloorFacts.add(dedupKey);
    observations.push({
      ...o,
      fact: factText,
      frame: obsFrame,
      knownBy: Array.isArray(o.knownBy) ? [...o.knownBy] : ['user'],
      verifiedQuotes,
    });
  }

  const draft: Record<string, any> = {
    frame,
    peerSignals: Array.isArray(safe.peerSignals)
      ? deepClone(safe.peerSignals)
      : (Array.isArray(safe.peer_signals) ? deepClone(safe.peer_signals) : []),
    observations,
    relations: Array.isArray(safe.relations) ? deepClone(safe.relations) : [],
    threads: Array.isArray(safe.threads)
      ? deepClone(safe.threads)
      : (Array.isArray(safe.threadsUpsert) ? deepClone(safe.threadsUpsert) : []),
  };

  if (safe.worldUpdates || safe.world_updates) {
    draft.worldUpdates = deepClone(safe.worldUpdates || safe.world_updates);
  }
  if (safe.customTableOps || safe.custom_table_ops) {
    draft.customTableOps = deepClone(safe.customTableOps || safe.custom_table_ops);
  }
  if (safe.supersedes !== undefined) {
    draft.supersedes = deepClone(safe.supersedes);
  }
  if (safe.resolvesBeliefs !== undefined) {
    draft.resolvesBeliefs = deepClone(safe.resolvesBeliefs);
  }
  if (Array.isArray(safe.knowledgeTransfers)) {
    draft.knowledgeTransfers = deepClone(safe.knowledgeTransfers);
  }

  return enforceNonPresentGuard(draft);
}

async function consultDecisionRouter({
  decisionRouter,
  floorText,
  draft,
  presentPeers,
  isBackfill,
  signal,
}: Record<string, any>) {
  if (
    !decisionRouter ||
    typeof decisionRouter.isEnabled !== 'function' ||
    !decisionRouter.isEnabled() ||
    typeof decisionRouter.auditWriteDraft !== 'function'
  ) {
    return { proceed: true, draft };
  }

  const auditRes = await decisionRouter.auditWriteDraft({
    floorText,
    draft: deepClone(draft),
    presentPeers: Array.isArray(presentPeers) ? [...presentPeers] : [],
    isBackfill: Boolean(isBackfill),
    signal,
  });

  if (!auditRes || auditRes.fallback === true) {
    return { proceed: true, draft };
  }

  if (auditRes.ok === false) {
    return {
      proceed: false,
      rejectReason: auditRes.rejectReason || 'rejected_by_decision_router',
    };
  }

  const audited = deepClone(draft);
  if (typeof auditRes.frame === 'string' && VALID_FRAMES.has(auditRes.frame.trim().toLowerCase())) {
    const overrideFrame = auditRes.frame.trim().toLowerCase();
    audited.frame = overrideFrame;
    for (const obs of audited.observations || []) {
      obs.frame = overrideFrame;
    }
  }

  if (auditRes.knownByOverrides && typeof auditRes.knownByOverrides === 'object') {
    for (const obs of audited.observations || []) {
      if (obs.id && Array.isArray(auditRes.knownByOverrides[obs.id])) {
        obs.knownBy = [...auditRes.knownByOverrides[obs.id]];
      }
    }
  }

  return { proceed: true, draft: enforceNonPresentGuard(audited) };
}

export function buildObserverSystemPrompt(isMultiFloor = true, { progressClocksEnabled = false, hasPendingVoice = false }: Record<string, any> = {}) {
  const lines = [
    '你是角色扮演记忆系统的「异步观察员 (Observer)」。请严格基于给定的已清洗楼层文本提取客观事实增量，仅输出合法 JSON，严禁输出文学描写、抒情套话或多余解释。',
    '核心规则：',
    '1. 严格忠于原文、严禁臆测脑补：所有 fact 必须能在给定楼层原文中找到明确依据，不得凭空推测或脑补未发生的细节；涉及关键暗号、精确数字、地名、物件名或核心约定时，请直接把精确词保留在 fact 中（日常事件无需输出 quoteRefs，角色原声台词由系统独立提取）。',
    '2. 严格区分叙述框架 frame：present（当前主线现实）、dream（梦境）、flashback（回忆/闪回）、hypothetical（假设/推演）、ooc（场外）。非 present 楼层严禁输出 worldUpdates 或 customTableOps。',
    '3. 严格标注信息边界 visibility（spoken | private_to_subset | inner_only）、可选 knowledgeScope（public_world | scene_witnessed | subset_private | inner_only）与 knownBy（确切知晓该事实的角色 ID 列表，含 "user"）。spoken 仅表示说出口，不等于全世界公开——局部场景发生的事请标 knowledgeScope: "scene_witnessed"，严禁将未证实谣言直接写成世界真相（须记为「某人传出某种说法」）。【公开/私密拆分】若同一楼既有公开言行又有私密意图、暗中动作或内心独白，必须拆成两条独立 observation（公开的标 spoken，私密/内心标 private_to_subset 或 inner_only），严禁混在同一条里共用 knownBy。若未在 knownBy 中的角色对该事实持有误信/传闻/推断，请填写可选字段 beliefOverrides（{ "<peerId>": { "content": "该角色误以为/听到的版本", "sourceType": "rumor_false|hearsay|inferred|distorted" } }）；若已获真相的知情角色另听闻冲突传闻，请填写可选字段 conflictRumors（{ "<peerId>": [{ "content": "冲突传闻内容", "sourceType": "hearsay|rumor_false" }] }）。【回头更新旧档与知识传播】请对照输入中的 relatedExistingObservations：若本楼新事实推翻/更新了某条旧观察，必须用其精确 id 填写 supersedesObsIds（["obs_旧ID"]）；若某角色此前的误信/假传闻在本楼被澄清，填写 resolvesBeliefs（[{ "obsId": "obs_旧ID", "peerIds": ["peer_id"] }]）；若本楼发生明确转述、信使通报或刻意欺骗，可输出 knowledgeTransfers（[{ "obsId": "obs_旧ID", "toPeerIds": ["peer_id"], "fromPeerId": "发言人ID", "mode": "truth|distorted|deception", "distortedContent": "失真/欺骗版本", "stance": "accepted|doubted|rejected", "evidenceObsIds": ["本楼转述事件ID"] }]）。转述证据须为本楼现实事件，发言人和接收者均在该证据的 knownBy 中。',
    '4. 档案白话硬规范：fact、心境、态度、心结必须用平实客观的史官/档案短语，只记录具体言行、筹码与立场（例：「因账目亏空戒备，暂观望」「当面答应协作，要求三日后立字据」）。',
    '5. observations[] 每项必填字段：{ "id": "obs_<楼层>_<序号>", "category": "event|conflict|promise|secret|state", "frame": "present", "visibility": "spoken|private_to_subset|inner_only", "knownBy": ["user", ...], "fact": "必填，一句完整客观事实摘要（严禁留空或改用其他字段名）" }；可选字段："salience": 0.0~1.0（情感/剧情冲击度，日常 0.2~0.4，里程碑 0.85~1.0）、"causedBy": ["obs_源头ID"]、"supersedesObsIds": ["obs_旧ID"]。短用户消息（1~2句）最多提炼 1 条观察。peerSignals[] 每项用 "id"（复用 knownPeers 或 "user"）、"name"、可选 "role" / "status"（active|dormant|deceased）/ "currentLocationId" / "currentMindset" / "goals"（最多2条核心诉求）/ "redLines"（最多2条不可退让底线）/ "appearance"（仅在初见缺外貌或换装受伤演变时输出，无变化省略）。relations[] 每项用 { "fromId", "toId", "label", "surfaceAttitude", "innerAttitude" }；threads[] 每项用 { "id", "type": "plot|promise|mystery", "title", "detail", "status": "open|armed|resolved|dropped", "involvedPeers": [], "knownBy": [] }——【事件状态机铁律】必须先核对输入中的 activeThreads：① 若本楼推进、解决、收尾或作废了已有线程，必须复用其精确 id 更新 detail 或把 status 改为 "resolved"/"dropped"，严禁换新 id 另起重复条；② 仅对尚未完结的悬念/约定/持续任务新建 open 线程，本楼已尘埃落定的过去事件只记入 observations，不要建 open 线程。customTableOps[] 每项用 { "op": "upsert|delete", "tableId", "row": { ... } }。剧情中新出现且有正式姓名/明确身份的人物可收录（默认 tier: "transient"），无名龙套不建档。',
    '6. 世界演化与建表规范：worldUpdates 可包含 sceneState（{ "storyTime", "location", "presentPeers": [], "atmosphere", "ongoingActivity" }）、locations、factions、items（优先复用 knownLocations / knownFactions / knownItems 中的已有 id，状态变更如损毁/遗失/解散请填 status）以及 canonicalOverrides[]（仅不可逆重大既定现实变化：{ "subject", "category": "death|faction|location|status|rule", "summary" }）。更新 customTableOps 时遵循 customTableSchemas 的 updateRule 与 columns[].key，复用 existingKeys，未变列省略。涉及 "user" 的 relations 务必填写简短明确的身份关系标签 "label"。',
  ];
  if (progressClocksEnabled) {
    lines.push('7. 离线势力进度钟（已开启）：worldUpdates.clockUpdates[] 可根据本批次的时间跨度与局势演变，推进/回退已有 activeClocks 或新建关键暗线时钟：{ "id": "已有ID或留空新建", "name": "暗线名", "owner": "关联势力", "delta": 1, "max": 6, "triggerEffect": "满格后果", "status": "active|paused|cancelled", "note": "推进/变化原因" }。仅在时间明显流逝或相关局势推进时才变动，无进展则不输出。');
  }
  if (hasPendingVoice) {
    lines.push('【待审语料顺风车归属】输入中的 pendingVoiceQuotes 是若干带上下文的模糊对话台词，请在 JSON 根级顺手附带 "voiceAttributions": { "vq_ID": "实际说话人peer_id或user或DROP" }（若该句是旁白/心理独白/念信/OOC则标 "DROP"）。');
  }
  lines.push(
    isMultiFloor
      ? `${progressClocksEnabled ? 8 : 7}. 本次为多楼层批量提取，请按 { "floors": [ { "floor": 楼层号, "frame": "...", "peerSignals": [], "observations": [], "relations": [], "threads": [], "worldUpdates": {}, "customTableOps": [] } ] } 格式输出，且必须覆盖输入 floors 中的每一楼。`
      : `${progressClocksEnabled ? 8 : 7}. 本次为单楼层提取，请按 { "frame": "...", "peerSignals": [], "observations": [], "relations": [], "threads": [], "worldUpdates": {}, "customTableOps": [] } 格式输出。`,
  );
  lines.push(`${progressClocksEnabled ? 9 : 8}. ${FOXFOLIO_ENVELOPE_RULE}`);
  return lines.join('\n');
}

function selectRelevantWorldbookEntriesForBatch(worldInfoEntries, annotatedText, ledger, maxChars = 48000) {
  if (!Array.isArray(worldInfoEntries) || worldInfoEntries.length === 0) return '';
  const textLower = String(annotatedText || '').toLowerCase();
  const presentPeerTerms = new Set<any>();
  const presentIds = Array.isArray(ledger?.worldState?.sceneState?.presentPeers)
    ? ledger.worldState.sceneState.presentPeers
    : [];
  for (const pid of presentIds) {
    const p = ledger?.peers?.[pid];
    if (!p) continue;
    if (p.name && p.name.length >= 2) presentPeerTerms.add(p.name.toLowerCase());
    for (const a of p.aliases || []) {
      if (typeof a === 'string' && a.trim().length >= 2) presentPeerTerms.add(a.trim().toLowerCase());
    }
  }

  const matched = [];
  for (const entry of worldInfoEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.disable === true || entry.enabled === false) continue;
    const rawKeys = Array.isArray(entry.key) ? entry.key : (Array.isArray(entry.keys) ? entry.keys : []);
    const cleanKeys = rawKeys.map(k => String(k || '').trim()).filter(Boolean);
    const title = String(entry.comment || entry.title || '').trim();
    const body = String(entry.content || entry.entry || '').trim();
    if (!body) continue;
    if (/\[mvu_update\]|<script\b/i.test(title) || (/JSONPatch/i.test(body) && /UpdateVariable/i.test(body))) {
      continue;
    }

    const baseTitle = title.replace(/_(?:SFW|NSFW)$/i, '').trim();
    const probeTerms = [
      ...cleanKeys.filter(k => k.length >= 2),
      ...(baseTitle.length >= 2 ? [baseTitle] : []),
    ];
    if (probeTerms.length === 0) continue;

    const hitInText = probeTerms.some(t => textLower.includes(t.toLowerCase()));
    const hitPresent = !hitInText && probeTerms.some(t => presentPeerTerms.has(t.toLowerCase()));
    if (!hitInText && !hitPresent) continue;

    const keyTag = cleanKeys.length > 0 ? ` (keys: ${cleanKeys.join(', ')})` : '';
    const formatted = title ? `[${title}]${keyTag}\n${body}` : body;
    matched.push({ formatted, priority: hitInText ? 1 : 0 });
  }

  if (matched.length === 0) return '';
  matched.sort((a, b) => b.priority - a.priority);

  const parts = [];
  let total = 0;
  const sep = '\n---\n';
  for (const m of matched) {
    const needSep = parts.length > 0 ? sep.length : 0;
    const rem = maxChars - total - needSep;
    if (rem <= 0) break;
    if (m.formatted.length <= rem) {
      parts.push(m.formatted);
      total += needSep + m.formatted.length;
    } else {
      parts.push(m.formatted.slice(0, rem));
      break;
    }
  }
  return parts.join(sep);
}

const MAX_OBSERVER_KNOWN_PEERS = 40;

function buildObserverUserPrompt({ ledger, batchItems, annotatedText, mvuDeltasByFloor, worldInfoEntries = [], progressClocksEnabled = false, pendingVoiceQuotes = [] }: Record<string, any>) {
  const presentSet = new Set(
    Array.isArray(ledger?.worldState?.sceneState?.presentPeers)
      ? ledger.worldState.sceneState.presentPeers
      : [],
  );
  const textLower = String(annotatedText || '').toLowerCase();
  const userRelLabelByPeer = new Map<any, any>();
  for (const r of Array.isArray(ledger?.relations) ? ledger.relations : []) {
    if (!r || typeof r !== 'object') continue;
    const trimmedLabel = typeof r.label === 'string' ? r.label.trim() : '';
    if (!trimmedLabel) continue;
    if (r.toId === 'user' && r.fromId && r.fromId !== 'user') {
      userRelLabelByPeer.set(r.fromId, trimmedLabel);
    } else if (r.fromId === 'user' && r.toId && r.toId !== 'user' && !userRelLabelByPeer.has(r.toId)) {
      userRelLabelByPeer.set(r.toId, trimmedLabel);
    }
  }

  const allActivePeers = (Object.values(ledger?.peers || {}) as any[])
    .filter(p => p && p.status !== 'merged');

  const scorePeerPriority = (p) => {
    if (presentSet.has(p.id)) return 0;
    const terms = [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])]
      .map(t => String(t || '').trim().toLowerCase())
      .filter(t => t.length >= 2 || /^[\u4e00-\u9fa5]$/.test(t));
    if (textLower && terms.some(t => textLower.includes(t))) return 1;
    if (p.status === 'dormant' || p.status === 'deceased') return 5;
    if (p.tier === 'core') return 2;
    if (p.tier === 'recurring') return 3;
    return 4;
  };

  const prioritizedPeers = allActivePeers
    .map(p => ({ p, rank: scorePeerPriority(p), floor: Number.isFinite(p.lastSeenFloor) ? p.lastSeenFloor : -1 }))
    .sort((a, b) => (a.rank - b.rank) || (b.floor - a.floor))
    .slice(0, MAX_OBSERVER_KNOWN_PEERS)
    .map(({ p }: Record<string, any>) => {
      const roleStr = typeof p.role === 'string' ? p.role.trim() : '';
      const relLabel = userRelLabelByPeer.get(p.id) || '';
      return {
        id: p.id,
        name: p.name,
        aliases: p.aliases || [],
        tier: p.tier,
        ...(p.status && p.status !== 'active' ? { status: p.status } : {}),
        ...(roleStr ? { role: roleStr } : {}),
        ...(relLabel ? { userRelLabel: relLabel } : {}),
        hasAppearance: Boolean(p.appearance && String(p.appearance).trim()),
      };
    });

  const knownPeers = prioritizedPeers;

  const batchTextLower = batchItems.map(b => String(b?.rawText || '')).join('\n').toLowerCase();
  const sortByMentionAndRecency = (list, getTerms) => [...list].sort((a, b) => {
    const aHit = getTerms(a).some(t => t.length >= 2 && batchTextLower.includes(t.toLowerCase())) ? 1 : 0;
    const bHit = getTerms(b).some(t => t.length >= 2 && batchTextLower.includes(t.toLowerCase())) ? 1 : 0;
    if (aHit !== bHit) return bHit - aHit;
    return (b?.updatedFloor ?? b?.sourceFloor ?? -1) - (a?.updatedFloor ?? a?.sourceFloor ?? -1);
  });

  const customTableSchemas = (Object.values(ledger?.customTables || {}) as any[])
    .filter(t => t?.schema)
    .map(t => {
      const pkKey = t.schema.primaryKey;
      const sortedRows = sortByMentionAndRecency(
        Array.isArray(t.rows) ? t.rows : [],
        row => [String(row?.[pkKey] ?? ''), String(row?.name ?? '')].filter(Boolean),
      );
      const existingKeys = sortedRows
        .slice(0, 40)
        .map(row => {
          if (!row || typeof row !== 'object') return null;
          const pkVal = row[pkKey];
          if (pkVal === undefined || pkVal === null || pkVal === '') return null;
          const displayName = pkKey !== 'name' && row.name ? `${pkVal}(${row.name})` : String(pkVal);
          return displayName;
        })
        .filter(Boolean);
      return {
        tableId: t.schema.tableId,
        name: t.schema.name,
        ...(t.schema.description ? { description: t.schema.description } : {}),
        primaryKey: pkKey,
        updateRule: String(t.schema.updateRule || '').trim() || DEFAULT_CUSTOM_TABLE_UPDATE_RULE,
        columns: (t.schema.columns || []).map(c => ({
          key: c.key,
          ...(c.label && c.label !== c.key ? { label: c.label } : {}),
          ...(c.type && c.type !== 'string' ? { type: c.type } : {}),
        })),
        ...(existingKeys.length > 0 ? { existingKeys } : {}),
      };
    });

  const disabledBuiltins = new Set(
    (Array.isArray(ledger?.disabledBuiltins) ? ledger.disabledBuiltins : [])
      .map(s => String(s || '').trim().toLowerCase()),
  );
  const ws = ledger?.worldState || {};
  const knownLocations = !disabledBuiltins.has('locations') && Array.isArray(ws.locations)
    ? sortByMentionAndRecency(ws.locations.filter(e => e && (e.id || e.name)), e => [e.name, e.id].filter(Boolean))
      .slice(0, 30)
      .map(e => ({
        id: e.id || e.name,
        name: e.name || e.id,
        ...(e.status ? { status: e.status } : {}),
      }))
    : [];
  const knownFactions = !disabledBuiltins.has('factions') && Array.isArray(ws.factions)
    ? sortByMentionAndRecency(ws.factions.filter(e => e && (e.id || e.name)), e => [e.name, e.id].filter(Boolean))
      .slice(0, 30)
      .map(e => ({
        id: e.id || e.name,
        name: e.name || e.id,
        ...(e.stance ? { stance: e.stance } : {}),
        ...(e.status ? { status: e.status } : {}),
      }))
    : [];
  const knownItems = !disabledBuiltins.has('items') && Array.isArray(ws.items)
    ? sortByMentionAndRecency(ws.items.filter(e => e && (e.id || e.name)), e => [e.name, e.id].filter(Boolean))
      .slice(0, 30)
      .map(e => ({
        id: e.id || e.name,
        name: e.name || e.id,
        ...(e.owner ? { owner: e.owner } : {}),
        ...(e.status ? { status: e.status } : {}),
      }))
    : [];

  const mvuContext: Record<string, any> = {};
  const extractedStructuredBlocksByFloor: Record<string, any> = {};
  for (const item of batchItems) {
    if (mvuDeltasByFloor) {
      const delta = mvuDeltasByFloor instanceof Map
        ? mvuDeltasByFloor.get(item.floor)
        : mvuDeltasByFloor[item.floor];
      if (delta !== undefined) mvuContext[item.floor] = delta;
    }
    if (item?.extractedBlocks) {
      extractedStructuredBlocksByFloor[item.floor] = item.extractedBlocks;
    }
  }

  const matchedWorldbookEntries = selectRelevantWorldbookEntriesForBatch(worldInfoEntries, annotatedText, ledger);
  const existingCanonicalOverrides = (ledger?.worldState?.canonicalOverrides || [])
    .filter(o => o && o.active !== false)
    .slice(-15)
    .map(o => ({ id: o.id, subject: o.subject, category: o.category, summary: o.summary }));
  const activeClocks = progressClocksEnabled
    ? (ledger?.worldState?.clocks || [])
      .filter(c => c && (c.status === 'active' || c.status === 'paused'))
      .map(c => ({ id: c.id, name: c.name, owner: c.owner, current: c.current, max: c.max, status: c.status, triggerEffect: c.triggerEffect }))
    : [];

  // A-MEM write-time memory evolution: 0ms local lookup of related active observations
  // so Observer can accurately emit supersedesObsIds and resolvesBeliefs with exact IDs.
  const relatedExistingObservations = [];
  const seenRelatedIds = new Set<any>();
  const pushRelatedObs = obs => {
    if (!obs || !obs.id || obs.supersededBy || seenRelatedIds.has(obs.id) || relatedExistingObservations.length >= 6) return;
    seenRelatedIds.add(obs.id);
    const bo = obs.beliefOverrides && typeof obs.beliefOverrides === 'object' && Object.keys(obs.beliefOverrides).length > 0
      ? Object.fromEntries((Object.entries(obs.beliefOverrides) as [string, any][]).map(([k, v]) => [k, String(v?.content || '').slice(0, 60)]))
      : null;
    relatedExistingObservations.push({
      id: obs.id,
      floor: obs.sourceFloor ?? null,
      fact: String(obs.fact || '').slice(0, 120),
      knownBy: Array.isArray(obs.knownBy) ? obs.knownBy : [],
      ...(bo ? { beliefOverrides: bo } : {}),
    });
  };
  if (Array.isArray(ledger?.observations) && ledger.observations.length > 0 && annotatedText) {
    try {
      const hits = hybridLocalRetrieveObservations(annotatedText.slice(0, 1200), ledger, {
        topK: 5,
        includeArchived: false,
      });
      for (const h of hits) pushRelatedObs(h?.obs || h);
    } catch {
      // ignore local lookup errors safely
    }
    // Always surface up to 2 active beliefOverrides so Observer can resolve them when clarified
    for (let i = ledger.observations.length - 1; i >= 0 && relatedExistingObservations.length < 6; i--) {
      const o = ledger.observations[i];
      if (o && !o.supersededBy && !o.archived && o.beliefOverrides && Object.keys(o.beliefOverrides).length > 0) {
        pushRelatedObs(o);
      }
    }
  }

  const activeThreads = Array.isArray(ledger?.threads)
    ? sortByMentionAndRecency(
      ledger.threads.filter(t => t && t.id && t.status !== 'resolved' && t.status !== 'dropped'),
      t => [t.title, t.id, ...(Array.isArray(t.triggerCues) ? t.triggerCues : [])].filter(Boolean),
    )
      .slice(0, 30)
      .map(t => ({
        id: t.id,
        title: t.title || '',
        status: t.status || 'open',
        updatedFloor: t.updatedFloor ?? t.createdFloor ?? null,
        ...(t.detail ? { detail: String(t.detail).slice(0, 100) } : {}),
      }))
    : [];

  return JSON.stringify({
    floors: batchItems.map(item => item.floor),
    annotatedText,
    knownPeers,
    presentPeers: ledger?.worldState?.sceneState?.presentPeers || [],
    ...(activeThreads.length > 0 ? { activeThreads } : {}),
    ...(knownLocations.length > 0 ? { knownLocations } : {}),
    ...(knownFactions.length > 0 ? { knownFactions } : {}),
    ...(knownItems.length > 0 ? { knownItems } : {}),
    customTableSchemas,
    ...(relatedExistingObservations.length > 0 ? { relatedExistingObservations } : {}),
    ...(existingCanonicalOverrides.length > 0 ? { existingCanonicalOverrides } : {}),
    ...(activeClocks.length > 0 ? { activeClocks } : {}),
    ...(matchedWorldbookEntries ? { matchedWorldbookEntries } : {}),
    ...(Object.keys(mvuContext).length > 0 ? { mvuDeltasByFloor: mvuContext } : {}),
    ...(Object.keys(extractedStructuredBlocksByFloor).length > 0 ? { extractedStructuredBlocksByFloor } : {}),
    ...(Array.isArray(pendingVoiceQuotes) && pendingVoiceQuotes.length > 0 ? { pendingVoiceQuotes } : {}),
  });
}

const OBSERVER_RECOGNIZED_ROOT_KEYS = [
  'floors',
  'frame',
  'voiceAttributions',
  'observations',
  'observations_add',
  'peerSignals',
  'peer_signals',
  'relations',
  'threads',
  'threadsUpsert',
  'worldUpdates',
  'world_updates',
  'customTableOps',
  'custom_table_ops',
  'supersedes',
  'resolvesBeliefs',
  'knowledgeTransfers',
];

function validateObserverPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM_SCHEMA_INVALID: Observer 返回结果不是合法对象，已拒绝写入');
  }
  const hasRecognizedKey = OBSERVER_RECOGNIZED_ROOT_KEYS.some(k => k in parsed);
  if (!hasRecognizedKey) {
    throw new Error('LLM_SCHEMA_INVALID: Observer 返回缺少规定字段（floors/observations/frame等），已拒绝写入');
  }
  if ('floors' in parsed && !Array.isArray(parsed.floors)) {
    throw new Error('LLM_SCHEMA_INVALID: Observer 返回的 floors 字段不是数组，已拒绝写入');
  }
}

function resolveBatchFloorDeltas(parsed, batchFloors) {
  const byFloor = new Map<any, any>();
  if (Array.isArray(parsed?.floors)) {
    parsed.floors.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const fNum = Number.isFinite(Number(entry.floor)) ? Math.floor(Number(entry.floor)) : batchFloors[idx];
      if (Number.isFinite(fNum)) byFloor.set(fNum, entry);
    });
    return byFloor;
  }

  if (batchFloors.length === 1) {
    byFloor.set(batchFloors[0], parsed);
    return byFloor;
  }

  const targetFloor = batchFloors[batchFloors.length - 1];
  for (const f of batchFloors) {
    byFloor.set(f, f === targetFloor ? parsed : { frame: 'present', observations: [] });
  }
  return byFloor;
}

export const REFLECTOR_BILLING_MODES = Object.freeze({
  token: Object.freeze({
    id: 'token',
    label: '按量模式（Token 优先）',
    salienceThreshold: 1.2,
    singleSpikeThreshold: 0.75,
    maxBackgroundObs: 4,
    maxEpochsContext: 4,
    skipTransient: true,
    transientSpikeBypass: 0.85,
  }),
  request: Object.freeze({
    id: 'request',
    label: '按次模式（次数优先）',
    salienceThreshold: 2.4,
    singleSpikeThreshold: 0.85,
    maxBackgroundObs: 10,
    maxEpochsContext: 6,
    skipTransient: true,
    transientSpikeBypass: 0.95,
  }),
});

export function resolveReflectorBillingProfile(billingMode = 'token') {
  return billingMode === 'request' ? REFLECTOR_BILLING_MODES.request : REFLECTOR_BILLING_MODES.token;
}

const REFLECTOR_CLICHE_PATTERNS = [
  /心中泛起一丝(?:不易察觉的)?涟漪/g,
  /眼中闪过一丝(?:不易察觉的)?(?:幽光|复杂|暗芒|波动)/g,
  /神色莫测/g,
  /五味杂陈/g,
  /暗流涌动/g,
  /心绪(?:复杂|翻涌|难平)/g,
  /说不清道不明的(?:情绪|感觉|情愫)/g,
  /嘴角勾起一抹(?:玩味|意味深长)的弧度/g,
];

function sanitizeArchivePhrase(raw, maxLen = 28) {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  for (const re of REFLECTOR_CLICHE_PATTERNS) {
    cleaned = cleaned.replace(re, '');
  }
  cleaned = cleaned.replace(/^[，。、；：\s]+|[，。、；：\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2) return undefined;
  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, maxLen - 1)}…`;
  }
  return cleaned;
}

function estimateObsSalienceForReflection(obs) {
  if (!obs || typeof obs !== 'object') return 0;
  let base;
  if (typeof obs.salience === 'number' && Number.isFinite(obs.salience)) {
    base = Math.min(1, Math.max(0, obs.salience));
  } else {
    const cat = String(obs.category || 'event').toLowerCase();
    if (cat === 'conflict' || cat === 'secret' || cat === 'promise') base = 0.65;
    else if (cat === 'state') base = 0.45;
    else base = 0.3;
    if (obs.priority === 'high' || obs.pinned === true) base = Math.max(base, 0.8);
  }
  if (obs.isDistortedBelief === true || (Array.isArray(obs.peerConflictRumors) && obs.peerConflictRumors.length > 0)) {
    base = Math.min(1, base + 0.35);
  }
  return base;
}

function compactObsForReflectorPrompt(obs) {
  if (!obs || typeof obs !== 'object') return null;
  const out: Record<string, any> = {
    id: obs.id,
    floor: obs.sourceFloor ?? 0,
    ...(obs.storyTime ? { storyTime: obs.storyTime } : {}),
    ...(obs.frame && obs.frame !== 'present' ? { frame: obs.frame } : {}),
    category: obs.category || 'event',
    fact: obs.fact || '',
  };
  if (Array.isArray(obs.claims) && obs.claims.length > 0) {
    out.claims = obs.claims;
  }
  if (Array.isArray(obs.verifiedQuotes) && obs.verifiedQuotes.length > 0) {
    const verified = obs.verifiedQuotes.filter(q => q && q.verified !== false && q.text).slice(0, 2);
    if (verified.length > 0) out.quotes = verified.map(q => ({ speaker: q.speaker, text: q.text }));
  }
  if (obs.peerKnowledgeMeta?.stance) out.stance = obs.peerKnowledgeMeta.stance;
  if (obs.peerSubjectiveBelief) out.subjectiveBelief = obs.peerSubjectiveBelief;
  if (obs.beliefStatus) out.beliefStatus = obs.beliefStatus;
  if (obs.isDistortedBelief) {
    out.isDistortedBelief = true;
    out.beliefSourceType = obs.beliefSourceType || 'distorted';
  }
  if (Array.isArray(obs.peerConflictRumors) && obs.peerConflictRumors.length > 0) {
    out.peerConflictRumors = obs.peerConflictRumors;
  }
  if (Array.isArray(obs.causedBy) && obs.causedBy.length > 0) {
    out.causedBy = obs.causedBy;
  }
  return out;
}

function compactPeerForReflectorPrompt(peer) {
  if (!peer || typeof peer !== 'object') return null;
  return {
    id: peer.id,
    name: peer.name || peer.id,
    tier: peer.tier || 'transient',
    ...(peer.summary ? { summary: peer.summary } : {}),
    ...(peer.currentMindset ? { currentMindset: peer.currentMindset } : {}),
    ...(Array.isArray(peer.epistemicNotes) && peer.epistemicNotes.length > 0
      ? { epistemicNotes: peer.epistemicNotes.map(n => (typeof n === 'string' ? n : n?.text)).filter(Boolean) }
      : {}),
  };
}

function compactRelationForReflectorPrompt(rel) {
  if (!rel || typeof rel !== 'object') return null;
  return {
    fromId: rel.fromId,
    toId: rel.toId,
    ...(rel.label ? { label: rel.label } : {}),
    ...(rel.surfaceAttitude ? { surfaceAttitude: rel.surfaceAttitude } : {}),
    ...(rel.innerAttitude ? { innerAttitude: rel.innerAttitude } : {}),
    ...(rel.emotionalArc ? { emotionalArc: rel.emotionalArc } : {}),
    openKnots: (Array.isArray(rel.openKnots) ? rel.openKnots : [])
      .filter(k => k && (k.status || 'open') === 'open')
      .map(k => ({ id: k.id, desc: k.desc, intensity: k.intensity || 'medium', sinceFloor: k.sinceFloor })),
    ...(Array.isArray(rel.secretsWithheld) && rel.secretsWithheld.length > 0 ? { secretsWithheld: rel.secretsWithheld } : {}),
    ...(Array.isArray(rel.debtsAndPromises) && rel.debtsAndPromises.length > 0 ? { debtsAndPromises: rel.debtsAndPromises } : {}),
    ...(Array.isArray(rel.sharedHabits) && rel.sharedHabits.length > 0
      ? { sharedHabits: rel.sharedHabits.map(h => ({ id: h.id, cue: h.cue, behavior: h.behavior, evidenceFloors: h.evidenceFloors || [] })) }
      : {}),
  };
}

/**
 * Strictly isolates ledger state visible to a single peer.
 * Never exposes other peers' secrets/relations, threads where `peerId` is absent from `knownBy`,
 * or `inner_only` observations belonging to `user` / other peers / multi-peer polluted entries.
 * Allows strictly self-owned `inner_only` observations (`knownBy.length === 1 && knownBy[0] === canonicalId`).
 *
 * @param {object} ledger
 * @param {string} peerId
 * @param {{ billingMode?: 'token'|'request', maxBackgroundObs?: number }} [options]
 */
export function buildPerPeerVisibleInput(ledger, peerId, options: Record<string, any> = {}) {
  if (!ledger || !peerId) {
    return {
      peer: null,
      visibleObservations: [],
      newObservations: [],
      backgroundObservations: [],
      worldCanonicalFacts: [],
      relations: [],
      visibleThreads: [],
      lastReflectedFloor: -1,
    };
  }

  const canonicalId = resolveCanonicalPeerId(ledger, peerId);
  const rawPeer = ledger.peers?.[canonicalId] || null;
  if (!rawPeer) {
    return {
      peer: null,
      visibleObservations: [],
      newObservations: [],
      backgroundObservations: [],
      worldCanonicalFacts: [],
      relations: [],
      visibleThreads: [],
      lastReflectedFloor: -1,
    };
  }

  const profile = resolveReflectorBillingProfile(options?.billingMode);
  const maxBackgroundObs = Number.isFinite(Number(options?.maxBackgroundObs))
    ? Math.max(0, Math.floor(Number(options.maxBackgroundObs)))
    : profile.maxBackgroundObs;
  const peerLastRefl = Number.isInteger(rawPeer.lastReflectedFloor)
    ? rawPeer.lastReflectedFloor
    : (Number.isInteger(ledger.lastReflectorFloor) ? ledger.lastReflectorFloor : -1);

  const visibleObservations = [];
  for (const obs of ledger.observations || []) {
    const projected = projectObservationForPeer(ledger, obs, canonicalId, { allowSpecialAbilities: true });
    if (projected) {
      visibleObservations.push(projected);
    }
  }

  visibleObservations.sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));
  // Revision #5 (E10): trigger reflection on ANY epistemic activity floor > peerLastRefl
  // (e.g., learning a floor-100 event at floor 300 via acquiredFloor/updatedFloor/rumors).
  const newObservations = visibleObservations.filter(
    o => Math.max(o.sourceFloor ?? -1, o.epistemicActivityFloor ?? -1) > peerLastRefl,
  );
  const olderObservations = visibleObservations.filter(
    o => Math.max(o.sourceFloor ?? -1, o.epistemicActivityFloor ?? -1) <= peerLastRefl,
  );
  const backgroundObservations = maxBackgroundObs > 0 ? olderObservations.slice(-maxBackgroundObs) : [];

  // Epistemically filtered macro world facts (E07): exclude unpropagated private/regional overrides & epochs
  const worldCanonicalFacts = [];
  for (const co of Array.isArray(ledger.worldState?.canonicalOverrides) ? ledger.worldState.canonicalOverrides : []) {
    if (!isCanonicalOverrideVisibleToPeer(ledger, co, canonicalId, { allowSpecialAbilities: true })) continue;
    worldCanonicalFacts.push(`[既定现实|#${co.sourceFloor ?? 0}楼] ${co.subject ? `${co.subject}：` : ''}${co.summary}`);
  }
  const recentEpochs = Array.isArray(ledger.epochs) ? ledger.epochs.slice(-profile.maxEpochsContext) : [];
  for (const ep of recentEpochs) {
    if (!isEpochVisibleToPeer(ledger, ep, canonicalId, { allowSpecialAbilities: true })) continue;
    worldCanonicalFacts.push(`[纪元|#${ep.startFloor ?? 0}~${ep.endFloor ?? 0}楼] ${ep.title || '篇章'}：${String(ep.summary).slice(0, 120)}`);
  }

  const relations = (ledger.relations || [])
    .filter(rel => rel && rel.fromId === canonicalId)
    .map(rel => deepClone(rel));

  const visibleThreads = (ledger.threads || [])
    .filter(th => th && canPeerReadRecord(ledger, canonicalId, th, { allowSpecialAbilities: true }))
    .map(th => deepClone(th));

  return {
    peer: deepClone(rawPeer),
    visibleObservations,
    newObservations,
    backgroundObservations,
    worldCanonicalFacts,
    relations,
    visibleThreads,
    lastReflectedFloor: peerLastRefl,
  };
}

/**
 * Evaluates whether a single peer has accumulated enough new salient events since its own
 * `lastReflectedFloor` to warrant a physically isolated Reflector LLM call under the given billingMode.
 */
export function evaluatePeerReflectionNeed(ledger, peerId, options: Record<string, any> = {}) {
  const profile = resolveReflectorBillingProfile(options?.billingMode);
  const salienceThreshold = Number.isFinite(Number(options?.salienceThreshold))
    ? Number(options.salienceThreshold)
    : profile.salienceThreshold;
  const singleSpikeThreshold = Number.isFinite(Number(options?.singleSpikeThreshold))
    ? Number(options.singleSpikeThreshold)
    : profile.singleSpikeThreshold;
  const skipTransient = options?.skipTransient !== undefined ? Boolean(options.skipTransient) : profile.skipTransient;

  const visible = buildPerPeerVisibleInput(ledger, peerId, { billingMode: profile.id });
  if (!visible.peer) {
    return { shouldReflect: false, reason: 'peer_missing', accumulatedSalience: 0, maxSingleSalience: 0, newCount: 0 };
  }
  const newObs = visible.newObservations;
  if (newObs.length === 0) {
    return { shouldReflect: false, reason: 'no_new_observations', accumulatedSalience: 0, maxSingleSalience: 0, newCount: 0 };
  }

  let accumulatedSalience = 0;
  let maxSingleSalience = 0;
  let hasEpistemicShift = false;
  for (const obs of newObs) {
    const sal = estimateObsSalienceForReflection(obs);
    accumulatedSalience += sal;
    if (sal > maxSingleSalience) maxSingleSalience = sal;
    if (obs.isDistortedBelief || (Array.isArray(obs.peerConflictRumors) && obs.peerConflictRumors.length > 0)) {
      hasEpistemicShift = true;
    }
  }

  if (skipTransient && visible.peer.tier === 'transient' && maxSingleSalience < profile.transientSpikeBypass) {
    return {
      shouldReflect: false,
      reason: 'transient_skipped',
      accumulatedSalience: Number(accumulatedSalience.toFixed(3)),
      maxSingleSalience: Number(maxSingleSalience.toFixed(3)),
      newCount: newObs.length,
    };
  }

  if (hasEpistemicShift) {
    return {
      shouldReflect: true,
      reason: 'epistemic_shift',
      accumulatedSalience: Number(accumulatedSalience.toFixed(3)),
      maxSingleSalience: Number(maxSingleSalience.toFixed(3)),
      newCount: newObs.length,
    };
  }
  if (maxSingleSalience >= singleSpikeThreshold) {
    return {
      shouldReflect: true,
      reason: 'high_salience_spike',
      accumulatedSalience: Number(accumulatedSalience.toFixed(3)),
      maxSingleSalience: Number(maxSingleSalience.toFixed(3)),
      newCount: newObs.length,
    };
  }
  if (accumulatedSalience >= salienceThreshold) {
    return {
      shouldReflect: true,
      reason: 'salience_threshold_met',
      accumulatedSalience: Number(accumulatedSalience.toFixed(3)),
      maxSingleSalience: Number(maxSingleSalience.toFixed(3)),
      newCount: newObs.length,
    };
  }
  return {
    shouldReflect: false,
    reason: 'below_salience_threshold',
    accumulatedSalience: Number(accumulatedSalience.toFixed(3)),
    maxSingleSalience: Number(maxSingleSalience.toFixed(3)),
    newCount: newObs.length,
  };
}

/**
 * Runs batched Observer extraction on archived/eligible chat floors.
 *
 * @param {object} params
 * @returns {Promise<{ processedFloors: number[], skippedBySafety: number[], errors: Array<{ floor: number, message: string }> }>}
 */
export async function runObserverBatch({
  ledger,
  getLiveChat,
  chat,
  floors,
  apiConfig,
  nativeRegex,
  cleanerOptions,
  mvuDeltasByFloor,
  decisionRouter,
  expectedSessionToken,
  isBackfill = false,
  batchSize = DEFAULT_OBSERVER_BATCH_SIZE,
  customSystemPrompt = '',
  worldInfoEntries = [],
  progressClocksEnabled = false,
  signal,
}: Record<string, any> = {}) {
  const result = {
    processedFloors: [],
    skippedBySafety: [],
    errors: [],
  };

  if (!ledger || !Array.isArray(chat) || !Array.isArray(floors) || floors.length === 0) {
    return result;
  }

  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return result;
  }

  const targetFloors = Array.from(
    new Set(
      floors
        .map(f => Math.floor(Number(f)))
        .filter(f => Number.isFinite(f) && f >= 0 && f < chat.length),
    ),
  ).sort((a, b) => a - b);

  if (targetFloors.length === 0) return result;

  const minFloor = targetFloors[0];
  const maxFloor = targetFloors[targetFloors.length - 1];
  const cleanedRows = cleanChatRange(chat, minFloor, maxFloor, {
    ...(cleanerOptions || {}),
    ...(nativeRegex ? { nativeRegex } : {}),
  });

  const cleanedByFloor = new Map(cleanedRows.map(row => [row.floor, row]));
  const eligibleItems = [];
  // slice() retains message object references. Snapshot primitive values before awaiting the model.
  const revision = (msg: any) => JSON.stringify([
    msg?.swipe_id ?? 0, msg?.name, !!msg?.is_user, !!msg?.is_system, resolveChatMessageRawText(msg),
  ]);
  const revisions = new Map<number, string>();
  function batchIsCurrent(items: any[]) {
    if (signal?.aborted || isSessionTokenStale(ledger, expectedSessionToken)) return false;
    const live = typeof getLiveChat === 'function' ? getLiveChat() : chat;
    return items.every(({floor}) => live?.[floor] && revision(live[floor]) === revisions.get(floor));
  }

  for (const f of targetFloors) {
    const row = cleanedByFloor.get(f);
    if (!row) continue;
    const msg = chat[f];
    revisions.set(f, revision(msg));
    const swipeId = msg?.swipe_id ?? 0;
    const branchUid = `floor_${f}_sw_${swipeId}`;
    eligibleItems.push({
      floor: f,
      swipeId,
      branchUid,
      speaker: row.name,
      isUser: row.isUser,
      rawText: row.text,
      cleanText: normalizeTextForCompare(row.text),
      fingerprint: computeFingerprint(row.text),
      ...(row.extractedBlocks ? { extractedBlocks: row.extractedBlocks } : {}),
    });
  }

  if (eligibleItems.length === 0) return result;

  const effectiveBatchSize = Math.max(1, Math.floor(Number(batchSize) || DEFAULT_OBSERVER_BATCH_SIZE));
  for (let start = 0; start < eligibleItems.length; start += effectiveBatchSize) {
    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return result;
    }

    const batchItems = eligibleItems.slice(start, start + effectiveBatchSize);
    if (!batchIsCurrent(batchItems)) return { ...result, stale: true };
    const batchFloors = batchItems.map(item => item.floor);
    const { annotatedText, sentenceMap } = annotateMessagesForExtraction(batchItems);
    const itemByFloor = new Map(batchItems.map(item => [item.floor, item]));

    const maxBatchFloor = Math.max(...batchFloors);
    const pendingPoolCount = Array.isArray(ledger?.pendingVoiceQuotes) ? ledger.pendingVoiceQuotes.length : 0;
    const deferVoiceHitchhike = isBackfill && batchItems.length >= 4 && pendingPoolCount < 15;
    const pendingVoiceQuotes = deferVoiceHitchhike
      ? []
      : selectPendingVoiceBatch(ledger, {
          currentFloor: maxBatchFloor,
          force: isBackfill && batchItems.length >= 3,
        });

    const trimmedCustomPrompt = String(customSystemPrompt || '').trim();
    const systemPrompt = trimmedCustomPrompt
      ? (pendingVoiceQuotes.length > 0 && !trimmedCustomPrompt.includes('voiceAttributions')
        ? `${trimmedCustomPrompt}\n【待审语料顺风车归属】输入中的 pendingVoiceQuotes 是若干带上下文的模糊对话台词，请在 JSON 根级顺手附带 "voiceAttributions": { "vq_ID": "实际说话人peer_id或user或DROP" }（若该句是旁白/心理独白/念信/OOC则标 "DROP"）。`
        : trimmedCustomPrompt)
      : buildObserverSystemPrompt(batchItems.length > 1, {
        progressClocksEnabled,
        hasPendingVoice: pendingVoiceQuotes.length > 0,
      });
    const userPrompt = buildObserverUserPrompt({
      ledger,
      batchItems,
      annotatedText,
      mvuDeltasByFloor,
      worldInfoEntries,
      progressClocksEnabled,
      pendingVoiceQuotes,
    });

    let llmOutcome;
    try {
      llmOutcome = await invokeAuditedLLM({
        role: 'observer',
        systemPrompt,
        userPrompt,
        apiConfig,
        signal,
        expectedSessionToken,
        ledger,
      });
    } catch (err) {
      if (err?.name === 'AssertionError' || err?.code === 'ERR_ASSERTION') throw err;
      for (const f of batchFloors) {
        result.errors.push({ floor: f, message: err?.message || 'Observer LLM call failed' });
      }
      continue;
    }

    if (llmOutcome.stale || !batchIsCurrent(batchItems)) return { ...result, stale: true };

    if (llmOutcome.skippedBySafety) {
      for (const item of batchItems) {
        if (isSessionTokenStale(ledger, expectedSessionToken)) {
          return result;
        }
        const liveMsg = chat[item.floor];
        const liveSwipeId = liveMsg?.swipe_id ?? 0;
        if (!liveMsg || liveSwipeId !== item.swipeId) {
          continue;
        }
        const applied = applyObserverDelta(
          ledger,
          item.floor,
          {},
          {
            floorFingerprint: item.fingerprint,
            swipeId: item.swipeId,
            expectedSessionToken,
            status: 'skipped_by_safety',
          },
        );
        if (applied.applied) {
          result.skippedBySafety.push(item.floor);
        }
      }
      continue;
    }

    try {
      validateObserverPayload(llmOutcome.parsed);
    } catch (err) {
      for (const f of batchFloors) {
        result.errors.push({ floor: f, message: err?.message || 'Observer payload schema invalid' });
      }
      continue;
    }

    const deltaByFloor = resolveBatchFloorDeltas(llmOutcome.parsed, batchFloors);

    for (const floorNum of batchFloors) {
      if (isSessionTokenStale(ledger, expectedSessionToken)) {
        return result;
      }

      const floorItem = itemByFloor.get(floorNum);
      const rawFloorDelta = deltaByFloor.get(floorNum) || { frame: 'present', observations: [] };

      const perFloorItemsByUid = new Map([[floorItem.branchUid, floorItem]]);
      const perFloorSentenceMap = new Map<any, any>();
      for (const [refId, entry] of sentenceMap.entries()) {
        if (entry.floor === floorNum) {
          perFloorSentenceMap.set(refId, entry);
        }
      }

      const draft = normalizeFloorDraft(
        rawFloorDelta,
        floorItem,
        perFloorSentenceMap,
        perFloorItemsByUid,
      );
      if (!progressClocksEnabled && draft.worldUpdates && typeof draft.worldUpdates === 'object') {
        delete draft.worldUpdates.clockUpdates;
        delete draft.worldUpdates.clocks;
      }

      const presentPeers =
        draft.worldUpdates?.sceneState?.presentPeers ||
        ledger?.worldState?.sceneState?.presentPeers ||
        draft.peerSignals.map(p => p.id).filter(Boolean);

      const hasAuditablePayload =
        (draft.observations && draft.observations.length > 0) ||
        Boolean(draft.worldUpdates) ||
        (draft.customTableOps && draft.customTableOps.length > 0);

      const audit = hasAuditablePayload
        ? await consultDecisionRouter({
            decisionRouter,
            floorText: floorItem.rawText,
            draft,
            presentPeers,
            isBackfill,
            signal,
          })
        : { proceed: true, draft };

      if (isSessionTokenStale(ledger, expectedSessionToken)) {
        return result;
      }

      if (!batchIsCurrent(batchItems)) return { ...result, stale: true };
      if (!audit.proceed) {
        result.errors.push({ floor: floorNum, message: audit.rejectReason });
        continue;
      }

      const liveMsg = chat[floorNum];
      const liveSwipeId = liveMsg?.swipe_id ?? 0;
      if (!liveMsg || liveSwipeId !== floorItem.swipeId) {
        continue;
      }

      const commitRes = applyObserverDelta(
        ledger,
        floorNum,
        audit.draft,
        {
          floorFingerprint: floorItem.fingerprint,
          swipeId: floorItem.swipeId,
          expectedSessionToken,
        },
      );

      if (commitRes.reason === 'stale_session_token') {
        return result;
      }

      if (commitRes.applied) {
        result.processedFloors.push(floorNum);
        // 0ms local voice-corpus ingestion runs ONLY after Observer commits a present-timeline floor
        if ((audit.draft?.frame || 'present') === 'present') {
          const userNameHint = ledger?.peers?.user?.name || batchItems.find(it => it.isUser)?.speaker || '';
          // Normal story cleaning can unwrap tagged thoughts. Remove them before parsing quotes.
          const redacted = stripInnerOnlyBlocksFromText(
            resolveChatMessageRawText(chat[floorNum]), cleanerOptions?.blockRules ?? ledger.blockRules,
          );
          const voiceText = redacted.changed
            ? cleanChatRange([{ ...chat[floorNum], mes: redacted.text }], 0, 0, {
                ...cleanerOptions, depth: chat.length - 1 - floorNum, ...(nativeRegex ? { nativeRegex } : {}),
              })[0]?.text ?? ''
            : floorItem.rawText;
          ingestFloorVoiceQuotes(ledger, {
            floor: floorItem.floor,
            isUser: floorItem.isUser,
            cleanText: voiceText,
            userName: userNameHint,
          });
        }
      }
    }

    if (
      !isSessionTokenStale(ledger, expectedSessionToken) &&
      llmOutcome.parsed?.voiceAttributions &&
      typeof llmOutcome.parsed.voiceAttributions === 'object'
    ) {
      applyVoiceAttributionResults(ledger, llmOutcome.parsed.voiceAttributions);
    }
  }

  return result;
}

export function buildReflectorSystemPrompt() {
  return [
    '你是角色扮演记忆系统的「克制型辩证反思器 (Restrained Dialectic Reflector)」。请仅输出合法 JSON，严禁使用华丽辞藻、文学腔、煽情修辞或过度戏剧化推断（no purple prose or melodramatic narration）。',
    '核心原则：',
    '1. 增量反思与严格克制：重点审视 newEventsSinceLastReflect（本次新增可见事件），recentHistoryContext 与 worldCanonicalFacts 仅作背景参照，严禁反复对旧事重复建心结。若无真实新增矛盾、立场转变或关系推进，必须直接输出 { "peerId": "...", "status": "no_new_anomaly" }。',
    '2. 绝对信息隔离：你只能使用本次输入中提供的该角色已知信息，严禁臆测其不知情的秘密。',
    '3. 三步微辩证与反偏见自检（dialecticCheck）：若 status 为 "updated"，请先在 dialecticCheck 中填写 { "evidenceObsIds": ["必须是输入中真实存在的obs ID"], "counterCheck": "双向反证自检：① 这是否只是表面客套/一时气话（防瞬间原谅或误判翻脸）；② 若新言行持续证伪了旧的负面偏见/猜忌（如兑现承诺、实打实解围、澄清误会），必须主动软化旧态度或解开旧心结，严禁带着旧偏见强行阴谋论滚雪球", "verdict": "no_new_anomaly|shift|resolve" }。',
    '4. 双轨分离与白话硬规范：严格区分「短期即时心境」与「长期关系定性」——currentMindset 仅记录当前阶段的短期情绪/顾虑（一时气话或临时烦躁只写进 currentMindset）；surfaceAttitude / innerAttitude / emotionalArc 属于慢速演化的长期关系定性，仅在发生实质立场转变或持续证伪旧印象时更新。三者均须为 15 字以内的平实档案短语，只写明确动机、顾虑或行为立场（例：「因欠款戒备，暂观望」「表面客套，防对方失信」「认可对方能力，愿继续协作」）。',
    '认知变化仅在有依据时随 updated 输出可选 beliefTransitions 数组。每项包含 obsId 和非空 evidenceObsIds，所有 ID 必须来自 newEventsSinceLastReflect 或 recentHistoryContext。对主观说法用 nextStatus（believed/doubted/denied），对已接触信息用 nextStance（accepted/doubted/rejected），两者择一。仅更新当前角色，保持原判断时省略。',
    '5. 若确有状态更新，输出格式为：{ "peerId": "...", "status": "updated", "dialecticCheck": { "evidenceObsIds": [], "counterCheck": "...", "verdict": "shift" }, "currentMindset": "≤15字白话短语", "summary": "可选精炼事实摘要", "goals": ["可选，最多2条核心诉求"], "redLines": ["可选，最多2条不可退让底线"], "epistemicNotes": [], "relationUpdates": [{ "fromId": "...", "toId": "...", "label": "可选；涉及user且原label为空时必填简短身份关系", "surfaceAttitude": "≤15字白话短语", "innerAttitude": "≤15字白话短语", "emotionalArc": "可选，严格依据既有亲疏关系与真实剧情归纳的客观演变", "openKnots": [{ "id": "已有ID或留空新建", "desc": "心结内容", "intensity": "low|medium|high", "status": "open|resolved|dropped", "resolvedReason": "解开高强度心结时必填具体和解事件" }], "secretsWithheldAdd": ["可选：该角色向对方隐瞒的新秘密"], "secretsWithheldRemove": ["可选：已揭晓/不再隐瞒的旧秘密关键词"], "debtsAndPromisesAdd": ["可选：新增人情债或约定"], "debtsAndPromisesRemove": ["可选：已清偿/履行的旧债约"], "sharedHabits": [{ "cue": "触发动作或情境", "behavior": "固定反应", "evidenceFloors": [18, 42] }] }], "threadUpdates": [] }。',
    '6. 心结与习惯硬约束：openKnots 只记录真实情感疙瘩/猜忌/核心立场冲突，不记录日常待办；解除 high 强度心结必须有明确和解事实并填写 resolvedReason；sharedHabits 必须提供至少 2 个不同楼层的 evidenceFloors 才允许沉淀。',
    '7. 主观疑虑（epistemicNotes）：仅记录该角色基于自身所见所闻产生的主观疑问或错误推断（0~2 条）；无则输出 []。',
    `8. ${FOXFOLIO_ENVELOPE_RULE}`,
  ].join('\n');
}

/**
 * Local deterministic guardrails on a single peer's Reflector output:
 * - Validates dialecticCheck.evidenceObsIds against the peer's visible observations (blocks hallucinated/cross-peer IDs)
 * - Strips/blocks AI purple-prose cliché phrases in currentMindset / surfaceAttitude / innerAttitude
 * - Blocks premature RLHF instant-forgiveness on `intensity === 'high'` open knots lacking evidence/reason
 * - Enforces `evidenceFloors.length >= 2` for newly proposed sharedHabits
 */
export function validateAndSanitizePeerReflection(parsed, { visibleInput, existingRelations = [] }: Record<string, any> = {}) {
  if (!parsed || typeof parsed !== 'object') {
    return { status: 'no_new_anomaly', blockedReasons: ['invalid_object'] };
  }
  if (parsed.status === 'no_new_anomaly' || parsed.dialecticCheck?.verdict === 'no_new_anomaly') {
    return { status: 'no_new_anomaly', blockedReasons: [] };
  }

  const blockedReasons = [];
  const promptEvents = Array.isArray(visibleInput?.newObservations)
    ? [...visibleInput.newObservations, ...(visibleInput.backgroundObservations || [])]
    : (visibleInput?.visibleObservations || []);
  const visibleIds = new Set(
    promptEvents
      .map(o => o?.id)
      .filter(Boolean),
  );

  // 1. Evidence anchor validation when dialecticCheck.evidenceObsIds is supplied
  let validEvidenceIds = [];
  if (Array.isArray(parsed.dialecticCheck?.evidenceObsIds)) {
    const rawIds = parsed.dialecticCheck.evidenceObsIds.map(id => String(id || '').trim()).filter(Boolean);
    validEvidenceIds = rawIds.filter(id => visibleIds.has(id));
    if (rawIds.length > 0 && validEvidenceIds.length === 0) {
      return { status: 'no_new_anomaly', blockedReasons: ['ungrounded_evidence_ids'] };
    }
  }

  const out = deepClone(parsed);
  // Reject a transition as a unit if any anchor was outside the prompt window.
  if (Array.isArray(out.beliefTransitions)) {
    const validTransitions = [];
    for (const tr of out.beliefTransitions) {
      if (!tr || typeof tr !== 'object') continue;
      const obsId = typeof tr.obsId === 'string' ? tr.obsId.trim() : '';
      if (!obsId || !visibleIds.has(obsId)) {
        blockedReasons.push(`ungrounded_belief_transition_target:${obsId || 'empty'}`);
        continue;
      }
      const rawEv = Array.isArray(tr.evidenceObsIds)
        ? tr.evidenceObsIds.map((id: any) => typeof id === 'string' ? id.trim() : '')
        : [];
      const validEv = rawEv.filter((id: string) => visibleIds.has(id));
      if (!rawEv.length || validEv.length !== rawEv.length) {
        blockedReasons.push(`ungrounded_belief_transition_evidence:${obsId}`);
        continue;
      }
      validTransitions.push({
        ...tr,
        obsId,
        evidenceObsIds: validEv,
      });
    }
    if (validTransitions.length > 0) out.beliefTransitions = validTransitions;
    else delete out.beliefTransitions;
  }
  if (out.currentMindset !== undefined) {
    const clean = sanitizeArchivePhrase(out.currentMindset, 28);
    if (clean) out.currentMindset = clean;
    else {
      delete out.currentMindset;
      blockedReasons.push('cliche_mindset_dropped');
    }
  }

  const existingRelByTarget = new Map<any, any>();
  for (const rel of existingRelations) {
    if (rel?.toId) existingRelByTarget.set(rel.toId, rel);
  }

  if (Array.isArray(out.relationUpdates)) {
    const sanitizedRels = [];
    for (const rel of out.relationUpdates) {
      if (!rel || typeof rel !== 'object') continue;
      const nextRel = { ...rel };
      if (nextRel.surfaceAttitude !== undefined) {
        const clean = sanitizeArchivePhrase(nextRel.surfaceAttitude, 28);
        if (clean) nextRel.surfaceAttitude = clean;
        else {
          delete nextRel.surfaceAttitude;
          blockedReasons.push('cliche_surface_dropped');
        }
      }
      if (nextRel.innerAttitude !== undefined) {
        const clean = sanitizeArchivePhrase(nextRel.innerAttitude, 28);
        if (clean) nextRel.innerAttitude = clean;
        else {
          delete nextRel.innerAttitude;
          blockedReasons.push('cliche_inner_dropped');
        }
      }

      const prevRel = existingRelByTarget.get(nextRel.toId);
      // High-intensity knot anti-instant-forgiveness guard
      if (Array.isArray(nextRel.openKnots) && prevRel && Array.isArray(prevRel.openKnots)) {
        const prevKnotById = new Map<string, any>(prevRel.openKnots.filter(k => k?.id).map(k => [k.id, k]));
        const hasRealEvidence = validEvidenceIds.length > 0;
        const hasCounterCheck = typeof parsed.dialecticCheck?.counterCheck === 'string' && parsed.dialecticCheck.counterCheck.trim().length >= 4;
        nextRel.openKnots = nextRel.openKnots.filter(k => {
          if (!k || typeof k !== 'object') return false;
          if (k.status === 'resolved' && k.id && prevKnotById.has(k.id)) {
            const existingKnot = prevKnotById.get(k.id);
            if (existingKnot?.intensity === 'high' && (existingKnot.status || 'open') === 'open') {
              const hasReason = typeof k.resolvedReason === 'string' && k.resolvedReason.trim().length >= 4;
              if (!hasReason && !(hasRealEvidence && hasCounterCheck)) {
                blockedReasons.push(`high_knot_resolve_blocked:${k.id}`);
                return false;
              }
            }
          }
          return true;
        });
      }

      // Shared habits >= 2 distinct evidenceFloors guard
      if (Array.isArray(nextRel.sharedHabits)) {
        const existingHabitCues = new Set(
          (Array.isArray(prevRel?.sharedHabits) ? prevRel.sharedHabits : [])
            .map(h => String(h?.cue || '').trim().toLowerCase())
            .filter(Boolean),
        );
        nextRel.sharedHabits = nextRel.sharedHabits.filter(h => {
          if (!h || typeof h !== 'object' || !String(h.cue || '').trim()) return false;
          const cueLower = String(h.cue).trim().toLowerCase();
          if (existingHabitCues.has(cueLower)) return true;
          const floors = Array.isArray(h.evidenceFloors)
            ? [...new Set(h.evidenceFloors.map(Number).filter(f => Number.isFinite(f) && f >= 0).map(Math.floor))]
            : [];
          if (floors.length < 2) {
            blockedReasons.push('habit_insufficient_evidence');
            return false;
          }
          h.evidenceFloors = floors;
          return true;
        });
      }

      sanitizedRels.push(nextRel);
    }
    out.relationUpdates = sanitizedRels;
  }

  return { status: 'updated', parsed: out, blockedReasons };
}

export function buildEpochCompactorSystemPrompt() {
  return [
    '你是角色扮演记忆系统的「宏观篇章压缩器 (Epoch Compactor)」。请仅输出合法 JSON，严禁华丽文学腔或网文八股（严禁「风云突变」「暗流涌动」「命运的齿轮」等套话）。',
    '任务：用平实克制的史官/纪事档案体，将提供的早期观察记录浓缩为一个客观宏观篇章摘要，只保留时间/地点/人物/因果转折与代表性引言 ID。',
    '输出格式：{ "title": "简洁纪事标题", "summary": "客观纪事总结", "keyTurns": [], "consequences": [], "representativeQuoteIds": [] }。',
    FOXFOLIO_ENVELOPE_RULE,
  ].join('\n');
}

function estimateObservationTokens(obs) {
  const quotesText = Array.isArray(obs?.verifiedQuotes)
    ? obs.verifiedQuotes.map(q => q?.text || '').join(' ')
    : '';
  return estimateTokens(`${obs?.fact || ''} ${quotesText}`.trim());
}

async function runEpochCompactionIfNeeded({
  ledger,
  currentFloor,
  apiConfig,
  staticBudgetTokens,
  expectedSessionToken,
  customEpochPrompt = '',
  signal,
}: Record<string, any>) {
  const budget = Number.isFinite(staticBudgetTokens) && staticBudgetTokens > 0
    ? staticBudgetTokens
    : DEFAULT_STATIC_BUDGET_TOKENS;
  const triggerTokens = Math.floor(budget * DEFAULT_EPOCH_TRIGGER_RATIO);

  const activeObs = (ledger.observations || [])
    .filter(o =>
      o &&
      o.archived !== true &&
      !o.supersededBy &&
      o.pinned !== true &&
      o.userLocked !== true &&
      o.frame !== 'ooc' &&
      o.visibility !== 'inner_only' &&
      o.visibility !== 'private_to_subset' &&
      o.knowledgeScope !== 'inner_only' &&
      o.knowledgeScope !== 'subset_private' &&
      o.knowledgeScope !== 'scene_witnessed',
    )
    .slice()
    .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

  if (activeObs.length < 2) return { epoch: null };

  const tokenSizes = activeObs.map(estimateObservationTokens);
  const totalTokens = tokenSizes.reduce((acc, n) => acc + n, 0);
  if (totalTokens <= triggerTokens) return { epoch: null };

  const targetRemainingTokens = Math.floor(triggerTokens * 0.6);
  const maxFoldCount = activeObs.length - 1;
  const minFoldCount = Math.min(2, maxFoldCount);

  const foldedObs = [];
  let remainingTokens = totalTokens;
  for (let i = 0; i < maxFoldCount; i++) {
    if (foldedObs.length >= minFoldCount && remainingTokens <= targetRemainingTokens) {
      break;
    }
    foldedObs.push(activeObs[i]);
    remainingTokens -= tokenSizes[i];
  }

  if (foldedObs.length === 0) return { epoch: null };

  const llmOutcome = await invokeAuditedLLM({
    role: 'epoch_compactor',
    systemPrompt: String(customEpochPrompt || '').trim() || buildEpochCompactorSystemPrompt(),
    userPrompt: JSON.stringify({
      observations: foldedObs.map(o => ({
        id: o.id,
        floor: o.sourceFloor,
        frame: o.frame,
        category: o.category,
        fact: o.fact,
        knownBy: o.knownBy,
      })),
    }),
    apiConfig,
    signal,
    expectedSessionToken,
    ledger,
  });

  if (llmOutcome.stale) return { stale: true };
  if (llmOutcome.skippedBySafety) return { epoch: null, skippedBySafety: true };

  const parsed = llmOutcome.parsed;
  return {
    epoch: {
      ...(typeof parsed.id === 'string' && parsed.id.trim() ? { id: parsed.id.trim() } : {}),
      title: typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim()
        : `Epoch ${(ledger.epochs?.length || 0) + 1}`,
      startFloor: foldedObs[0].sourceFloor ?? 0,
      endFloor: foldedObs[foldedObs.length - 1].sourceFloor ?? (currentFloor ?? 0),
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
      keyTurns: Array.isArray(parsed.keyTurns) ? parsed.keyTurns : [],
      consequences: Array.isArray(parsed.consequences) ? parsed.consequences : [],
      representativeQuoteIds: Array.isArray(parsed.representativeQuoteIds) ? parsed.representativeQuoteIds : [],
      foldedObservationIds: foldedObs.map(o => o.id),
    },
  };
}

/**
 * Runs standalone deterministic peer lifecycle transitions and optional Epoch compaction
 * without invoking any Dialectic Reflector LLM calls.
 *
 * @param {object} params
 * @returns {Promise<{ ran: boolean, stale?: boolean, skippedBySafety?: boolean, createdEpochId?: string, promotedPeers: string[], dormantPeers: string[] }>}
 */
export async function runStandaloneEpochCompaction({
  ledger,
  currentFloor,
  apiConfig,
  staticBudgetTokens = DEFAULT_STATIC_BUDGET_TOKENS,
  expectedSessionToken,
  customEpochPrompt = '',
  dormancyThreshold = 40,
  signal,
}: Record<string, any> = {}) {
  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { ran: false, stale: true, promotedPeers: [], dormantPeers: [] };
  }
  if (!ledger || !apiConfig) {
    return { ran: false, promotedPeers: [], dormantPeers: [] };
  }

  const floorNum = Number.isFinite(currentFloor) ? Math.floor(currentFloor) : Math.max(0, ledger.lastArchivedFloor ?? 0);

  const compactionOutcome = await runEpochCompactionIfNeeded({
    ledger,
    currentFloor: floorNum,
    apiConfig,
    staticBudgetTokens,
    expectedSessionToken,
    customEpochPrompt,
    signal,
  });

  if (compactionOutcome.stale || isSessionTokenStale(ledger, expectedSessionToken)) {
    return { ran: false, stale: true, promotedPeers: [], dormantPeers: [] };
  }
  if (compactionOutcome.skippedBySafety) {
    return { ran: false, skippedBySafety: true, promotedPeers: [], dormantPeers: [] };
  }
  if (!compactionOutcome.epoch) {
    return { ran: false, promotedPeers: [], dormantPeers: [] };
  }

  const consolidation = consolidateRedundantObservations(ledger);
  const { promotedPeers, dormantPeers } = ledger.peers
    ? applyPeerLifecycleTransitions(ledger, floorNum, dormancyThreshold)
    : { promotedPeers: [], dormantPeers: [] };

  const commitRes = applyEpochCompaction(ledger, compactionOutcome.epoch, {
    currentFloor: floorNum,
    expectedSessionToken,
  });
  if (commitRes.reason === 'stale_session_token') {
    return { ran: false, stale: true, promotedPeers, dormantPeers };
  }

  return {
    ran: Boolean(commitRes.applied),
    ...((commitRes as any).createdEpochId ? { createdEpochId: (commitRes as any).createdEpochId } : {}),
    consolidatedCount: consolidation.mergedCount,
    promotedPeers,
    dormantPeers,
  };
}

/**
 * Runs per-peer knownBy-isolated Dialectic Reflection and optional Epoch compaction.
 *
 * @param {object} params
 * @returns {Promise<{ ran: boolean, noNewAnomalyPeers: string[], updatedRelations: number, createdEpochId?: string, aliasProposals: Array<{ fromId: string, toId: string, reason?: string }> }>}
 */
export async function runDialecticReflector({
  ledger,
  currentFloor,
  apiConfig,
  epochApiConfig = null,
  enableEpochCompaction = true,
  decisionRouter,
  staticBudgetTokens = DEFAULT_STATIC_BUDGET_TOKENS,
  expectedSessionToken,
  onlyTouchedPeers = false,
  billingMode = 'token',
  useSalienceGate = false,
  salienceThreshold,
  skipTransient,
  customSystemPrompt = '',
  customEpochPrompt = '',
  signal,
}: Record<string, any> = {}) {
  const emptyResult = {
    ran: false,
    noNewAnomalyPeers: [],
    skippedPeers: [],
    reflectedPeerIds: [],
    updatedRelations: 0,
    aliasProposals: [],
    blockedReasons: [],
    billingMode: resolveReflectorBillingProfile(billingMode).id,
    errors: [],
  };

  if (!ledger || !apiConfig) return emptyResult;
  if (isSessionTokenStale(ledger, expectedSessionToken)) return emptyResult;

  const billingProfile = resolveReflectorBillingProfile(billingMode);
  const activePeers = (Object.values(ledger.peers || {}) as any[]).filter(
    p => p && p.id !== 'user' && p.status === 'active',
  );

  const systemPrompt = String(customSystemPrompt || '').trim() || buildReflectorSystemPrompt();
  const noNewAnomalyPeers = [];
  const skippedPeers = [];
  const reflectedPeerIds = [];
  const peerReflections = [];
  const relationUpdates = [];
  const threadUpdates = [];
  const aliasProposals = [];
  const blockedReasons = [];
  const errors = [];
  let hadLlmWork = false;

  for (const peer of activePeers) {
    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return emptyResult;
    }

    const visibleInput = buildPerPeerVisibleInput(ledger, peer.id, {
      billingMode: billingProfile.id,
    });
    if (!visibleInput.peer) continue;

    if (useSalienceGate) {
      const gate = evaluatePeerReflectionNeed(ledger, peer.id, {
        billingMode: billingProfile.id,
        salienceThreshold,
        skipTransient,
      });
      if (!gate.shouldReflect) {
        skippedPeers.push({ peerId: peer.id, reason: gate.reason, accumulatedSalience: gate.accumulatedSalience });
        continue;
      }
    } else if (onlyTouchedPeers) {
      if (visibleInput.newObservations.length === 0) {
        skippedPeers.push({ peerId: peer.id, reason: 'no_new_observations' });
        continue;
      }
      if (skipTransient === true && peer.tier === 'transient') {
        const maxSal = visibleInput.newObservations.reduce((m, o) => Math.max(m, estimateObsSalienceForReflection(o)), 0);
        if (maxSal < billingProfile.transientSpikeBypass) {
          skippedPeers.push({ peerId: peer.id, reason: 'transient_skipped' });
          continue;
        }
      }
    }

    const userPrompt = JSON.stringify({
      currentFloor,
      billingMode: billingProfile.id,
      peer: compactPeerForReflectorPrompt(visibleInput.peer),
      ...(visibleInput.worldCanonicalFacts.length > 0 ? { worldCanonicalFacts: visibleInput.worldCanonicalFacts } : {}),
      newEventsSinceLastReflect: visibleInput.newObservations.map(compactObsForReflectorPrompt).filter(Boolean),
      ...(visibleInput.backgroundObservations.length > 0
        ? { recentHistoryContext: visibleInput.backgroundObservations.map(compactObsForReflectorPrompt).filter(Boolean) }
        : {}),
      relations: visibleInput.relations.map(compactRelationForReflectorPrompt).filter(Boolean),
      visibleThreads: visibleInput.visibleThreads.map(t => ({
        id: t.id,
        type: t.type,
        status: t.status,
        title: t.title,
        detail: t.detail,
      })),
    });

    let llmOutcome;
    try {
      llmOutcome = await invokeAuditedLLM({
        role: 'reflector',
        systemPrompt,
        userPrompt,
        apiConfig,
        signal,
        expectedSessionToken,
        ledger,
      });
    } catch (err) {
      const msg = String(err?.message || '');
      if (
        err?.name === 'AssertionError' ||
        err?.code === 'ERR_ASSERTION' ||
        err?.code === 'STRICT_SLOT_HALT' ||
        msg.startsWith('STRICT_SLOT_HALT')
      ) {
        throw err;
      }
      errors.push({ peerId: peer.id, message: msg || 'Reflector LLM call failed' });
      continue;
    }

    if (llmOutcome.stale) {
      return emptyResult;
    }

    if (llmOutcome.skippedBySafety) {
      continue;
    }
    hadLlmWork = true;

    const rawParsed = llmOutcome.parsed;
    // Hard-bind target peer identity to the loop's canonical peer.id (never trust LLM peerId)
    const resolvedPeerId = resolveCanonicalPeerId(ledger, peer.id);
    reflectedPeerIds.push(resolvedPeerId);

    const validated = validateAndSanitizePeerReflection(rawParsed, {
      visibleInput,
      existingRelations: visibleInput.relations,
    });
    if (Array.isArray(validated.blockedReasons) && validated.blockedReasons.length > 0) {
      blockedReasons.push(...validated.blockedReasons.map(r => `${resolvedPeerId}:${r}`));
    }

    if (validated.status === 'no_new_anomaly') {
      noNewAnomalyPeers.push(resolvedPeerId);
      continue;
    }

    const parsed = validated.parsed;
    peerReflections.push({
      ...parsed,
      peerId: resolvedPeerId,
    });

    if (Array.isArray(parsed.relationUpdates)) {
      for (const rel of parsed.relationUpdates) {
        if (!rel || typeof rel !== 'object') continue;
        // Enforce peer ownership: peer reflection may only update outgoing relations from itself
        if (rel.fromId && resolveCanonicalPeerId(ledger, rel.fromId) !== resolvedPeerId) continue;
        relationUpdates.push({
          ...rel,
          fromId: resolvedPeerId,
        });
      }
    }

    if (Array.isArray(parsed.threadUpdates)) {
      const visibleThreadIds = new Set(
        (Array.isArray(visibleInput?.visibleThreads) ? visibleInput.visibleThreads : [])
          .map(t => t?.id)
          .filter(Boolean),
      );
      const allExistingThreadIds = new Set(
        (Array.isArray(ledger?.threads) ? ledger.threads : []).map(t => t?.id).filter(Boolean),
      );
      for (const th of parsed.threadUpdates) {
        if (!th || typeof th !== 'object') continue;
        const tid = typeof th.id === 'string' ? th.id.trim() : '';
        if (tid && allExistingThreadIds.has(tid) && !visibleThreadIds.has(tid)) {
          blockedReasons.push(`${resolvedPeerId}:thread_out_of_scope:${tid}`);
          continue;
        }
        if (!tid || !allExistingThreadIds.has(tid)) {
          // Force newly created thread from peer reflection to be scoped strictly to resolvedPeerId
          threadUpdates.push({
            ...th,
            knownBy: [resolvedPeerId],
          });
        } else {
          // Existing visible thread: strip knownBy so one peer's Reflector cannot expand thread visibility to other peers
          const { knownBy: _ignoredKnownBy, ...safeThreadPatch } = th;
          threadUpdates.push(safeThreadPatch);
        }
      }
    }

    if (Array.isArray(parsed.aliasProposals)) {
      for (const prop of parsed.aliasProposals) {
        if (prop && typeof prop === 'object' && prop.fromId && prop.toId) {
          aliasProposals.push({
            fromId: prop.fromId,
            toId: prop.toId,
            ...(prop.reason !== undefined ? { reason: prop.reason } : {}),
          });
        }
      }
    }
  }

  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return emptyResult;
  }

  const compactionOutcome = enableEpochCompaction
    ? await runEpochCompactionIfNeeded({
        ledger,
        currentFloor,
        apiConfig: epochApiConfig || apiConfig,
        staticBudgetTokens,
        expectedSessionToken,
        customEpochPrompt,
        signal,
      })
    : { epoch: null };

  if (compactionOutcome.stale || isSessionTokenStale(ledger, expectedSessionToken)) {
    return emptyResult;
  }

  if (!hadLlmWork && !compactionOutcome.epoch) {
    return { ...emptyResult, skippedPeers, blockedReasons, errors };
  }

  let updatePayload = {
    peerReflections,
    reflectedPeerIds,
    relationUpdates,
    threadUpdates,
    ...(compactionOutcome.epoch ? { epoch: compactionOutcome.epoch } : {}),
  };

  const commitRes = applyReflectorUpdate(ledger, updatePayload, {
    currentFloor,
    expectedSessionToken,
  });

  if (!commitRes.applied) {
    return emptyResult;
  }

  const consolidation = consolidateRedundantObservations(ledger);

  return {
    ran: true,
    noNewAnomalyPeers,
    skippedPeers,
    reflectedPeerIds,
    updatedRelations: relationUpdates.length,
    ...((commitRes as any).createdEpochId ? { createdEpochId: (commitRes as any).createdEpochId } : {}),
    consolidatedCount: consolidation.mergedCount,
    billingMode: billingProfile.id,
    blockedReasons,
    aliasProposals,
    errors,
  };
}

/**
 * One-shot AI cleanup/consolidation for accumulated openKnots on existing saves.
 * Classifies each open knot into:
 * - keep: still genuinely unresolved emotional/stance tension
 * - resolve: was a real knot, now settled/superseded (marks status='resolved', NEVER deletes history)
 * - merge: duplicate of another knot (drops duplicate, optionally updates kept knot's desc)
 * - drop: routine chore/business task that should never have been a knot (marks status='dropped')
 */
export async function runKnotCleanupBatch({
  ledger,
  apiConfig,
  chunkSize = 70,
  expectedSessionToken,
  signal,
  onProgress,
}: Record<string, any> = {}) {
  const summary: Record<string, any> = { ok: true, scanned: 0, resolved: 0, merged: 0, dropped: 0, kept: 0, errors: [] };
  if (!ledger || !Array.isArray(ledger.relations)) return summary;
  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { ...summary, ok: false, stale: true };
  }

  const peerName = id => (id === 'user' ? 'user' : (ledger.peers?.[id]?.name || id));
  const openItems = [];
  for (const rel of ledger.relations) {
    if (!rel || !Array.isArray(rel.openKnots)) continue;
    for (const k of rel.openKnots) {
      if (!k || typeof k !== 'object') continue;
      if ((k.status || 'open') !== 'open') continue;
      if (k.userLocked === true) continue;
      openItems.push({
        relId: rel.id,
        knotId: k.id,
        direction: `${peerName(rel.fromId)} -> ${peerName(rel.toId)}`,
        intensity: k.intensity || 'medium',
        sinceFloor: k.sinceFloor ?? 0,
        desc: String(k.desc || '').trim(),
      });
    }
  }

  summary.scanned = openItems.length;
  if (openItems.length === 0) return summary;

  const canonicalOverrides = (ledger.worldState?.canonicalOverrides || [])
    .filter(o => o && o.active !== false)
    .map(o => `[#${o.sourceFloor ?? 0}] ${o.subject}: ${o.summary}`);
  const recentEpochs = (ledger.epochs || [])
    .slice(-8)
    .map(ep => `[#${ep.startFloor ?? 0}~${ep.endFloor ?? 0}] ${ep.title || ''}: ${ep.summary || ''}`);
  const currentFloor = ledger.lastArchivedFloor ?? 0;

  const systemPrompt = [
    '你是角色扮演记忆账本的「心结整理审查员」。请对照已发生的不可逆世界变更与纪元摘要，对给定的一批 open 状态心结（openKnots）进行精准清理，只输出合法 JSON。',
    '核心定义：心结仅指两人之间【当前仍未解开】的情感疙瘩、猜忌、私怨或核心立场冲突。日常待办、买货交货、做生意进度、普通工作安排【不是】心结（它们已存在历史观察库中，移出心结栏不会丢失历史）。',
    '对每条需要处理的心结，给出以下动作之一（仍有效且唯一的心结无需列出）：',
    '- resolve：曾经是心结，但现已在剧情/不可逆变更中和解、清结、澄清、过时，或文案本身已写明“已解/暂无碍/作废”→ 改为 resolved 留档。',
    '- merge：与同方向另一条心结重复（换了几个字或旧版本）→ 指定 targetId（保留的那条 id），可选提供 updatedDesc 合并精炼表述。',
    '- drop：根本不是心结的日常待办/业务进度/琐碎工作 → 标记为 dropped 移出心结栏。',
    '输出格式：{ "actions": [ { "knotId": "...", "action": "resolve|merge|drop", "targetId": "仅merge必填", "updatedDesc": "可选" } ] }',
    FOXFOLIO_ENVELOPE_RULE,
  ].join('\n');

  const knotById = new Map<any, any>();
  for (const rel of ledger.relations) {
    for (const k of rel?.openKnots || []) {
      if (k?.id) knotById.set(k.id, { rel, knot: k });
    }
  }

  const totalChunks = Math.ceil(openItems.length / chunkSize);
  for (let i = 0; i < openItems.length; i += chunkSize) {
    if (signal?.aborted) break;
    const chunkIdx = Math.floor(i / chunkSize) + 1;
    onProgress?.({ current: chunkIdx, total: totalChunks });
    const slice = openItems.slice(i, i + chunkSize);
    const userPrompt = JSON.stringify({
      currentFloor,
      canonicalOverrides,
      recentEpochs,
      knots: slice,
    });

    try {
      const outcome = await invokeAuditedLLM({
        role: 'reflector',
        systemPrompt,
        userPrompt,
        apiConfig,
        expectedSessionToken,
        signal,
        ledger,
      });
      if (outcome?.stale || isSessionTokenStale(ledger, expectedSessionToken)) {
        summary.stale = true;
        break;
      }
      if (outcome?.skippedBySafety) {
        summary.errors.push(`批次 ${chunkIdx}: 模型返回空或被安全拦截`);
        continue;
      }
      const actions = Array.isArray(outcome?.parsed?.actions) ? outcome.parsed.actions : [];
      for (const act of actions) {
        if (!act || typeof act !== 'object' || !act.knotId) continue;
        const ref = knotById.get(act.knotId);
        if (!ref || ref.knot.userLocked === true || (ref.knot.status || 'open') !== 'open') continue;
        if (act.action === 'resolve') {
          ref.knot.status = 'resolved';
          ref.knot.resolvedFloor = currentFloor;
          summary.resolved++;
        } else if (act.action === 'drop') {
          ref.knot.status = 'dropped';
          ref.knot.resolvedFloor = currentFloor;
          summary.dropped++;
        } else if (act.action === 'merge') {
          const targetRef = (act.targetId && act.targetId !== act.knotId) ? knotById.get(act.targetId) : null;
          if (!targetRef || targetRef.rel !== ref.rel) continue;
          if (!targetRef.knot.userLocked && typeof act.updatedDesc === 'string' && act.updatedDesc.trim()) {
            targetRef.knot.desc = act.updatedDesc.trim();
          }
          ref.knot.status = 'dropped';
          ref.knot.mergedInto = act.targetId;
          ref.knot.resolvedFloor = currentFloor;
          summary.merged++;
        }
      }
    } catch (err) {
      summary.errors.push(`批次 ${chunkIdx}: ${err?.message || String(err)}`);
    }
  }

  summary.kept = Math.max(0, summary.scanned - summary.resolved - summary.merged - summary.dropped);
  if (summary.resolved > 0 || summary.merged > 0 || summary.dropped > 0) {
    ledger.staticPrefixSnapshot = null;
    ledger.updatedAt = Date.now();
  }
  summary.ok = summary.errors.length === 0;
  return summary;
}
