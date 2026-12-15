/**
 * Token Estimator & Local Character-Bigram Fallback Retriever (v5.2)
 * Used when:
 * 1. Event count <= 40 (skip Retriever API call to save cost/latency).
 * 2. Secondary API times out or fails (graceful degradation).
 * 3. Event catalog exceeds Retriever LLM context window (Epoch + local pre-cropping).
 */

export function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  let cjkCount = 0;
  let otherChars = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) {
      cjkCount++;
    } else {
      otherChars++;
    }
  }
  // Calibrated for modern BPE tokenizers (Claude / Gemini / DeepSeek / GPT-4o)
  return Math.ceil(cjkCount * 0.68 + otherChars * 0.28);
}

export function extractSearchGrams(text) {
  const s = String(text ?? '').toLowerCase();
  const grams = new Set();

  // Extract Latin/numeric tokens
  const words = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of words) grams.add(w);

  // Extract CJK bigrams and trigrams (strips punctuation/spaces)
  const cjkRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      grams.add(run.slice(i, i + 2));
    }
  }
  return grams;
}

export function scoreQueryOverlap(queryGrams, targetText, extraKeywords = []) {
  if (!queryGrams || queryGrams.size === 0) return 0;
  const targetGrams = extractSearchGrams(targetText);
  let hits = 0;
  for (const g of queryGrams) {
    if (targetGrams.has(g)) hits += 1;
  }
  for (const kw of extraKeywords) {
    if (!kw) continue;
    const kwLower = String(kw).toLowerCase();
    if (queryGrams.has(kwLower)) {
      hits += 2.5;
    } else {
      const kwGrams = extractSearchGrams(kwLower);
      let kwHit = 0;
      for (const kg of kwGrams) {
        if (queryGrams.has(kg)) kwHit++;
      }
      if (kwGrams.size > 0 && kwHit / kwGrams.size >= 0.5) {
        hits += 2.0;
      }
    }
  }
  return hits / Math.sqrt(queryGrams.size + 2);
}

/**
 * Local deterministic retrieval for fallback or pre-cropping.
 * Strictly ignores superseded and uncertain events.
 */
