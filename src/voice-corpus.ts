/**
 * FoxFolio Hybrid Voice-Corpus Extractor & Pending Attribution Queue
 * (混合式原声语料提取器：本地 0ms 置信度分级 + 待审队列 + 写档顺风车批洗)
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Design:
 *   1. Local 0ms router extracts quoted dialogue from every cleaned floor (real-time & backfill):
 *      - DROP: short fillers (<4 non-punct chars like "嗯。"/"好。"/"什么？"), inline term/onomatopoeia
 *        quotes ("啪"/"两短一长"尖哨), and unquoted user input (OOC directives / pure actions).
 *      - HIGH CONFIDENCE (speakerVerified: true -> ledger.voiceCorpus):
 *        * Direct user-input floor with paired quotation marks -> 'user'
 *        * AI floor where sentence-initial subject is a single unambiguous peer (or '你'/'我'),
 *          NO object/attributive preposition before it, NO 2nd distinct peer mentioned in the
 *          sentence prefix, and NOT vocatively addressed at the start of the dialogue.
 *      - LOW CONFIDENCE (speakerVerified: false -> ledger.pendingVoiceQuotes, NEVER recalled into @D1):
 *        * Pronoun subject (他/她/少女/那人/老者...)
 *        * 2+ distinct peer names in the same sentence prefix or preposition conflict
 *        * Subjectless dialogue (opening quote at sentence start with no speaker before it)
 *        Stores prevSentence & nextSentence context so Observer can disambiguate accurately.
 *   2. Observer hitchhike: when pending queue reaches >= 5 items (or oldest pending is >= 5 floors old),
 *      attach up to 15 pending items to Observer's existing prompt (0 extra API calls, 0 epistemic leak).
 *      Observer returns { voiceAttributions: { vq_id: "peer_id|user|DROP" } } to promote or drop them.
 */

function resolveCanonicalPeerId(ledger, rawId) {
  const id = String(rawId || '').trim();
  if (!id) return '';
  if (id === 'user') return 'user';
  const peers = ledger?.peers && typeof ledger.peers === 'object' ? ledger.peers : {};
  let cur = id;
  const visited = new Set<any>();
  while (peers[cur]?.status === 'merged' && peers[cur]?.mergedInto && !visited.has(cur)) {
    visited.add(cur);
    cur = peers[cur].mergedInto;
  }
  return cur;
}

let _uidSeq = 0;
function makeShortId(prefix = 'vc') {
  _uidSeq = (_uidSeq + 1) % 0xfffff;
  const ts = Date.now().toString(36).slice(-5);
  const rnd = Math.floor(Math.random() * 0xfffff).toString(36).padStart(3, '0');
  return `${prefix}_${ts}_${_uidSeq.toString(36)}${rnd}`;
}

const STRIP_ZW_RE = /[\u200B-\u200D\uFEFF]/g;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IMG_TAG_SPEAKER_RE = /<img>\s*([^:<>\s]+)\s*:[^<]*<\/img>/i;
const IMG_TAG_STRIP_RE = /<img>[^<]*<\/img>\s*/gi;
const SPOKEN_QUOTE_PAIR_RE = /“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"/g;
const INLINE_TERM_MODIFIER_AFTER_RE = /^(?:的|之|字|二字|三字|四字|尖哨|暗号|手势|动作|规矩|名号|称呼|招牌)/;
const OBJECT_PREPOSITION_BEFORE_RE = /(?:的|之|替|向|朝|冲|对|跟|和|与|给|把|被|让|叫|回|往|在|进|离|距|从|于|面向|看向|望向|瞥向|瞥了眼|递给|交予|交给|抛给|丢给|塞给|塞进|碰了|按着|看着|盯着|望着|迎上|撞进|挡在|挡在了|拍了拍|拍在|问|拉着|拽着|哄着|抱着|搂着|扶着)\s*$/;
const LEADING_CONJ_RE = /^(?:而|但|可|于是|这时|此时|随即|随后|只见|紧接着|片刻后)?\s*$/;
const PRONOUN_SUBJECT_RE = /^(?:而|但|可|于是|这时|此时|随即|随后|只见)?\s*(?:他|她|它|少女|少年|那人|来人|老者|老人|男子|女子|青年|妇人|孩童|小丫头|那家伙|对方)(?![的之])/;
const USER_SENTENCE_START_RE = /^(?:而|但|可|于是|这时|此时|随即|随后|只见)?\s*(?:你|我)(?![的之那这])/;

