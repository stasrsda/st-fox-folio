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

import { cleanChatRange } from './regex-cleaner.js';
import {
  annotateMessagesForExtraction,
  verifyAndResolveQuotes,
  computeFingerprint,
  normalizeTextForCompare,
} from './message-key.js';
import { estimateTokens } from './local-search.js';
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
  const visited = new Set();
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
}) {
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
  const seenKeys = new Set();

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
      const entrySpeaker = typeof entry === 'object' ? entry.speaker : undefined;
      const entryText = typeof entry === 'string' ? entry : String(entry?.text ?? '');
      const isSentenceRef = typeof entry === 'string' && (
        floorSentenceMap?.has(entry.trim()) ||
        /^M\d+\.S\d+(?:-(?:M\d+\.)?S\d+)?$/.test(entry.trim())
      );
      const quoteProbe = (typeof entry === 'string' && !isSentenceRef) ? { text: entry } : entry;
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
    const refRes = verifyAndResolveQuotes(rawRefs, floorSentenceMap, perFloorItemsByUid);
    for (const vq of refRes.verifiedQuotes) {
      pushUniqueQuote({
        speaker: vq.speaker || floorItem.speaker,
        text: vq.text,
        floor: floorItem.floor,
        verified: true,
        via: vq.via,
      });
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
  }
  return draft;
}