export function localRetrieve(queryContextText, state, options = {}) {
  const maxEvents = options.maxEvents ?? 4;
  const maxThreads = options.maxThreads ?? 2;
  const queryGrams = extractSearchGrams(queryContextText);
  const inSceneNames = new Set(
    Object.values(state.characters || {})
      .filter(c => c.in_scene)
      .flatMap(c => [c.name, ...(c.aliases || [])]),
  );

  const activeEvents = (state.events || []).filter(
    e => !e.superseded_by && e.certainty !== 'uncertain',
  );

  const scoredEvents = activeEvents.map(evt => {
    const cueWords = [
      ...(evt.cues?.entities || []),
      ...(evt.cues?.motifs || []),
      ...(evt.actors || []),
      evt.where || '',
      evt.category || '',
    ];
    const quoteText = (evt.quotes || []).map(q => q.text).join(' ');
    const lexical = scoreQueryOverlap(
      queryGrams,
      `${evt.summary} ${quoteText} ${evt.where || ''}`,
      cueWords,
    );
    const actorBoost = (evt.actors || []).some(a => inSceneNames.has(a)) ? 0.35 : 0;
    const importanceBoost = (evt.importance || 3) * 0.18;
    return {
      evt,
      score: lexical * 3.0 + actorBoost + importanceBoost,
      lexical,
    };
  });

  scoredEvents.sort((a, b) => b.score - a.score);
  const chosenEvents = scoredEvents.slice(0, maxEvents).map(item => ({
    id: item.evt.id,
    reason: item.lexical > 0 ? '本地词元与母题命中' : '高重要度基线兜底',
  }));

  // Threads: armed threads ALWAYS come first; open threads need lexical evidence (emotional knots are
  // always candidates); dormant threads are recalled only on a strong match.
  const armedThreads = [];
  const openCandidates = [];
  for (const th of state.threads || []) {
    if (th.status === 'armed') {
      armedThreads.push({ id: th.id, reason: '玩家指定下轮推进 (armed)' });
    } else if (th.status === 'open' || th.status === 'dormant') {
      const s = scoreQueryOverlap(
        queryGrams,
        `${th.context} ${th.resolve_condition || ''}`,
        th.owners || [],
      );
      const isKnot = th.kind === 'emotional_knot' && th.status === 'open';
      const minScore = th.status === 'dormant' ? (options.dormantMinScore ?? 0.6) : 0.0001;
      if (s >= minScore || isKnot) {
        openCandidates.push({ th, score: s + (isKnot ? 0.4 : 0) });
      }
    }
  }
  openCandidates.sort((a, b) => b.score - a.score);
  const remainingSlots = Math.max(0, maxThreads - armedThreads.length);
  const chosenThreads = [
    ...armedThreads.slice(0, maxThreads),
    ...openCandidates.slice(0, remainingSlots).map(x => ({
      id: x.th.id,
      reason: x.th.status === 'dormant' ? '本地强匹配唤醒休眠线程' : '本地条件匹配唤醒',
    })),
  ];

  // Habit: pick the in-scene habit whose stimulus best overlaps the current context (lexical only).
  let habitId = null;
  let bestHabitScore = 0;
  for (const ch of Object.values(state.characters || {})) {
    if (!ch.in_scene) continue;
    for (const hb of ch.habits || []) {
      if ((hb.evidence?.length || 0) < 2) continue;
      const sg = extractSearchGrams(hb.stimulus);
      if (sg.size === 0) continue;
      let hits = 0;
      for (const g of sg) if (queryGrams.has(g)) hits++;
      const ratio = hits / sg.size;
      if (hits >= 1 && ratio >= 0.2 && ratio > bestHabitScore) {
        bestHabitScore = ratio;
        habitId = hb.id;
      }
    }
  }

  // Build concise objective stance from active emotional knots or latest stage
  const activeKnot = (state.threads || []).find(
    t => t.kind === 'emotional_knot' && (t.status === 'open' || t.status === 'armed'),
  );
  let stance = '';
  if (activeKnot) {
    stance = `心里仍存有未消解的心结（关联 ${activeKnot.id}：${activeKnot.context}），言行保留相应情绪余波。`;
  } else {
    const mainChar = Object.values(state.characters || {}).find(c => c.in_scene);
    if (mainChar) {
      const latestStage = mainChar.stages?.[mainChar.stages.length - 1];
      if (latestStage) {
        stance = `${mainChar.name} 当前处于「${latestStage.label}」阶段（源自 ${latestStage.from_event || '初始设定'}）${mainChar.mask ? `，表层姿态：${mainChar.mask}` : ''}。`;
      }
    }
  }

  return {
    events: chosenEvents,
    threads: chosenThreads,
    stance,
    habit_id: habitId,
    degraded: true,
  };
}

/**
 * Pre-crops a huge event catalog (> maxCatalogEvents) using Epoch summaries + local search
 * before sending to the Retriever LLM so it never overflows secondary model limits.
 */
export function buildCompactEventCatalog(state, queryContextText, maxCatalogEvents = 400) {
  const validEvents = (state.events || []).filter(
    e => !e.superseded_by && e.certainty !== 'uncertain',
  );

  let selected = validEvents;
  let cropped = false;

  if (validEvents.length > maxCatalogEvents) {
    cropped = true;
    const pinned = validEvents.filter(e => e.pinned || e.autoPinned);
    const recentCount = Math.min(80, Math.floor(maxCatalogEvents * 0.25));
    const recent = validEvents.slice(-recentCount);
    const keepIds = new Set([...pinned.map(e => e.id), ...recent.map(e => e.id)]);

    const queryGrams = extractSearchGrams(queryContextText);
    const middlePool = validEvents.filter(e => !keepIds.has(e.id));
    const scored = middlePool.map(e => ({
      e,
      s:
        scoreQueryOverlap(
          queryGrams,
          `${e.summary} ${(e.cues?.motifs || []).join(' ')}`,
          e.cues?.entities || [],
        ) + (e.importance || 3) * 0.1,
    }));
    scored.sort((a, b) => b.s - a.s);
    const quota = Math.max(0, maxCatalogEvents - keepIds.size);
    for (let i = 0; i < Math.min(quota, scored.length); i++) {
      keepIds.add(scored[i].e.id);
    }
    selected = validEvents.filter(e => keepIds.has(e.id));
  }

  const lines = selected.map(e => {
    const motifs = e.cues?.motifs?.length ? ` #${e.cues.motifs.slice(0, 2).join('#')}` : '';
    return `[${e.id}|#${e.floor_hint ?? '?'}|${e.category}|重${e.importance ?? 3}] ${e.summary}${motifs}`;
  });

  const epochLines = (state.epochs || []).map(
    ep => `[篇章:${ep.id}|${ep.from_event}~${ep.to_event}] ${ep.title}：${ep.summary}`,
  );

  return {
    catalogText: [
      ...(epochLines.length ? ['【宏观篇章索引】', ...epochLines, ''] : []),
      '【事件目录】',
      ...lines,
    ].join('\n'),
    totalValidEvents: validEvents.length,
    includedEvents: selected.length,
    cropped,
  };
}