const MAX_CORPUS_PER_NPC = 30;
const MAX_CORPUS_FOR_USER = 40;
const MAX_PENDING_QUEUE = 40;

function stripZeroWidth(str) {
  return String(str || '').replace(STRIP_ZW_RE, '');
}

function nonPunctLen(str) {
  return String(str || '').replace(/[“”「」『』"'，。？！?!…—、,.;:：\s]/g, '').length;
}

function normalizeQuoteKey(str) {
  return stripZeroWidth(str)
    .toLowerCase()
    .replace(/[“”「」『』"'，。？！?!…—、,.;:：\s]/g, '')
    .trim();
}

/**
 * Splits cleaned floor prose into logical sentence-like units while keeping paired quotes intact
 * whenever possible (splits on newline or sentence-ending punctuation outside quotes).
 */
export function splitProseIntoUnits(cleanText) {
  const raw = stripZeroWidth(cleanText).replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  const units = [];
  const paragraphs = raw.split(/\n+/).map(p => p.trim()).filter(Boolean);
  for (const para of paragraphs) {
    let buf = '';
    let quoteDepth = 0;
    for (let i = 0; i < para.length; i++) {
      const ch = para[i];
      buf += ch;
      if (ch === '“' || ch === '「' || ch === '『') quoteDepth++;
      else if ((ch === '”' || ch === '」' || ch === '』') && quoteDepth > 0) quoteDepth--;
      else if (ch === '"') quoteDepth = quoteDepth > 0 ? 0 : 1;

      if (quoteDepth === 0 && /[。！？!?]/.test(ch)) {
        const trimmed = buf.trim();
        if (trimmed) units.push(trimmed);
        buf = '';
      }
    }
    const tail = buf.trim();
    if (tail) units.push(tail);
  }
  return units;
}

function buildPeerTermsForRouting(ledger, userName = '') {
  const entries = [];
  const userPeer = ledger?.peers?.user;
  const userTerms = [userName, userPeer?.name, ...(Array.isArray(userPeer?.aliases) ? userPeer.aliases : [])]
    .map(t => stripZeroWidth(t).trim())
    .filter(t => t.length >= 2)
    .sort((a, b) => b.length - a.length);
  if (userTerms.length > 0) {
    entries.push({ id: 'user', terms: [...new Set(userTerms)] });
  }
  for (const p of (Object.values(ledger?.peers || {}) as any[])) {
    if (!p || !p.id || p.status === 'merged' || p.id === 'user') continue;
    const terms = [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])]
      .map(t => stripZeroWidth(t).trim())
      .filter(t => t.length >= 2)
      .sort((a, b) => b.length - a.length);
    if (terms.length > 0) {
      entries.push({ id: p.id, terms: [...new Set(terms)] });
    }
  }
  return entries;
}

function isVocativelyAddressed(quoteText, terms) {
  const q = String(quoteText || '').trim();
  for (const term of terms) {
    if (q.startsWith(term)) {
      const nextCh = q.slice(term.length, term.length + 1);
      if (nextCh && /[，,！!？?：:、\s]/.test(nextCh)) return true;
    }
  }
  return false;
}

/**
 * Classifies a single prose unit containing a quoted dialogue into:
 *   - `{ confidence: 'high', speaker: string }`
 *   - `{ confidence: 'pending', candidateSpeakers: string[] }`
 */
function classifyUnitSpeaker(unit, quoteStartIdx, quoteText, peerEntries, { isUser = false }: Record<string, any> = {}) {
  if (isUser) {
    return { confidence: 'high', speaker: 'user' };
  }

  // 1. Inline avatar tag right inside the unit (`<img>苏晚棠:日常</img>`) -> high confidence
  const imgMatch = unit.match(IMG_TAG_SPEAKER_RE);
  if (imgMatch) {
    const imgName = imgMatch[1].trim();
    const hit = peerEntries.find(pe => pe.terms.includes(imgName));
    if (hit && !isVocativelyAddressed(quoteText, hit.terms)) {
      return { confidence: 'high', speaker: hit.id };
    }
  }

  const prefix = unit.slice(0, quoteStartIdx).replace(IMG_TAG_STRIP_RE, '').trim();

  // 2. Subjectless dialogue (opening quote at the very start of the unit) -> pending
  if (!prefix) {
    return { confidence: 'pending', candidateSpeakers: [] };
  }

  // 2b. If prefix already contains a closing quote from an earlier dialogue in the same unit,
  // do NOT inherit the first quote's sentence-initial subject -> route to pending for AI disambiguation.
  if (/[”」』"]/.test(prefix)) {
    return { confidence: 'pending', candidateSpeakers: [] };
  }

  // 3. Scan ALL peer name occurrences in prefix (both subject and non-subject)
  const mentionedPeerIds = new Set<any>();
  const sentenceStartSubjects = [];
  let hasPrepositionConflict = false;

  for (const pe of peerEntries) {
    for (const term of pe.terms) {
      let searchFrom = 0;
      while (searchFrom < prefix.length) {
        const idx = prefix.indexOf(term, searchFrom);
        if (idx < 0) break;
        searchFrom = idx + term.length;
        mentionedPeerIds.add(pe.id);
        const before = prefix.slice(0, idx);
        const after = prefix.slice(idx + term.length);
        if (/^[的之]/.test(after) || OBJECT_PREPOSITION_BEFORE_RE.test(before)) {
          hasPrepositionConflict = true;
          continue;
        }
        if (LEADING_CONJ_RE.test(before) && !isVocativelyAddressed(quoteText, pe.terms)) {
          sentenceStartSubjects.push(pe.id);
        }
      }
    }
  }

  // Check sentence-initial protagonist pronoun ("你..." / "我...")
  const startsWithUserPronoun = USER_SENTENCE_START_RE.test(prefix);
  if (startsWithUserPronoun) {
    mentionedPeerIds.add('user');
    const userEntry = peerEntries.find(pe => pe.id === 'user');
    if (!userEntry || !isVocativelyAddressed(quoteText, userEntry.terms)) {
      sentenceStartSubjects.push('user');
    }
  }

  // 4. Pronoun subject ("他/她/少女/那人...") -> always pending (needs context)
  if (PRONOUN_SUBJECT_RE.test(prefix)) {
    return { confidence: 'pending', candidateSpeakers: Array.from(mentionedPeerIds) };
  }

  // 5. Multiple distinct peers mentioned OR preposition conflict in same sentence -> pending (let AI confirm)
  if (mentionedPeerIds.size >= 2 || hasPrepositionConflict) {
    return { confidence: 'pending', candidateSpeakers: Array.from(mentionedPeerIds) };
  }

  // 6. Single unambiguous sentence-initial subject with zero conflicts -> high confidence!
  const uniqueSubjects = [...new Set(sentenceStartSubjects)];
  if (uniqueSubjects.length === 1) {
    return { confidence: 'high', speaker: uniqueSubjects[0] };
  }

  // 7. Everything else (mid-sentence mention without clear subject, etc.) -> pending
  return { confidence: 'pending', candidateSpeakers: Array.from(mentionedPeerIds) };
}

/**
 * Extracts all substantial spoken quotes from a cleaned floor and routes them into
 * `verified` (high confidence) vs `pending` (low confidence needing AI batch disambiguation).
 */
export function extractAndRouteFloorQuotes({
  ledger,
  floor,
  isUser = false,
  cleanText = '',
  userName = '',
}: Record<string, any> = {}) {
  const verified = [];
  const pending = [];
  if (!cleanText || typeof cleanText !== 'string') return { verified, pending };

  const peerEntries = buildPeerTermsForRouting(ledger, userName);
  const units = splitProseIntoUnits(cleanText);
  const seenKeys = new Set<any>();

  for (let uIdx = 0; uIdx < units.length; uIdx++) {
    const unit = units[uIdx];
    SPOKEN_QUOTE_PAIR_RE.lastIndex = 0;
    let m;
    while ((m = SPOKEN_QUOTE_PAIR_RE.exec(unit)) !== null) {
      const inner = String(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
      if (!inner) continue;

      // Filter 1: Short filler (< 4 non-punctuation characters like "嗯。"/"好。"/"什么？")
      if (nonPunctLen(inner) < 4) continue;

      // Filter 2: Inline term / concept quotes like `吹出一串“两短一长”尖哨`
      const afterMatch = unit.slice(m.index + m[0].length).trim();
      const beforeChar = m.index > 0 ? unit[m.index - 1] : '';
      const isSpokenBoundary = m.index === 0 || /[，,：:；;。！？!?\s—…]/.test(beforeChar);
      if (!isSpokenBoundary && nonPunctLen(inner) <= 5 && INLINE_TERM_MODIFIER_AFTER_RE.test(afterMatch)) {
        continue;
      }

      const normKey = normalizeQuoteKey(inner);
      if (!normKey || seenKeys.has(normKey)) continue;
      seenKeys.add(normKey);

      const route = classifyUnitSpeaker(unit, m.index, inner, peerEntries, { isUser });
      if (route.confidence === 'high' && route.speaker) {
        verified.push({
          id: makeShortId('vc'),
          floor: Number.isFinite(Number(floor)) ? Math.floor(Number(floor)) : null,
          speaker: route.speaker,
          text: inner,
          speakerVerified: true,
          source: isUser ? 'user_input' : 'local_high_conf',
        });
      } else {
        const prevSentence = uIdx > 0 ? units[uIdx - 1].replace(IMG_TAG_STRIP_RE, '').slice(-100).trim() : '';
        const nextSentence = uIdx + 1 < units.length ? units[uIdx + 1].replace(IMG_TAG_STRIP_RE, '').slice(0, 100).trim() : '';
        pending.push({
          id: makeShortId('vq'),
          floor: Number.isFinite(Number(floor)) ? Math.floor(Number(floor)) : null,
          quote: inner,
          unitText: unit.replace(IMG_TAG_STRIP_RE, '').slice(0, 180).trim(),
          prevSentence,
          nextSentence,
          candidateSpeakers: route.candidateSpeakers || [],
        });
      }
    }
  }

  return { verified, pending };
}

function pruneVoiceCorpusPerPeer(ledger) {
  if (!Array.isArray(ledger?.voiceCorpus)) return;
  const bySpeaker = new Map<any, any>();
  for (const item of ledger.voiceCorpus) {
    if (!item || !item.speaker || !item.text) continue;
    const key = String(item.speaker);
    if (!bySpeaker.has(key)) bySpeaker.set(key, []);
    bySpeaker.get(key).push(item);
  }
  const kept = [];
  for (const [spk, items] of bySpeaker.entries()) {
    const cap = spk === 'user' ? MAX_CORPUS_FOR_USER : MAX_CORPUS_PER_NPC;
    if (items.length <= cap) {
      kept.push(...items);
    } else {
      // Keep newest floors up to cap
      const sorted = items.slice().sort((a, b) => (a.floor ?? -1) - (b.floor ?? -1));
      kept.push(...sorted.slice(-cap));
    }
  }
  kept.sort((a, b) => (a.floor ?? -1) - (b.floor ?? -1));
  ledger.voiceCorpus = kept;
}

/**
 * Ingests locally extracted high-confidence and pending voice quotes from a floor into the ledger.
 */
export function ingestFloorVoiceQuotes(ledger, { floor, isUser = false, cleanText = '', userName = '' }: Record<string, any> = {}) {
  if (!ledger || typeof ledger !== 'object') return { addedVerified: 0, addedPending: 0 };
  if (!Array.isArray(ledger.voiceCorpus)) ledger.voiceCorpus = [];
  if (!Array.isArray(ledger.pendingVoiceQuotes)) ledger.pendingVoiceQuotes = [];

  const { verified, pending } = extractAndRouteFloorQuotes({ ledger, floor, isUser, cleanText, userName });
  const existingCorpusKeys = new Set(
    ledger.voiceCorpus.map(x => `${x.speaker}::${normalizeQuoteKey(x.text)}`),
  );
  const existingPendingKeys = new Set(
    ledger.pendingVoiceQuotes.map(x => `${x.floor ?? ''}::${normalizeQuoteKey(x.quote)}`),
  );

  let addedVerified = 0;
  for (const item of verified) {
    const k = `${item.speaker}::${normalizeQuoteKey(item.text)}`;
    if (existingCorpusKeys.has(k)) continue;
    existingCorpusKeys.add(k);
    ledger.voiceCorpus.push(item);
    addedVerified++;
  }

  let addedPending = 0;
  for (const item of pending) {
    const k = `${item.floor ?? ''}::${normalizeQuoteKey(item.quote)}`;
    if (existingPendingKeys.has(k)) continue;
    existingPendingKeys.add(k);
    ledger.pendingVoiceQuotes.push(item);
    addedPending++;
  }

  if (addedVerified > 0) pruneVoiceCorpusPerPeer(ledger);
  if (ledger.pendingVoiceQuotes.length > MAX_PENDING_QUEUE) {
    ledger.pendingVoiceQuotes = ledger.pendingVoiceQuotes.slice(-MAX_PENDING_QUEUE);
  }
  return { addedVerified, addedPending };
}

/**
 * Decides whether pendingVoiceQuotes should hitchhike on the current Observer request.
 * Triggers when pending count >= minBatch (default 5) OR oldest pending item is >= staleFloors (default 5) old.
 */
export function selectPendingVoiceBatch(ledger, {
  currentFloor = null,
  minBatch = 5,
  staleFloors = 5,
  maxItems = 15,
  force = false,
}: Record<string, any> = {}) {
  const pending = Array.isArray(ledger?.pendingVoiceQuotes) ? ledger.pendingVoiceQuotes : [];
  if (pending.length === 0) return [];
  if (!force && pending.length < minBatch) {
    const oldestFloor = pending.reduce((min, item) => {
      const f = Number(item?.floor);
      return Number.isFinite(f) ? Math.min(min, f) : min;
    }, Infinity);
    const cur = Number(currentFloor);
    const isStale = Number.isFinite(cur) && Number.isFinite(oldestFloor) && (cur - oldestFloor) >= staleFloors;
    if (!isStale) return [];
  }
  return pending.slice(0, maxItems).map(item => ({
    id: item.id,
    floor: item.floor,
    quote: item.quote,
    context: [item.prevSentence, item.unitText, item.nextSentence].filter(Boolean).join(' ').slice(0, 260),
    ...(Array.isArray(item.candidateSpeakers) && item.candidateSpeakers.length > 0
      ? { candidateSpeakers: item.candidateSpeakers }
      : {}),
  }));
}

/**
 * Applies Observer's hitchhiked `voiceAttributions` map (`{ vq_id: "peer_id|user|DROP" }`):
 * - Valid peer_id or "user" -> promotes to ledger.voiceCorpus with `speakerVerified: true`
 * - "DROP" / "none" / invalid non-peer -> drops cleanly
 * - Removes all resolved IDs from ledger.pendingVoiceQuotes
 */
export function applyVoiceAttributionResults(ledger, attributions: Record<string, any> = {}) {
  if (!ledger || typeof ledger !== 'object' || !attributions || typeof attributions !== 'object') {
    return { promoted: 0, dropped: 0 };
  }
  if (!Array.isArray(ledger.voiceCorpus)) ledger.voiceCorpus = [];
  if (!Array.isArray(ledger.pendingVoiceQuotes) || ledger.pendingVoiceQuotes.length === 0) {
    return { promoted: 0, dropped: 0 };
  }

  const pendingById = new Map(ledger.pendingVoiceQuotes.map(item => [item.id, item]));
  const existingCorpusKeys = new Set(
    ledger.voiceCorpus.map(x => `${x.speaker}::${normalizeQuoteKey(x.text)}`),
  );
  const handledIds = new Set<any>();
  let promoted = 0;
  let dropped = 0;

  for (const [vqId, rawTarget] of (Object.entries(attributions) as [string, any][])) {
    const pendingItem: any = pendingById.get(vqId);
    if (!pendingItem) continue;
    handledIds.add(vqId);
    const target = String(rawTarget || '').trim();
    if (!target || /^(?:drop|none|null|ignore|narration|ooc|inner)$/i.test(target)) {
      dropped++;
      continue;
    }

    let resolvedSpeaker = '';
    if (UNSAFE_KEYS.has(target)) {
      dropped++;
      continue;
    }
    if (target.toLowerCase() === 'user') {
      resolvedSpeaker = 'user';
    } else {
      const canon = resolveCanonicalPeerId(ledger, target);
      if (canon && !UNSAFE_KEYS.has(canon) && (canon === 'user' || Object.prototype.hasOwnProperty.call(ledger.peers || {}, canon))) {
        resolvedSpeaker = canon;
      } else {
        // Fallback: match by exact peer display name
        const byName = (Object.values(ledger.peers || {}) as any[]).find(
          p => p && p.status !== 'merged' && (p.name === target || (Array.isArray(p.aliases) && p.aliases.includes(target))),
        );
        if (byName?.id && !UNSAFE_KEYS.has(byName.id)) resolvedSpeaker = byName.id;
      }
    }

    if (!resolvedSpeaker) {
      dropped++;
      continue;
    }

    const k = `${resolvedSpeaker}::${normalizeQuoteKey(pendingItem.quote)}`;
    if (!existingCorpusKeys.has(k)) {
      existingCorpusKeys.add(k);
      ledger.voiceCorpus.push({
        id: makeShortId('vc'),
        floor: pendingItem.floor,
        speaker: resolvedSpeaker,
        text: pendingItem.quote,
        speakerVerified: true,
        source: 'ai_batch_verified',
      });
      promoted++;
    }
  }

  if (handledIds.size > 0) {
    ledger.pendingVoiceQuotes = ledger.pendingVoiceQuotes.filter(item => !handledIds.has(item.id));
  }
  if (promoted > 0) pruneVoiceCorpusPerPeer(ledger);
  return { promoted, dropped };
}