function normalizeFloorDraft(rawDelta, floorItem, floorSentenceMap, perFloorItemsByUid) {
  const safe = rawDelta && typeof rawDelta === 'object' ? rawDelta : {};
  const frame = normalizeFrame(safe.frame, 'present');

  const rawObs = Array.isArray(safe.observations)
    ? safe.observations
    : (Array.isArray(safe.observations_add) ? safe.observations_add : []);

  const seenFloorFacts = new Set();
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

  const draft = {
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

  return enforceNonPresentGuard(draft);
}

async function consultDecisionRouter({
  decisionRouter,
  floorText,
  draft,
  presentPeers,
  isBackfill,
  signal,
}) {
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

export function buildObserverSystemPrompt(isMultiFloor = true, { progressClocksEnabled = false } = {}) {
  const lines = [
    '你是角色扮演记忆系统的「异步观察员 (Observer)」。请严格基于给定的已清洗楼层文本提取客观事实增量，仅输出合法 JSON，严禁输出文学描写、抒情套话或多余解释。',
    '核心规则：',
    '1. 严禁虚构台词或引用：优先使用句子编号 quoteRefs（如 "M0.S1"），若提供 quotes 则必须逐字摘自正文，不得改写或引用被剥离的思考内容。',
    '2. 严格区分叙述框架 frame：present（当前主线现实）、dream（梦境）、flashback（回忆/闪回）、hypothetical（假设/推演）、ooc（场外）。非 present 楼层严禁输出 worldUpdates 或 customTableOps。',
    '3. 严格标注信息边界 visibility（spoken | private_to_subset | inner_only）与 knownBy（确切知晓该事实的角色 ID 列表，含 "user"）。若未在 knownBy 中的角色对该事实持有误信/传闻/推断，请填写可选字段 beliefOverrides（{ "<peerId>": { "content": "该角色误以为/听到的版本", "sourceType": "rumor_false|hearsay|inferred|distorted" } }）；若已获真相的知情角色另听闻冲突传闻，请填写可选字段 conflictRumors（{ "<peerId>": [{ "content": "冲突传闻内容", "sourceType": "hearsay|rumor_false" }] }）。若本楼新事实明确替代/推翻某条过时状态或旧事实，可填写可选字段 supersedesObsIds（["obs_旧ID"]）；若某角色此前的误信/假传闻在本楼被澄清，可填写可选字段 resolvesBeliefs（[{ "obsId": "obs_旧ID", "peerIds": ["peer_id"] }]）。',
    '4. 档案白话硬规范（禁八股）：fact、心境、态度、心结必须用平实客观的史官/刑侦档案短语，只记录具体言行、筹码与立场，严禁网文腔、成语堆砌或心理套话（❌「心中五味杂陈」「神色莫测」「一丝不易察觉的涟漪」→ ✅「因药库欠银戒备，暂观望」「当面答应借粮，要求三日后立字据」）。',
    '5. observations[] 每项必填字段：{ "id": "obs_<楼层>_<序号>", "category": "event|promise|secret|state", "frame": "present", "visibility": "spoken|private_to_subset|inner_only", "knownBy": ["user", ...], "fact": "必填，一句完整客观事实摘要（严禁留空或改用其他字段名）", "quoteRefs": ["M0.S1"] }；可选字段："salience": 0.0~1.0（情感/剧情冲击度，日常 0.2~0.4，定情/背叛/生死/立誓等里程碑 0.85~1.0）、"causedBy": ["obs_源头ID"]（仅当本事件明确由某条已知旧观察直接引发时填写因果链 ID，日常无需硬填）。短用户消息（1~2句）最多提炼 1 条观察，严禁拆成重复条目。peerSignals[] 每项必须使用 "id"（优先复用 knownPeers 中的 id）和 "name"（角色名），不得改用 peerId 或留空；可选内置字段 "appearance"（外貌、衣着、饰物与体态详细特征：若该角色为新人物，或 knownPeers 中其 hasAppearance 为 false 且本楼出场/提及并在 matchedWorldbookEntries 或正文中有外貌设定，请尽量完整摘录填入；若 hasAppearance 已为 true，仅在发生换装/受伤/体态演变时更新完整新状态，系统会自动留存历史变化，无变化时请留空不输出）；剧情中新出现且有正式姓名/明确身份的新人物可自动收录（默认 tier: "transient"），无名龙套（如「两个婆子」「路人」「衙役甲」）严禁建档。更新 customTableOps 中的长文本描写列时，已有详尽描写仅追加/更新变化，切勿覆盖缩写成一句概括。',
    '6. 世界演化与不可逆变更：worldUpdates 可包含 sceneState、locations、factions、items（可带 status 字段标记现状如 active/destroyed/disbanded/lost，系统自动留存变更历史）以及 canonicalOverrides[]（仅当发生推翻开局世界书设定的不可逆重大现实变化时输出，如重要人物死亡、城池陷落、势力覆灭、主角身份/官职巨变：{ "subject": "实体名", "category": "death|faction|location|status|rule", "summary": "一句客观既定事实" }，日常小事切勿填入）。新建或更新涉及 "user" 的 relations 时，必须填写简短明确的身份关系标签 "label"（如「养弟」「药铺伙计」「结拜大哥」「未婚妻」「县衙同僚」），严禁留空，以防写文 AI 混淆人物身份称呼。',
  ];
  if (progressClocksEnabled) {
    lines.push('7. 离线势力进度钟（已开启）：worldUpdates.clockUpdates[] 可根据本批次的时间跨度与局势演变，推进/回退已有 activeClocks 或新建关键暗线时钟：{ "id": "已有ID或留空新建", "name": "暗线名", "owner": "关联势力", "delta": 1, "max": 6, "triggerEffect": "满格后果", "status": "active|paused|cancelled", "note": "推进/变化原因" }。仅在时间明显流逝或相关局势推进时才变动，无进展则不输出。');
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
  const presentPeerTerms = new Set();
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

function buildObserverUserPrompt({ ledger, batchItems, annotatedText, mvuDeltasByFloor, worldInfoEntries = [], progressClocksEnabled = false }) {
  const knownPeers = Object.values(ledger?.peers || {})
    .filter(p => p && p.status !== 'merged')
    .map(p => ({
      id: p.id,
      name: p.name,
      aliases: p.aliases || [],
      tier: p.tier,
      hasAppearance: Boolean(p.appearance && String(p.appearance).trim()),
    }));

  const customTableSchemas = Object.values(ledger?.customTables || {})
    .filter(t => t?.schema)
    .map(t => ({
      tableId: t.schema.tableId,
      name: t.schema.name,
      primaryKey: t.schema.primaryKey,
      columns: (t.schema.columns || []).map(c => c.key),
    }));

  const mvuContext = {};
  if (mvuDeltasByFloor) {
    for (const item of batchItems) {
      const delta = mvuDeltasByFloor instanceof Map
        ? mvuDeltasByFloor.get(item.floor)
        : mvuDeltasByFloor[item.floor];
      if (delta !== undefined) mvuContext[item.floor] = delta;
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

  return JSON.stringify({
    floors: batchItems.map(item => item.floor),
    annotatedText,
    knownPeers,
    presentPeers: ledger?.worldState?.sceneState?.presentPeers || [],
    customTableSchemas,
    ...(existingCanonicalOverrides.length > 0 ? { existingCanonicalOverrides } : {}),
    ...(activeClocks.length > 0 ? { activeClocks } : {}),
    ...(matchedWorldbookEntries ? { matchedWorldbookEntries } : {}),
    ...(Object.keys(mvuContext).length > 0 ? { mvuDeltasByFloor: mvuContext } : {}),
  });
}

const OBSERVER_RECOGNIZED_ROOT_KEYS = [
  'floors',
  'frame',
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
  const byFloor = new Map();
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

/**
 * Strictly isolates ledger state visible to a single peer.
 * Never exposes `inner_only` observations, other peers' secrets/relations,
 * or threads where `peerId` is absent from `knownBy`.
 *
 * @param {object} ledger
 * @param {string} peerId
 * @returns {{ peer: object|null, visibleObservations: Array<object>, relations: Array<object>, visibleThreads: Array<object> }}
 */
export function buildPerPeerVisibleInput(ledger, peerId) {
  if (!ledger || !peerId) {
    return { peer: null, visibleObservations: [], relations: [], visibleThreads: [] };
  }

  const canonicalId = resolveCanonicalPeerId(ledger, peerId);
  const rawPeer = ledger.peers?.[canonicalId] || null;
  if (!rawPeer) {
    return { peer: null, visibleObservations: [], relations: [], visibleThreads: [] };
  }

  const visibleObservations = [];
  for (const obs of ledger.observations || []) {
    if (!obs || obs.archived === true || obs.visibility === 'inner_only' || Boolean(obs.supersededBy)) continue;
    const kb = Array.isArray(obs.knownBy) ? obs.knownBy : [];
    const knowsTruth = kb.includes(canonicalId);
    const override = obs.beliefOverrides && Object.prototype.hasOwnProperty.call(obs.beliefOverrides, canonicalId)
      ? obs.beliefOverrides[canonicalId]
      : null;

    if (knowsTruth) {
      const projected = deepClone(obs);
      delete projected.beliefOverrides;
      delete projected.conflictRumors;
      delete projected._resolvedBeliefBackups;
      const peerRumors = obs.conflictRumors && Object.prototype.hasOwnProperty.call(obs.conflictRumors, canonicalId)
        ? obs.conflictRumors[canonicalId]
        : null;
      if (Array.isArray(peerRumors) && peerRumors.length > 0) {
        projected.peerConflictRumors = deepClone(peerRumors);
      }
      visibleObservations.push(projected);
    } else if (override && typeof override === 'object' && typeof override.content === 'string' && override.content.trim()) {
      const projected = deepClone(obs);
      projected.fact = override.content.trim();
      projected.beliefSourceType = override.sourceType || 'distorted';
      projected.isDistortedBelief = true;
      projected.verifiedQuotes = [];
      projected.claims = [];
      projected.knownBy = [canonicalId];
      delete projected.beliefOverrides;
      delete projected.conflictRumors;
      delete projected._resolvedBeliefBackups;
      visibleObservations.push(projected);
    }
  }

  const relations = (ledger.relations || [])
    .filter(rel => rel && rel.fromId === canonicalId)
    .map(rel => deepClone(rel));

  const visibleThreads = (ledger.threads || [])
    .filter(th => th && Array.isArray(th.knownBy) && th.knownBy.includes(canonicalId))
    .map(th => deepClone(th));

  return {
    peer: deepClone(rawPeer),
    visibleObservations,
    relations,
    visibleThreads,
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
} = {}) {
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

  for (const f of targetFloors) {
    const row = cleanedByFloor.get(f);
    if (!row) continue;
    const msg = chat[f];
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
    });
  }

  if (eligibleItems.length === 0) return result;

  const effectiveBatchSize = Math.max(1, Math.floor(Number(batchSize) || DEFAULT_OBSERVER_BATCH_SIZE));
  for (let start = 0; start < eligibleItems.length; start += effectiveBatchSize) {
    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return result;
    }

    const batchItems = eligibleItems.slice(start, start + effectiveBatchSize);
    const batchFloors = batchItems.map(item => item.floor);
    const { annotatedText, sentenceMap } = annotateMessagesForExtraction(batchItems);
    const itemByFloor = new Map(batchItems.map(item => [item.floor, item]));

    const systemPrompt = String(customSystemPrompt || '').trim() || buildObserverSystemPrompt(batchItems.length > 1, { progressClocksEnabled });
    const userPrompt = buildObserverUserPrompt({
      ledger,
      batchItems,
      annotatedText,
      mvuDeltasByFloor,
      worldInfoEntries,
      progressClocksEnabled,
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

    if (llmOutcome.stale) {
      return result;
    }

    if (llmOutcome.skippedBySafety) {
      for (const item of batchItems) {
        if (isSessionTokenStale(ledger, expectedSessionToken)) {
          return result;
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
      const perFloorSentenceMap = new Map();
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

      if (!audit.proceed) {
        result.errors.push({ floor: floorNum, message: audit.rejectReason });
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
      }
    }
  }

  return result;
}

export function buildReflectorSystemPrompt() {
  return [
    '你是角色扮演记忆系统的「克制型辩证反思器 (Restrained Dialectic Reflector)」。请仅输出合法 JSON，严禁使用华丽辞藻、文学腔、煽情修辞或过度戏剧化推断（no purple prose or melodramatic narration）。',
    '核心原则：',
    '1. 严格克制：仅依据当前角色可见的 observations、relations 和 threads 进行客观审视。若没有真实的新增矛盾、立场转变或未解心结，必须直接输出 { "peerId": "...", "status": "no_new_anomaly" }，严禁强行编造冲突、怀疑或心结。',
    '2. 信息隔离：你只能使用本次输入中提供的该角色已知信息，不得臆测其不知情的秘密。',
    '3. 档案白话硬规范（禁 AI 八股）：currentMindset、surfaceAttitude、innerAttitude 必须为 15 字以内的白话档案短语，只写明确动机、顾虑或行为立场；严禁一切网文/心理描写套话与抽象成语（❌「心中泛起一丝不易察觉的涟漪」「眼神微沉、五味杂陈」「暗流涌动、心绪复杂」→ ✅「因药库欠银戒备，暂观望」「表面客套，防对方赖账」「认可对方能干，愿继续合作」）。',
    '4. 若确有状态更新，输出格式为：{ "peerId": "...", "status": "updated", "currentMindset": "≤15字白话短语", "summary": "可选精炼事实摘要", "epistemicNotes": [], "relationUpdates": [{ "fromId": "...", "toId": "...", "label": "可选；涉及user且原label为空时必填简短身份关系如药铺伙计/养弟/县衙同僚", "surfaceAttitude": "≤15字白话短语", "innerAttitude": "≤15字白话短语", "emotionalArc": "可选，严格依据既有亲疏关系与真实剧情归纳的客观演变（严禁套用‘初遇戒备’等固定模板）", "openKnots": [{ "id": "已有ID或留空新建", "desc": "心结内容", "intensity": "low|medium|high", "status": "open|resolved|dropped" }] }], "threadUpdates": [], "aliasProposals": [{ "fromId": "...", "toId": "...", "reason": "..." }] }。',
    '5. 心结（openKnots）严格约束：心结只记录两人之间真实存在的情感疙瘩、猜忌、私怨或核心立场冲突，【严禁】把日常待办、买货交货、做生意进度、普通工作安排塞进心结！若既有 relations[].openKnots 中某条心结已在剧情中和解、澄清、过时或已解决，必须带上它的原 id 输出 { "id": "knot_xxx", "status": "resolved" } 主动解开；若已有同类心结，严禁换个措辞重复新建；每条有向关系的未解心结通常应控制在 2~3 条以内。',
    '6. 认知盲区（epistemicNotes）正向填写规范：该字段专门补充该角色当前存在的 3 类信息差（每角色通常 0~2 条，已知事实已由 observations.knownBy 自动管理）。正例：① 尚不知情 → "尚不知主角在西门作坊私铸暗甲"；② 被人隐瞒 → "被周氏隐瞒了和济堂曾欠安庆周记四十三两一事"；③ 误以为/听信假消息 → "误以为和济堂仍在亏本欠债"。若该角色目前没有以上 3 类信息差，直接输出 "epistemicNotes": []。',
    `7. ${FOXFOLIO_ENVELOPE_RULE}`,
  ].join('\n');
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
}) {
  const budget = Number.isFinite(staticBudgetTokens) && staticBudgetTokens > 0
    ? staticBudgetTokens
    : DEFAULT_STATIC_BUDGET_TOKENS;
  const triggerTokens = Math.floor(budget * DEFAULT_EPOCH_TRIGGER_RATIO);

  const activeObs = (ledger.observations || [])
    .filter(o => o && o.archived !== true)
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
} = {}) {
  if (isSessionTokenStale(ledger, expectedSessionToken)) {
    return { ran: false, stale: true, promotedPeers: [], dormantPeers: [] };
  }
  if (!ledger || !apiConfig) {
    return { ran: false, promotedPeers: [], dormantPeers: [] };
  }

  const floorNum = Number.isFinite(currentFloor) ? Math.floor(currentFloor) : Math.max(0, ledger.lastArchivedFloor ?? 0);
  const consolidation = consolidateRedundantObservations(ledger);
  const { promotedPeers, dormantPeers } = ledger.peers
    ? applyPeerLifecycleTransitions(ledger, floorNum, dormancyThreshold)
    : { promotedPeers: [], dormantPeers: [] };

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
    return { ran: false, stale: true, promotedPeers, dormantPeers };
  }
  if (compactionOutcome.skippedBySafety) {
    return { ran: false, skippedBySafety: true, promotedPeers, dormantPeers };
  }
  if (!compactionOutcome.epoch) {
    return { ran: false, promotedPeers, dormantPeers };
  }

  const commitRes = applyEpochCompaction(ledger, compactionOutcome.epoch, {
    currentFloor: floorNum,
    expectedSessionToken,
  });
  if (commitRes.reason === 'stale_session_token') {
    return { ran: false, stale: true, promotedPeers, dormantPeers };
  }

  return {
    ran: Boolean(commitRes.applied),
    ...(commitRes.createdEpochId ? { createdEpochId: commitRes.createdEpochId } : {}),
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
  customSystemPrompt = '',
  customEpochPrompt = '',
  signal,
} = {}) {
  const emptyResult = {
    ran: false,
    noNewAnomalyPeers: [],
    updatedRelations: 0,
    aliasProposals: [],
    errors: [],
  };

  if (!ledger || !apiConfig) return emptyResult;
  if (isSessionTokenStale(ledger, expectedSessionToken)) return emptyResult;

  const activePeers = Object.values(ledger.peers || {}).filter(
    p => p && p.id !== 'user' && p.status === 'active',
  );

  const systemPrompt = String(customSystemPrompt || '').trim() || buildReflectorSystemPrompt();
  const noNewAnomalyPeers = [];
  const peerReflections = [];
  const relationUpdates = [];
  const threadUpdates = [];
  const aliasProposals = [];
  const errors = [];
  let hadLlmWork = false;

  const lastReflFloor = Number.isInteger(ledger.lastReflectorFloor) ? ledger.lastReflectorFloor : -1;
  for (const peer of activePeers) {
    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return emptyResult;
    }

    const visibleInput = buildPerPeerVisibleInput(ledger, peer.id);
    if (!visibleInput.peer) continue;
    if (onlyTouchedPeers) {
      const hasRelevantObs = visibleInput.visibleObservations.some(
        obs => (obs.sourceFloor ?? 0) > lastReflFloor,
      );
      if (!hasRelevantObs) continue;
    }

    const userPrompt = JSON.stringify({
      currentFloor,
      peer: visibleInput.peer,
      visibleObservations: visibleInput.visibleObservations,
      relations: visibleInput.relations,
      visibleThreads: visibleInput.visibleThreads,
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

    const parsed = llmOutcome.parsed;
    const resolvedPeerId = resolveCanonicalPeerId(ledger, parsed.peerId || peer.id);

    if (parsed.status === 'no_new_anomaly') {
      noNewAnomalyPeers.push(resolvedPeerId);
      continue;
    }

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
      for (const th of parsed.threadUpdates) {
        if (th && typeof th === 'object') threadUpdates.push(th);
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
    return { ...emptyResult, errors };
  }

  let updatePayload = {
    peerReflections,
    relationUpdates,
    threadUpdates,
    ...(compactionOutcome.epoch ? { epoch: compactionOutcome.epoch } : {}),
  };

  if (
    decisionRouter &&
    typeof decisionRouter.isEnabled === 'function' &&
    decisionRouter.isEnabled() &&
    typeof decisionRouter.auditWriteDraft === 'function'
  ) {
    const auditRes = await decisionRouter.auditWriteDraft({
      floorText: '',
      draft: deepClone(updatePayload),
      presentPeers: activePeers.map(p => p.id),
      isBackfill: false,
      signal,
    });

    if (isSessionTokenStale(ledger, expectedSessionToken)) {
      return emptyResult;
    }

    if (auditRes && !auditRes.fallback && auditRes.ok === false) {
      return {
        ran: false,
        noNewAnomalyPeers,
        updatedRelations: 0,
        aliasProposals,
      };
    }
  }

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
    updatedRelations: relationUpdates.length,
    ...(commitRes.createdEpochId ? { createdEpochId: commitRes.createdEpochId } : {}),
    consolidatedCount: consolidation.mergedCount,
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
  signal,
  onProgress,
} = {}) {
  const summary = { ok: true, scanned: 0, resolved: 0, merged: 0, dropped: 0, kept: 0, errors: [] };
  if (!ledger || !Array.isArray(ledger.relations)) return summary;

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

  const knotById = new Map();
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
        signal,
        ledger,
      });
      if (outcome?.error) {
        summary.errors.push(`批次 ${chunkIdx}: ${outcome.error}`);
        continue;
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
          if (act.targetId && act.targetId !== act.knotId) {
            const targetRef = knotById.get(act.targetId);
            if (targetRef && !targetRef.knot.userLocked && typeof act.updatedDesc === 'string' && act.updatedDesc.trim()) {
              targetRef.knot.desc = act.updatedDesc.trim();
            }
          }
          ref.knot.status = 'dropped';
          ref.knot.mergedInto = act.targetId || null;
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