const RECENT_TEMPORAL_CUES_ZH = [
  '昨晚',
  '昨夜',
  '昨天',
  '刚刚',
  '刚才',
  '今日',
  '今天',
  '方才',
  '上次',
  '之前那次',
];
const RECENT_TEMPORAL_CUES_EN = ['yesterday', 'last night', 'earlier today'];

const EARLIER_TEMPORAL_CUES_ZH = [
  '三日前',
  '几日前',
  '数日前',
  '几天前',
  '上个月',
  '去年',
  '前年',
  '当年',
  '初遇',
  '那年',
  '那天',
  '以前',
  '曾经',
];
const EARLIER_TEMPORAL_CUES_EN = ['days ago', 'last month', 'back then', 'years ago'];

const GENERAL_TEMPORAL_PATTERNS = [
  /[一二三四五六七八九十\d]+[天日周月年](?:前|后)/g,
  /第[一二三四五六七八九十\d]+[天日章幕回]/g,
  /(?:初[一二三四五六七八九十]|十[一二三四五六七八九]|廿[一二三四五六七八九]|三十)/g,
];

const ENGLISH_CUE_REGEX_CACHE = new Map(
  [...RECENT_TEMPORAL_CUES_EN, ...EARLIER_TEMPORAL_CUES_EN].map(phrase => {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return [phrase, new RegExp(`\\b${escaped}\\b`, 'gi')];
  }),
);

function matchEnglishCue(text, phrase) {
  let re = ENGLISH_CUE_REGEX_CACHE.get(phrase);
  if (!re) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    re = new RegExp(`\\b${escaped}\\b`, 'gi');
    ENGLISH_CUE_REGEX_CACHE.set(phrase, re);
  }
  return text.match(re) || [];
}

/**
 * Detect explicit Chinese/English temporal anchors in a query.
 * @param {string} queryText
 * @returns {{ hasTemporalCue: boolean, terms: string[], relativeBias: 'recent'|'earlier'|'any' }}
 */
export function detectTemporalCue(queryText) {
  if (typeof queryText !== 'string' || !queryText.trim()) {
    return { hasTemporalCue: false, terms: [], relativeBias: 'any' };
  }

  const seenLower = new Set();
  const terms = [];
  let hasRecent = false;
  let hasEarlier = false;

  const pushTerm = term => {
    if (!term) return;
    const key = term.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    terms.push(term);
  };

  for (const cue of RECENT_TEMPORAL_CUES_ZH) {
    if (queryText.includes(cue)) {
      hasRecent = true;
      pushTerm(cue);
    }
  }
  for (const cue of RECENT_TEMPORAL_CUES_EN) {
    const hits = matchEnglishCue(queryText, cue);
    if (hits.length > 0) {
      hasRecent = true;
      for (const h of hits) pushTerm(h);
    }
  }

  for (const cue of EARLIER_TEMPORAL_CUES_ZH) {
    if (queryText.includes(cue)) {
      hasEarlier = true;
      pushTerm(cue);
    }
  }
  for (const cue of EARLIER_TEMPORAL_CUES_EN) {
    const hits = matchEnglishCue(queryText, cue);
    if (hits.length > 0) {
      hasEarlier = true;
      for (const h of hits) pushTerm(h);
    }
  }

  for (const pattern of GENERAL_TEMPORAL_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = queryText.match(pattern) || [];
    for (const m of matches) {
      pushTerm(m);
    }
  }

  const hasTemporalCue = terms.length > 0;
  let relativeBias = 'any';
  if (hasRecent && !hasEarlier) relativeBias = 'recent';
  else if (hasEarlier && !hasRecent) relativeBias = 'earlier';

  return { hasTemporalCue, terms, relativeBias };
}

function resolveCanonicalPeer(ledger, rawPeerId) {
  if (typeof rawPeerId !== 'string') return '';
  let cur = rawPeerId.trim();
  if (!cur) return '';
  const peers = ledger?.peers;
  if (!peers || typeof peers !== 'object') return cur;
  const visited = new Set();
  while (peers[cur]?.status === 'merged' && peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = peers[cur].mergedInto;
  }
  return cur;
}

function collectLedgerEntityNames(ledger) {
  const names = new Set();
  const add = raw => {
    if (typeof raw !== 'string') return;
    const t = raw.trim().toLowerCase();
    if (t.length >= 2) names.add(t);
  };

  for (const peer of Object.values(ledger?.peers || {})) {
    if (!peer || typeof peer !== 'object') continue;
    add(peer.name);
    if (Array.isArray(peer.aliases)) {
      for (const alias of peer.aliases) add(alias);
    }
  }

  const locations = [
    ...(Array.isArray(ledger?.worldState?.locations) ? ledger.worldState.locations : []),
    ...(Array.isArray(ledger?.locations) ? ledger.locations : []),
  ];
  for (const loc of locations) {
    add(typeof loc === 'string' ? loc : loc?.name);
  }

  const factions = [
    ...(Array.isArray(ledger?.worldState?.factions) ? ledger.worldState.factions : []),
    ...(Array.isArray(ledger?.factions) ? ledger.factions : []),
  ];
  for (const fac of factions) {
    add(typeof fac === 'string' ? fac : fac?.name);
  }

  return Array.from(names);
}

function tokenizeWithTermFreq(text, entityNames) {
  const s = String(text ?? '').toLowerCase();
  const tf = new Map();
  let totalTokens = 0;

  const inc = (tok, delta = 1) => {
    if (!tok || delta <= 0) return;
    tf.set(tok, (tf.get(tok) || 0) + delta);
    totalTokens += delta;
  };

  const words = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of words) inc(w, 1);

  const cjkRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      inc(run.slice(i, i + 2), 1);
    }
  }

  for (const ent of entityNames) {
    if (!ent || tf.has(ent)) continue;
    let pos = s.indexOf(ent);
    let count = 0;
    while (pos !== -1) {
      count++;
      pos = s.indexOf(ent, pos + ent.length);
    }
    if (count > 0) inc(ent, count);
  }

  return { tf, totalTokens };
}

function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let intersection = 0;
  for (const tok of small) {
    if (large.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function toFiniteNumber(value, fallback) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Infers observation salience in [0, 1] with deterministic fallback.
 * @param {object|null|undefined} obs
 * @returns {number}
 */
export function inferObservationSalience(obs) {
  if (obs && typeof obs === 'object' && typeof obs.salience === 'number' && Number.isFinite(obs.salience)) {
    return Math.min(1, Math.max(0, obs.salience));
  }
  if (obs?.pinned === true) return 1.0;
  if (obs?.priority === 'high') return 0.8;
  if (obs?.category === 'promise' || obs?.category === 'secret') return 0.65;
  return 0.3;
}

/**
 * Computes Anderson ACT-R base-level activation blended with flashbulb salience anchor.
 * @param {object|null|undefined} obs
 * @param {number} currentFloor
 * @param {{ decayRate?: number, salienceWeight?: number }} [options]
 * @returns {number} Finite activation score in [0, 1]
 */
export function computeActRActivation(obs, currentFloor, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const decayRate = Math.max(0, toFiniteNumber(safeOpts.decayRate, 0.5));
  const salienceWeight = Math.min(1, Math.max(0, toFiniteNumber(safeOpts.salienceWeight, 0.45)));
  const safeCurrentFloor = toFiniteNumber(currentFloor, 0);

  const floorSet = new Set();
  const rawFloors = [
    obs?.sourceFloor,
    ...(Array.isArray(obs?.recallFloors) ? obs.recallFloors : []),
  ];
  for (const raw of rawFloors) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      floorSet.add(n);
    }
  }
  const recallFloors = floorSet.size > 0 ? Array.from(floorSet) : [0];

  let sum = 0;
  for (const tk of recallFloors) {
    const lag = Math.max(1, safeCurrentFloor - tk);
    sum += Math.pow(lag, -decayRate);
  }
  const baseLevel = Math.log(Math.max(1e-6, sum));
  const baseNorm = 1 / (1 + Math.exp(-(baseLevel + 1.5)));

  const S = inferObservationSalience(obs);
  let activation = Math.min(1, Math.max(0, (1 - salienceWeight) * baseNorm + salienceWeight * S));
  if (S >= 0.85) {
    activation = Math.max(activation, 0.72);
  }
  return Number.isFinite(activation) ? Math.min(1, Math.max(0, activation)) : 0;
}

/**
 * Clean-room hybrid local graph retrieval engine for ledger observations:
 * Robertson BM25 + Entity Co-Occurrence Personalized PageRank + Recency Half-Life
 * + Temporal Protection + Carbonell & Goldstein MMR + Recent Spine Guarantee.
 */
export function hybridLocalRetrieveObservations(queryText, ledger, options = {}) {
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.observations) || ledger.observations.length === 0) {
    return [];
  }

  const safeOpts = options && typeof options === 'object' ? options : {};
  const topK = Math.max(0, Math.trunc(toFiniteNumber(safeOpts.topK, 6)));
  if (topK <= 0) return [];

  const includeArchived = safeOpts.includeArchived !== false;
  const includeSuperseded = safeOpts.includeSuperseded === true;
  const mmrLambda = Math.max(0, Math.min(1, toFiniteNumber(safeOpts.mmrLambda, 0.72)));
  const halfLifeFloors = Math.max(1, toFiniteNumber(safeOpts.halfLifeFloors, 80));
  const recentSpineCount = Math.max(0, Math.trunc(toFiniteNumber(safeOpts.recentSpineCount, 2)));
  const temporalProtectedSlots = Math.max(0, Math.trunc(toFiniteNumber(safeOpts.temporalProtectedSlots, 2)));
  const minLexicalOrGraph = Math.max(0, toFiniteNumber(safeOpts.minLexicalOrGraph, 0.05));

  const candidates = ledger.observations.filter(
    obs =>
      obs &&
      typeof obs === 'object' &&
      (includeArchived || obs.archived !== true) &&
      (includeSuperseded || !obs.supersededBy),
  );
  const N = candidates.length;
  if (N === 0) return [];

  const temporal = detectTemporalCue(queryText);
  const entityNames = collectLedgerEntityNames(ledger);
  const queryLower = typeof queryText === 'string' ? queryText.toLowerCase() : '';
  const queryTerms = extractSearchGrams(queryLower);
  for (const ent of entityNames) {
    if (queryLower.includes(ent)) queryTerms.add(ent);
  }

  if (queryTerms.size === 0 && !temporal.hasTemporalCue) {
    return [];
  }

  let maxObsFloor = 0;
  for (const obs of candidates) {
    const f = toFiniteNumber(obs.sourceFloor, 0);
    if (f > maxObsFloor) maxObsFloor = f;
  }
  const archivedFloor = toFiniteNumber(ledger.lastArchivedFloor, -1);
  const defaultFloorBase = Math.max(archivedFloor >= 0 ? archivedFloor : 0, maxObsFloor);
  const currentFloor = toFiniteNumber(safeOpts.currentFloor, defaultFloorBase + 1);

  const presentPeerSet = new Set();
  if (
    safeOpts.presentPeers &&
    typeof safeOpts.presentPeers !== 'string' &&
    typeof safeOpts.presentPeers[Symbol.iterator] === 'function'
  ) {
    for (const rawPid of safeOpts.presentPeers) {
      const pid = resolveCanonicalPeer(ledger, rawPid);
      if (pid && pid !== 'user') presentPeerSet.add(pid);
    }
  }

  // 1. Tokenize candidate observations and compute corpus DF / avgdl for BM25
  const docTf = new Array(N);
  const docTokenSets = new Array(N);
  const docLengths = new Array(N);
  const docPeers = new Array(N);
  const docFreq = new Map();
  let totalDl = 0;

  for (let i = 0; i < N; i++) {
    const obs = candidates[i];
    const knownPeers = [];
    const peerNames = [];
    const rawKnownBy = Array.isArray(obs.knownBy) ? obs.knownBy : [];
    const seenPeers = new Set();

    for (const rawPid of rawKnownBy) {
      const pid = resolveCanonicalPeer(ledger, rawPid);
      if (!pid || seenPeers.has(pid)) continue;
      seenPeers.add(pid);
      if (pid !== 'user') knownPeers.push(pid);
      const peerObj = ledger.peers?.[pid];
      if (peerObj && typeof peerObj === 'object') {
        if (typeof peerObj.name === 'string' && peerObj.name) peerNames.push(peerObj.name);
        if (Array.isArray(peerObj.aliases)) {
          for (const alias of peerObj.aliases) {
            if (typeof alias === 'string' && alias) peerNames.push(alias);
          }
        }
      }
    }
    docPeers[i] = knownPeers;

    const quoteText = Array.isArray(obs.verifiedQuotes)
      ? obs.verifiedQuotes.map(q => (q && typeof q.text === 'string' ? q.text : '')).join(' ')
      : '';
    const docText = `${obs.fact || ''} ${obs.storyTime || ''} ${obs.category || ''} ${quoteText} ${peerNames.join(' ')}`;
    const { tf, totalTokens } = tokenizeWithTermFreq(docText, entityNames);

    docTf[i] = tf;
    docTokenSets[i] = new Set(tf.keys());
    docLengths[i] = totalTokens;
    totalDl += totalTokens;

    for (const term of tf.keys()) {
      docFreq.set(term, (docFreq.get(term) || 0) + 1);
    }
  }

  const avgdl = N > 0 && totalDl > 0 ? totalDl / N : 1;
  const k1 = 1.5;
  const b = 0.75;
  const rawBm25 = new Array(N).fill(0);
  let maxRawBm25 = 0;

  if (queryTerms.size > 0) {
    for (let i = 0; i < N; i++) {
      const dl = docLengths[i];
      if (dl <= 0) continue;
      const tfMap = docTf[i];
      const normLen = k1 * (1 - b + b * (dl / avgdl));
      let score = 0;
      for (const term of queryTerms) {
        const tf = tfMap.get(term) || 0;
        if (tf <= 0) continue;
        const df = docFreq.get(term) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = tf + normLen;
        if (denom > 0 && Number.isFinite(idf)) {
          score += idf * ((tf * (k1 + 1)) / denom);
        }
      }
      rawBm25[i] = Number.isFinite(score) && score > 0 ? score : 0;
      if (rawBm25[i] > maxRawBm25) maxRawBm25 = rawBm25[i];
    }
  }

  const lexDenom = maxRawBm25 > 1 ? maxRawBm25 : 1;
  const lexicalScores = rawBm25.map(v => (v > 0 ? v / lexDenom : 0));

  // 2. Entity Co-Occurrence Graph + Personalized PageRank (PPR)
  const graphScores = new Array(N).fill(0);
  const sumLex = lexicalScores.reduce((acc, v) => acc + v, 0);

  if (sumLex > 0 && N > 1) {
    const rareDfCap = Math.max(3, Math.ceil(N * 0.25));
    const rarePostings = new Map();
    const peerPostings = new Map();

    for (let i = 0; i < N; i++) {
      for (const term of docTf[i].keys()) {
        const df = docFreq.get(term) || 0;
        if (df >= 2 && df <= rareDfCap) {
          let list = rarePostings.get(term);
          if (!list) {
            list = [];
            rarePostings.set(term, list);
          }
          list.push(i);
        }
      }
      for (const pid of docPeers[i]) {
        let list = peerPostings.get(pid);
        if (!list) {
          list = [];
          peerPostings.set(pid, list);
        }
        list.push(i);
      }
    }

    const edgeMaps = Array.from({ length: N }, () => new Map());
    const addEdge = (u, v, delta) => {
      if (u === v || delta <= 0) return;
      edgeMaps[u].set(v, (edgeMaps[u].get(v) || 0) + delta);
      edgeMaps[v].set(u, (edgeMaps[v].get(u) || 0) + delta);
    };

    const MAX_CLIQUE = 200;
    for (const list of rarePostings.values()) {
      const bounded = list.length > MAX_CLIQUE ? list.slice(-MAX_CLIQUE) : list;
      for (let a = 0; a < bounded.length; a++) {
        for (let c = a + 1; c < bounded.length; c++) {
          addEdge(bounded[a], bounded[c], 1.0);
        }
      }
    }

    for (const list of peerPostings.values()) {
      const bounded = list.length > MAX_CLIQUE ? list.slice(-MAX_CLIQUE) : list;
      for (let a = 0; a < bounded.length; a++) {
        for (let c = a + 1; c < bounded.length; c++) {
          addEdge(bounded[a], bounded[c], 0.5);
        }
      }
    }

    const adj = new Array(N);
    const outWeight = new Array(N).fill(0);
    for (let i = 0; i < N; i++) {
      const topEdges = Array.from(edgeMaps[i].entries())
        .filter(([, w]) => Number.isFinite(w) && w > 0)
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]))
        .slice(0, 12);
      adj[i] = topEdges.map(([to, weight]) => ({ to, weight }));
      let sumW = 0;
      for (const e of adj[i]) sumW += e.weight;
      outWeight[i] = sumW;
    }

    const teleport = lexicalScores.map(v => v / sumLex);
    let rank = [...teleport];
    const alpha = 0.15;
    const iterations = 12;

    for (let iter = 0; iter < iterations; iter++) {
      const nextRank = new Array(N);
      for (let v = 0; v < N; v++) {
        nextRank[v] = alpha * teleport[v];
      }
      for (let u = 0; u < N; u++) {
        const ru = rank[u];
        if (ru <= 0) continue;
        if (outWeight[u] > 0) {
          const share = ((1 - alpha) * ru) / outWeight[u];
          for (const { to, weight } of adj[u]) {
            nextRank[to] += share * weight;
          }
        } else {
          // Self-loop preserves total probability mass on isolated nodes
          nextRank[u] += (1 - alpha) * ru;
        }
      }
      rank = nextRank;
    }

    let maxScaled = 0;
    for (let i = 0; i < N; i++) {
      const scaled = rank[i] * N;
      if (Number.isFinite(scaled) && scaled > maxScaled) maxScaled = scaled;
    }
    const graphDenom = maxScaled > 1 ? maxScaled : 1;
    for (let i = 0; i < N; i++) {
      const val = (rank[i] * N) / graphDenom;
      graphScores[i] = Number.isFinite(val) && val > 0 ? val : 0;
    }
  }

  // 3 & 4. Recency Half-Life + Combined Relevance + Temporal Protection + Filtering
  const temporalTermsLower = temporal.terms.map(t => t.toLowerCase());
  const scored = new Array(N);
  let hasOlderObsBeyond20 = false;

  for (let i = 0; i < N; i++) {
    const obs = candidates[i];
    const sourceFloor = toFiniteNumber(obs.sourceFloor, 0);
    const age = Math.max(0, currentFloor - sourceFloor);
    if (age > 20) hasOlderObsBeyond20 = true;

    const recencyScore = Math.exp((-Math.LN2 * age) / halfLifeFloors);
    const activationScore = computeActRActivation(obs, currentFloor);
    const salienceScore = inferObservationSalience(obs);
    const lexicalScore = lexicalScores[i];
    const graphScore = graphScores[i];
    const presentPeerHit = presentPeerSet.size > 0 && docPeers[i].some(pid => presentPeerSet.has(pid));
    const isPinned = obs.pinned === true;

    const baseRelevance =
      lexicalScore * 1.0 +
      graphScore * 0.65 +
      (presentPeerHit ? 0.25 : 0) +
      (isPinned ? 0.35 : 0);

    const temporalFactor = 0.55 + 0.20 * recencyScore + 0.25 * activationScore;
    let score = baseRelevance * temporalFactor;

    let directTemporalMatch = false;
    let isTemporalMatch = false;
    if (temporal.hasTemporalCue) {
      const storyTimeLower = String(obs.storyTime || '').toLowerCase();
      const factLower = String(obs.fact || '').toLowerCase();
      directTemporalMatch = temporalTermsLower.some(
        term => storyTimeLower.includes(term) || factLower.includes(term),
      );
      const recentBiasHit = temporal.relativeBias === 'recent' && age <= 15;
      isTemporalMatch = directTemporalMatch || recentBiasHit;
      if (isTemporalMatch) {
        score += 0.9;
      }
    }

    const matchedBy = [];
    if (lexicalScore > 0) matchedBy.push('lexical');
    if (graphScore > 0) matchedBy.push('graph');
    if (presentPeerHit) matchedBy.push('present_peer');
    if (isPinned) matchedBy.push('pinned');
    if (isTemporalMatch) matchedBy.push('temporal');
    if (salienceScore >= 0.8) matchedBy.push('flashbulb');

    const passesThreshold = lexicalScore + graphScore >= minLexicalOrGraph || isTemporalMatch;
    const isRecentSpineCandidate = obs.archived !== true && age <= 20 && lexicalScore + graphScore > 0;

    scored[i] = {
      idx: i,
      obs,
      sourceFloor,
      age,
      score: Number.isFinite(score) && score > 0 ? score : 0,
      lexicalScore,
      graphScore,
      recencyScore: Number.isFinite(recencyScore) ? recencyScore : 0,
      activationScore: Number.isFinite(activationScore) ? activationScore : 0,
      matchedBy,
      tokenSet: docTokenSets[i],
      directTemporalMatch,
      isTemporalMatch,
      isTemporalProtected: false,
      passesThreshold,
      isRecentSpineCandidate,
    };
  }

  const eligiblePool = scored.filter(item => item.passesThreshold);
  const recentSpinePool = scored.filter(item => item.isRecentSpineCandidate);

  if (eligiblePool.length === 0 && recentSpinePool.length === 0) {
    return [];
  }

  // 5. Protected Temporal Slots + Carbonell & Goldstein MMR Greedy Selection
  const selected = [];
  const selectedIdx = new Set();

  if (temporal.hasTemporalCue && temporalProtectedSlots > 0) {
    const temporalQuota = Math.min(temporalProtectedSlots, topK);
    const temporalMatches = eligiblePool
      .filter(item => item.isTemporalMatch)
      .sort((a, b) => {
        if (a.directTemporalMatch !== b.directTemporalMatch) {
          return a.directTemporalMatch ? -1 : 1;
        }
        if (b.score !== a.score) return b.score - a.score;
        if (b.sourceFloor !== a.sourceFloor) return b.sourceFloor - a.sourceFloor;
        return a.idx - b.idx;
      });

    for (const item of temporalMatches.slice(0, temporalQuota)) {
      item.isTemporalProtected = true;
      selected.push(item);
      selectedIdx.add(item.idx);
    }
  }

  let maxPoolScore = 0;
  for (const item of eligiblePool) {
    if (item.score > maxPoolScore) maxPoolScore = item.score;
  }
  const mmrNormDenom = maxPoolScore > 0 ? maxPoolScore : 1;

  while (selected.length < topK) {
    let bestItem = null;
    let bestMmr = -Infinity;

    for (const cand of eligiblePool) {
      if (selectedIdx.has(cand.idx)) continue;
      const normRel = cand.score / mmrNormDenom;
      let maxSim = 0;
      for (const sel of selected) {
        const sim = jaccardSimilarity(cand.tokenSet, sel.tokenSet);
        if (sim > maxSim) maxSim = sim;
      }
      const mmrScore = mmrLambda * normRel - (1 - mmrLambda) * maxSim;
      if (
        bestItem === null ||
        mmrScore > bestMmr + 1e-12 ||
        (Math.abs(mmrScore - bestMmr) <= 1e-12 &&
          (cand.score > bestItem.score ||
            (cand.score === bestItem.score && cand.sourceFloor > bestItem.sourceFloor)))
      ) {
        bestMmr = mmrScore;
        bestItem = cand;
      }
    }

    if (!bestItem) break;
    selected.push(bestItem);
    selectedIdx.add(bestItem.idx);
  }

  // Recent Spine Guarantee: preserve up to recentSpineCount matching recent unarchived obs without displacing #1
  if (recentSpineCount > 0 && (selected.length >= topK || hasOlderObsBeyond20)) {
    const currentRecentCount = selected.filter(item => item.isRecentSpineCandidate).length;
    if (currentRecentCount < recentSpineCount) {
      const remainingRecent = recentSpinePool
        .filter(item => !selectedIdx.has(item.idx))
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (b.sourceFloor !== a.sourceFloor) return b.sourceFloor - a.sourceFloor;
          return a.idx - b.idx;
        });

      const needed = Math.min(recentSpineCount - currentRecentCount, remainingRecent.length);
      for (let k = 0; k < needed; k++) {
        const cand = remainingRecent[k];
        if (!cand.matchedBy.includes('recent_spine')) {
          cand.matchedBy.push('recent_spine');
        }
        if (selected.length < topK) {
          selected.push(cand);
          selectedIdx.add(cand.idx);
        } else if (topK > 1) {
          let replaceIdx = -1;
          for (let j = selected.length - 1; j >= 1; j--) {
            if (!selected[j].isRecentSpineCandidate && !selected[j].isTemporalProtected) {
              replaceIdx = j;
              break;
            }
          }
          if (replaceIdx >= 1) {
            selectedIdx.delete(selected[replaceIdx].idx);
            selected[replaceIdx] = cand;
            selectedIdx.add(cand.idx);
          }
        }
      }
    }
  }

  return selected.slice(0, topK).map(item => ({
    obs: item.obs,
    score: Number.isFinite(item.score) ? item.score : 0,
    lexicalScore: Number.isFinite(item.lexicalScore) ? item.lexicalScore : 0,
    graphScore: Number.isFinite(item.graphScore) ? item.graphScore : 0,
    recencyScore: Number.isFinite(item.recencyScore) ? item.recencyScore : 0,
    activationScore: Number.isFinite(item.activationScore) ? item.activationScore : 0,
    matchedBy: item.matchedBy,
  }));
}
