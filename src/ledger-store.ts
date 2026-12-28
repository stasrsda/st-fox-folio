/**
 * ArcLedger v2 Ledger Store, Waterline, P0 Field Locks, Multi-NPC Graph & Custom Tables
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

import {
  computeFingerprint,
  changeRatioAgainstFingerprint,
  fnv1aHash,
  generateShortUid,
} from './message-key.js';

const NON_PRESENT_FRAMES = new Set(['flashback', 'dream', 'hypothetical', 'ooc']);
const VALID_PEER_STATUSES = new Set(['active', 'dormant', 'deceased', 'merged']);
const VALID_BELIEF_SOURCE_TYPES = new Set(['hearsay', 'rumor_false', 'inferred', 'distorted']);
const TIER_RANK = { transient: 0, recurring: 1, core: 2 };
const ROW_META_KEYS = new Set(['sourceFloor', 'updatedFloor', 'lockedFields', 'fieldLockFloors', 'userLocked', 'updatedAt', '_fieldBackups']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for any non-structured-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function dedupeStrings(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set<any>();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function ensureLockedFields(entity) {
  if (!Array.isArray(entity.lockedFields)) entity.lockedFields = [];
  if (!entity.fieldLockFloors || typeof entity.fieldLockFloors !== 'object') {
    entity.fieldLockFloors = {};
  }
  return entity.lockedFields;
}

function isFieldLocked(entity, field) {
  if (!entity) return false;
  if (entity.userLocked === true) return true;
  return Array.isArray(entity.lockedFields) && entity.lockedFields.includes(field);
}

function hasAnyLock(entity) {
  if (!entity) return false;
  return Boolean(entity.userLocked) || (Array.isArray(entity.lockedFields) && entity.lockedFields.length > 0);
}

function pruneFloorBoundFieldLocks(entity, cutoff) {
  if (!entity || !entity.fieldLockFloors || typeof entity.fieldLockFloors !== 'object') return;
  for (const [field, lockFloor] of (Object.entries(entity.fieldLockFloors) as [string, any][])) {
    if (lockFloor !== null && lockFloor !== undefined && lockFloor >= cutoff) {
      entity.lockedFields = (entity.lockedFields || []).filter(x => x !== field);
      delete entity.fieldLockFloors[field];
    }
  }
}

function hasGlobalFieldLock(entity, field) {
  if (!entity || !Array.isArray(entity.lockedFields) || !entity.lockedFields.includes(field)) return false;
  const lockFloor = entity.fieldLockFloors?.[field];
  return lockFloor === null || lockFloor === undefined;
}

function applyUnlockedFields(target, patch, allowedFields) {
  if (!target || target.userLocked === true || !patch || typeof patch !== 'object') return false;
  let changed = false;
  for (const field of allowedFields) {
    if (patch[field] === undefined) continue;
    if (isFieldLocked(target, field)) continue;
    target[field] = patch[field];
    changed = true;
  }
  return changed;
}

function resolveCanonicalPeerId(ledger, peerId, deltaPeerIdMap = null) {
  if (!peerId || typeof peerId !== 'string') return peerId;
  let cur = (deltaPeerIdMap && deltaPeerIdMap.has(peerId)) ? deltaPeerIdMap.get(peerId) : peerId;
  const visited = new Set<any>();
  while (ledger?.peers?.[cur]?.status === 'merged' && ledger.peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = ledger.peers[cur].mergedInto;
  }
  return cur;
}

function redirectPeerIdList(ledger, list, deltaPeerIdMap = null) {
  if (!Array.isArray(list)) return [];
  return dedupeStrings(list.map(id => resolveCanonicalPeerId(ledger, id, deltaPeerIdMap)));
}

function resolveBeliefPeerKey(ledger, rawKey, deltaPeerIdMap = null) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed || UNSAFE_KEYS.has(trimmed)) return null;
  if (trimmed === 'user') return 'user';
  const canonical = resolveCanonicalPeerId(ledger, trimmed, deltaPeerIdMap);
  if (
    canonical &&
    !UNSAFE_KEYS.has(canonical) &&
    ledger?.peers &&
    Object.prototype.hasOwnProperty.call(ledger.peers, canonical) &&
    ledger.peers[canonical]
  ) {
    return canonical;
  }
  const peers = (Object.values(ledger?.peers || {}) as any[]);
  const matchedActive = peers.find(
    p => p && p.status !== 'merged' && (p.name === trimmed || (Array.isArray(p.aliases) && p.aliases.includes(trimmed))),
  );
  if (matchedActive) {
    const resolved = resolveCanonicalPeerId(ledger, matchedActive.id);
    return resolved && !UNSAFE_KEYS.has(resolved) ? resolved : null;
  }
  const matchedAny = peers.find(
    p => p && (p.name === trimmed || (Array.isArray(p.aliases) && p.aliases.includes(trimmed))),
  );
  if (matchedAny) {
    const resolved = resolveCanonicalPeerId(ledger, matchedAny.id);
    return resolved && !UNSAFE_KEYS.has(resolved) ? resolved : null;
  }
  return canonical && !UNSAFE_KEYS.has(canonical) ? canonical : null;
}

function normalizeBeliefOverrides(ledger, raw, floorNum, deltaPeerIdMap = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, any> = {};
  for (const [rawKey, entry] of (Object.entries(raw) as [string, any][])) {
    if (UNSAFE_KEYS.has(rawKey)) continue;
    const peerId = resolveBeliefPeerKey(ledger, rawKey, deltaPeerIdMap);
    if (!peerId || UNSAFE_KEYS.has(peerId)) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.content !== 'string') continue;
    const content = entry.content.trim();
    if (!content) continue;
    const rawSourceType = typeof entry.sourceType === 'string' ? entry.sourceType.trim() : '';
    const sourceType = VALID_BELIEF_SOURCE_TYPES.has(rawSourceType) ? rawSourceType : 'distorted';
    const sourcePeerId = typeof entry.sourcePeerId === 'string'
      ? resolveBeliefPeerKey(ledger, entry.sourcePeerId, deltaPeerIdMap)
      : null;
    const resolvedFloor = entry.floor !== undefined && Number.isFinite(Number(entry.floor))
      ? Math.floor(Number(entry.floor))
      : (Number.isFinite(floorNum) ? floorNum : undefined);
    out[peerId] = {
      content,
      sourceType,
      ...(sourcePeerId ? { sourcePeerId } : {}),
      ...(resolvedFloor !== undefined ? { floor: resolvedFloor } : {}),
    };
  }
  return out;
}

function normalizeConflictRumors(ledger, raw, floorNum, deltaPeerIdMap = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, any> = {};
  for (const [rawKey, list] of (Object.entries(raw) as [string, any][])) {
    if (UNSAFE_KEYS.has(rawKey)) continue;
    const peerId = resolveBeliefPeerKey(ledger, rawKey, deltaPeerIdMap);
    if (!peerId || UNSAFE_KEYS.has(peerId)) continue;
    if (!Array.isArray(list)) continue;
    const targetList = Array.isArray(out[peerId]) ? out[peerId] : [];
    const seenContent = new Set(targetList.map(r => r.content));
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.content !== 'string') continue;
      const content = item.content.trim();
      if (!content || seenContent.has(content)) continue;
      seenContent.add(content);
      const rawSourceType = typeof item.sourceType === 'string' ? item.sourceType.trim() : '';
      const sourceType = VALID_BELIEF_SOURCE_TYPES.has(rawSourceType) ? rawSourceType : 'distorted';
      const resolvedFloor = item.floor !== undefined && Number.isFinite(Number(item.floor))
        ? Math.floor(Number(item.floor))
        : (Number.isFinite(floorNum) ? floorNum : undefined);
      targetList.push({
        content,
        sourceType,
        ...(resolvedFloor !== undefined ? { floor: resolvedFloor } : {}),
      });
    }
    if (targetList.length > 0) {
      out[peerId] = targetList;
    }
  }
  return out;
}

function mergeConflictRumorsMaps(existingMap, incomingMap) {
  const out: Record<string, any> = {};
  for (const [pid, list] of (Object.entries(existingMap && typeof existingMap === 'object' ? existingMap : {}) as [string, any][])) {
    if (UNSAFE_KEYS.has(pid) || !Array.isArray(list)) continue;
    out[pid] = list.map(r => ({ ...r }));
  }
  for (const [pid, list] of (Object.entries(incomingMap && typeof incomingMap === 'object' ? incomingMap : {}) as [string, any][])) {
    if (UNSAFE_KEYS.has(pid) || !Array.isArray(list)) continue;
    const existingList = Array.isArray(out[pid]) ? out[pid] : [];
    const seenContent = new Set(existingList.map(r => r?.content));
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.content || seenContent.has(item.content)) continue;
      seenContent.add(item.content);
      existingList.push({ ...item });
    }
    if (existingList.length > 0) {
      out[pid] = existingList;
    }
  }
  return out;
}

function normalizeFingerprintInput(fp) {
  if (!fp) return null;
  if (typeof fp === 'string') return computeFingerprint(fp);
  if (typeof fp === 'object') return deepClone(fp);
  return null;
}

/**
 * Compares a stored floor fingerprint against current cleaned floor text.
 * Accepts:
 *  - computeFingerprint(cleanText) objects ({ h, n, t?, mh? })
 *  - Pre-flight Ruling 2 objects ({ len, text?, sig? })
 *  - Test fingerprints ({ len, hash })
 */
function isFingerprintChanged(fp, cleanText) {
  if (!fp || typeof fp !== 'object') return false;
  const cur = String(cleanText ?? '');

  // Native src/message-key.js computeFingerprint shape: { h, n, t?, mh? }
  if (typeof fp.t === 'string' || typeof fp.mh === 'string' || typeof fp.h === 'string') {
    return changeRatioAgainstFingerprint(fp, cur) > 0.001;
  }

  // Ruling 2 shape: { len, text?, sig? }
  if (typeof fp.text === 'string' || typeof fp.sig === 'string' || Array.isArray(fp.sig)) {
    const encodedSig = Array.isArray(fp.sig)
      ? fp.sig.map(v => Number(v).toString(36)).join(',')
      : (typeof fp.sig === 'string' ? fp.sig : undefined);
    const adapted = {
      h: fp.hash,
      n: fp.len,
      t: typeof fp.text === 'string' ? fp.text : undefined,
      mh: encodedSig,
    };
    return changeRatioAgainstFingerprint(adapted, cur) > 0.001;
  }

  // Lightweight test fingerprint shape: { len, hash }
  if (fp.hash !== undefined || fp.len !== undefined) {
    const hashDiff = fp.hash !== undefined && fp.hash !== fnv1aHash(cur);
    const lenDiff = fp.len !== undefined && fp.len !== cur.length;
    return hashDiff || lenDiff;
  }

  return false;
}

function normalizeRecallFloors(list, maxHistory = null) {
  if (!Array.isArray(list)) return [];
  const normalized = [...new Set(
    list
      .filter(v => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 0)
      .map(v => Math.floor(Number(v))),
  )].sort((a, b) => a - b);
  if (maxHistory != null && Number.isFinite(maxHistory) && maxHistory > 0 && normalized.length > maxHistory) {
    return normalized.slice(-maxHistory);
  }
  return normalized;
}

function normalizeThreadStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return 'open';
  if (s === 'open' || s === 'armed' || s === 'dormant' || s === 'resolved' || s === 'dropped') return s;
  if (['active', 'pending', 'ongoing', 'in_progress', 'unresolved'].includes(s)) return 'open';
  if (['ready', 'triggered', 'imminent'].includes(s)) return 'armed';
  if (['paused', 'inactive'].includes(s)) return 'dormant';
  if (['closed', 'done', 'completed', 'settled'].includes(s)) return 'resolved';
  if (['cancelled', 'canceled', 'abandoned'].includes(s)) return 'dropped';
  return 'open';
}

const KNOT_AUTO_RESOLVE_RE = /(?:原悬心已解|心结已解|已解开|已化解|已清结|已销契|已焚毁|已作废|作废|已解决|已彻底解决|暂无碍|已无碍|已释怀|已和解|已结清|已澄清)[。！!]?$/;

function normalizeKnots(rawKnots, floorNum) {
  if (!Array.isArray(rawKnots)) return [];
  const out = [];
  for (const k of rawKnots) {
    if (typeof k === 'string') {
      const desc = k.trim();
      if (!desc) continue;
      const inferredResolved = KNOT_AUTO_RESOLVE_RE.test(desc);
      out.push({
        id: generateShortUid('knot'),
        desc,
        intensity: 'medium',
        sinceFloor: floorNum,
        status: inferredResolved ? 'resolved' : 'open',
        ...(inferredResolved ? { resolvedFloor: floorNum } : {}),
        userLocked: false,
      });
      continue;
    }
    if (!k || typeof k !== 'object') continue;
    const desc = k.desc ?? '';
    const inferredResolved = k.status !== 'dropped' && KNOT_AUTO_RESOLVE_RE.test(String(desc).trim());
    const st = k.status === 'resolved' || k.status === 'dropped' ? k.status : (inferredResolved ? 'resolved' : (k.status || 'open'));
    out.push({
      id: k.id || generateShortUid('knot'),
      desc,
      intensity: k.intensity || 'medium',
      sinceFloor: k.sinceFloor !== undefined ? k.sinceFloor : floorNum,
      status: st,
      ...((k.resolvedFloor !== undefined || st === 'resolved') ? { resolvedFloor: k.resolvedFloor !== undefined ? k.resolvedFloor : floorNum } : {}),
      ...(typeof k.resolvedReason === 'string' && k.resolvedReason.trim() ? { resolvedReason: k.resolvedReason.trim() } : {}),
      userLocked: Boolean(k.userLocked),
    });
  }
  return out;
}

function normalizeHabits(rawHabits, floorNum) {
  if (!Array.isArray(rawHabits)) return [];
  return rawHabits
    .filter(h => h && typeof h === 'object')
    .map(h => ({
      id: h.id || generateShortUid('hab'),
      cue: h.cue ?? '',
      behavior: h.behavior ?? '',
      evidenceFloors: Array.isArray(h.evidenceFloors)
        ? ([...new Set(h.evidenceFloors.filter(Number.isFinite))] as number[]).sort((a, b) => a - b)
        : (floorNum != null ? [floorNum] : []),
      cooldownFloors: Number.isFinite(h.cooldownFloors) ? h.cooldownFloors : 8,
      lastTriggeredFloor: h.lastTriggeredFloor !== undefined ? h.lastTriggeredFloor : floorNum,
      userLocked: Boolean(h.userLocked),
    }));
}

function normalizeEpistemicNotes(rawNotes, floorNum) {
  if (!Array.isArray(rawNotes)) return [];
  return rawNotes
    .filter(n => n != null)
    .map(n => {
      if (typeof n === 'string') {
        return {
          id: generateShortUid('epn'),
          text: n,
          sourceFloor: floorNum,
          userLocked: false,
        };
      }
      return {
        id: n.id || generateShortUid('epn'),
        text: n.text ?? n.note ?? '',
        sourceFloor: n.sourceFloor !== undefined ? n.sourceFloor : floorNum,
        userLocked: Boolean(n.userLocked),
      };
    });
}

function normalizeKnotTextForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s，,。\.、；;：:！!？?（()）【】《》「」『』""''—\-·]/g, '');
}

function bigramDiceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const mapA = new Map<any, any>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    mapA.set(bg, (mapA.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const cnt = mapA.get(bg) || 0;
    if (cnt > 0) {
      inter++;
      mapA.set(bg, cnt - 1);
    }
  }
  return (2 * inter) / ((a.length - 1) + (b.length - 1));
}

function findMatchingExistingKnot(existingKnots, raw) {
  if (raw.id) {
    const byId = existingKnots.find(k => k && typeof k === 'object' && k.id === raw.id);
    if (byId) return byId;
  }
  const rawDesc = String(raw.desc || '').trim();
  if (!rawDesc) return null;
  const exact = existingKnots.find(k => k && typeof k === 'object' && k.desc === rawDesc);
  if (exact) return exact;
  const normRaw = normalizeKnotTextForMatch(rawDesc);
  if (normRaw.length < 6) return null;
  let best = null;
  let bestScore = 0;
  for (const k of existingKnots) {
    if (!k || typeof k !== 'object' || !k.desc) continue;
    const normK = normalizeKnotTextForMatch(k.desc);
    if (normK.length < 6) continue;
    if (normK === normRaw) return k;
    const shorter = Math.min(normK.length, normRaw.length);
    const longer = Math.max(normK.length, normRaw.length);
    if (shorter >= 8 && (normK.includes(normRaw) || normRaw.includes(normK)) && shorter / longer >= 0.55) {
      return k;
    }
    const sim = bigramDiceSimilarity(normK, normRaw);
    if (sim >= 0.72 && sim > bestScore) {
      bestScore = sim;
      best = k;
    }
  }
  return best;
}

function mergeKnotsWithInertia(existingKnots, incomingKnots, floorNum) {
  if (!Array.isArray(existingKnots)) existingKnots = [];
  if (!Array.isArray(incomingKnots) || incomingKnots.length === 0) return existingKnots;

  for (const item of incomingKnots) {
    const raw = typeof item === 'string'
      ? (item.trim() ? { desc: item.trim(), status: 'open', intensity: 'medium' } : null)
      : item;
    if (!raw || typeof raw !== 'object') continue;
    const existing = findMatchingExistingKnot(existingKnots, raw);
    const descText = String(raw.desc ?? existing?.desc ?? '').trim();
    const inferredResolved = raw.status !== 'dropped' && KNOT_AUTO_RESOLVE_RE.test(descText);
    const targetStatus = raw.status === 'resolved' || raw.status === 'dropped'
      ? raw.status
      : (inferredResolved ? 'resolved' : raw.status);
    if (existing) {
      if (existing.userLocked === true) continue;
      if (raw.desc !== undefined && String(raw.desc).trim()) existing.desc = String(raw.desc).trim();
      if (raw.intensity !== undefined) existing.intensity = raw.intensity;
      if (targetStatus === 'resolved' || targetStatus === 'dropped') {
        existing.status = targetStatus;
        existing.resolvedFloor = raw.resolvedFloor !== undefined ? raw.resolvedFloor : floorNum;
      } else if (targetStatus !== undefined && existing.status !== 'open') {
        existing.status = targetStatus;
      }
    } else {
      const initStatus = targetStatus || 'open';
      existingKnots.push({
        id: raw.id || generateShortUid('knot'),
        desc: raw.desc ?? '',
        intensity: raw.intensity || 'medium',
        sinceFloor: raw.sinceFloor !== undefined ? raw.sinceFloor : floorNum,
        status: initStatus,
        ...((raw.resolvedFloor !== undefined || initStatus === 'resolved') ? { resolvedFloor: raw.resolvedFloor !== undefined ? raw.resolvedFloor : floorNum } : {}),
        userLocked: Boolean(raw.userLocked),
      });
    }
  }
  return existingKnots;
}

function mergeHabits(existingHabits, incomingHabits, floorNum) {
  if (!Array.isArray(existingHabits)) existingHabits = [];
  if (!Array.isArray(incomingHabits) || incomingHabits.length === 0) return existingHabits;

  for (const raw of incomingHabits) {
    if (!raw || typeof raw !== 'object') continue;
    const existing = existingHabits.find(
      h => (raw.id && h.id === raw.id) || (!raw.id && raw.cue && h.cue === raw.cue),
    );
    if (existing) {
      if (existing.userLocked === true) continue;
      if (raw.cue !== undefined) existing.cue = raw.cue;
      if (raw.behavior !== undefined) existing.behavior = raw.behavior;
      if (Number.isFinite(raw.cooldownFloors)) existing.cooldownFloors = raw.cooldownFloors;
      if (raw.lastTriggeredFloor !== undefined && Number.isFinite(Number(raw.lastTriggeredFloor))) {
        existing.lastTriggeredFloor = Math.max(existing.lastTriggeredFloor ?? -1, Math.floor(Number(raw.lastTriggeredFloor)));
      }
      const mergedFloors = new Set(Array.isArray(existing.evidenceFloors) ? existing.evidenceFloors : []);
      if (Array.isArray(raw.evidenceFloors)) {
        for (const f of raw.evidenceFloors) if (Number.isFinite(f)) mergedFloors.add(f);
      } else if (Number.isFinite(floorNum)) {
        mergedFloors.add(floorNum);
      }
      existing.evidenceFloors = ([...mergedFloors] as number[]).sort((a, b) => a - b);
    } else {
      existingHabits.push(...normalizeHabits([raw], floorNum));
    }
  }
  return existingHabits;
}

function mergeEpistemicNotes(existingNotes, incomingNotes, floorNum) {
  if (!Array.isArray(existingNotes)) existingNotes = [];
  const normalized = normalizeEpistemicNotes(incomingNotes, floorNum);
  for (const note of normalized) {
    if (!note.text) continue;
    const exists = existingNotes.find(e => (note.id && e.id === note.id) || e.text === note.text);
    if (!exists) existingNotes.push(note);
  }
  return existingNotes;
}

function upsertRelationInternal(ledger, rawRel, floorNum, deltaPeerIdMap = null) {
  if (!rawRel || typeof rawRel !== 'object') return;
  const rawFrom = typeof rawRel.fromId === 'string' ? rawRel.fromId.trim() : '';
  const rawTo = typeof rawRel.toId === 'string' ? rawRel.toId.trim() : '';
  const fromId = resolveCanonicalPeerId(ledger, rawFrom, deltaPeerIdMap);
  const toId = resolveCanonicalPeerId(ledger, rawTo, deltaPeerIdMap);
  if (!fromId || !toId || fromId === toId) return;

  // Match strictly by directed pair (fromId, toId) so a colliding LLM-invented rel.id never overwrites another pair
  let existing = ledger.relations.find(r => r.fromId === fromId && r.toId === toId);

  if (!existing) {
    const rawId = typeof rawRel.id === 'string' ? rawRel.id.trim() : '';
    const isIdTaken = id => Boolean(id && ledger.relations.some(r => r && r.id === id));
    const preferredFallback = `rel_${fromId}_to_${toId}`;
    const safeRelId = (!rawId || isIdTaken(rawId))
      ? (isIdTaken(preferredFallback) ? generateShortUid('rel') : preferredFallback)
      : rawId;
    const rel = {
      id: safeRelId,
      fromId,
      toId,
      label: rawRel.label || '',
      surfaceAttitude: rawRel.surfaceAttitude || '',
      innerAttitude: rawRel.innerAttitude || '',
      emotionalArc: rawRel.emotionalArc || '',
      attitudeHistory: Array.isArray(rawRel.attitudeHistory) ? deepClone(rawRel.attitudeHistory) : [],
      openKnots: normalizeKnots(rawRel.openKnots, floorNum),
      secretsWithheld: dedupeStrings([
        ...(Array.isArray(rawRel.secretsWithheld) ? rawRel.secretsWithheld : []),
        ...(Array.isArray(rawRel.secretsWithheldAdd) ? rawRel.secretsWithheldAdd : []),
      ]),
      debtsAndPromises: dedupeStrings([
        ...(Array.isArray(rawRel.debtsAndPromises) ? rawRel.debtsAndPromises : []),
        ...(Array.isArray(rawRel.debtsAndPromisesAdd) ? rawRel.debtsAndPromisesAdd : []),
      ]),
      sharedHabits: normalizeHabits(rawRel.sharedHabits, floorNum),
      sourceFloor: rawRel.sourceFloor !== undefined ? rawRel.sourceFloor : floorNum,
      updatedFloor: floorNum,
      lockedFields: Array.isArray(rawRel.lockedFields) ? dedupeStrings(rawRel.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(rawRel.userLocked),
    };
    ledger.relations.push(rel);
    return;
  }

  if (existing.userLocked === true) return;

  const prevSurface = String(existing.surfaceAttitude || '').trim();
  const prevInner = String(existing.innerAttitude || '').trim();
  const prevFloor = existing.updatedFloor ?? existing.sourceFloor ?? 0;

  applyUnlockedFields(existing, rawRel, ['label', 'surfaceAttitude', 'innerAttitude', 'emotionalArc']);

  const nextSurface = String(existing.surfaceAttitude || '').trim();
  const nextInner = String(existing.innerAttitude || '').trim();
  if (nextSurface !== prevSurface || nextInner !== prevInner) {
    if (!Array.isArray(existing.attitudeHistory)) existing.attitudeHistory = [];
    const lastHist = existing.attitudeHistory[existing.attitudeHistory.length - 1];
    if (!lastHist || lastHist.changedFloor !== floorNum || lastHist.surfaceAttitude !== prevSurface || lastHist.innerAttitude !== prevInner) {
      existing.attitudeHistory.push({
        floor: prevFloor,
        changedFloor: floorNum,
        surfaceAttitude: prevSurface,
        innerAttitude: prevInner,
      });
    }
  }
  if (!isFieldLocked(existing, 'secretsWithheld')) {
    let nextSecrets = Array.isArray(existing.secretsWithheld) ? [...existing.secretsWithheld] : [];
    let secretsChanged = false;
    if (Array.isArray(rawRel.secretsWithheld) && rawRel.secretsWithheld.length > 0) {
      nextSecrets = dedupeStrings([...nextSecrets, ...rawRel.secretsWithheld]);
      secretsChanged = true;
    }
    if (Array.isArray(rawRel.secretsWithheldAdd) && rawRel.secretsWithheldAdd.length > 0) {
      nextSecrets = dedupeStrings([...nextSecrets, ...rawRel.secretsWithheldAdd]);
      secretsChanged = true;
    }
    if (Array.isArray(rawRel.secretsWithheldRemove) && rawRel.secretsWithheldRemove.length > 0) {
      const remSet = new Set<string>(rawRel.secretsWithheldRemove.map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
      nextSecrets = nextSecrets.filter(s => {
        const lower = String(s || '').trim().toLowerCase();
        for (const r of remSet) {
          if (lower === r || (r.length >= 4 && lower.includes(r))) return false;
        }
        return true;
      });
      secretsChanged = true;
    }
    if (secretsChanged) existing.secretsWithheld = nextSecrets;
  }
  if (!isFieldLocked(existing, 'debtsAndPromises')) {
    let nextDebts = Array.isArray(existing.debtsAndPromises) ? [...existing.debtsAndPromises] : [];
    let debtsChanged = false;
    if (Array.isArray(rawRel.debtsAndPromises) && rawRel.debtsAndPromises.length > 0) {
      nextDebts = dedupeStrings([...nextDebts, ...rawRel.debtsAndPromises]);
      debtsChanged = true;
    }
    if (Array.isArray(rawRel.debtsAndPromisesAdd) && rawRel.debtsAndPromisesAdd.length > 0) {
      nextDebts = dedupeStrings([...nextDebts, ...rawRel.debtsAndPromisesAdd]);
      debtsChanged = true;
    }
    if (Array.isArray(rawRel.debtsAndPromisesRemove) && rawRel.debtsAndPromisesRemove.length > 0) {
      const remSet = new Set<string>(rawRel.debtsAndPromisesRemove.map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
      nextDebts = nextDebts.filter(s => {
        const lower = String(s || '').trim().toLowerCase();
        for (const r of remSet) {
          if (lower === r || (r.length >= 4 && lower.includes(r))) return false;
        }
        return true;
      });
      debtsChanged = true;
    }
    if (debtsChanged) existing.debtsAndPromises = nextDebts;
  }
  if (!isFieldLocked(existing, 'openKnots') && Array.isArray(rawRel.openKnots)) {
    existing.openKnots = mergeKnotsWithInertia(existing.openKnots, rawRel.openKnots, floorNum);
  }
  if (!isFieldLocked(existing, 'sharedHabits') && Array.isArray(rawRel.sharedHabits)) {
    existing.sharedHabits = mergeHabits(existing.sharedHabits, rawRel.sharedHabits, floorNum);
  }
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

function normalizeThreadTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\-_·•—–,，。、：:；;！？!?（）()【】\[\]「」『』“”"'`]+/g, '')
    .trim();
}

function buildCharBigrams(str) {
  const s = normalizeThreadTitleKey(str);
  if (!s) return new Set<any>();
  if (s.length <= 2) return new Set([s]);
  const out = new Set<any>();
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function threadTitleSimilarity(titleA, titleB) {
  const a = normalizeThreadTitleKey(titleA);
  const b = normalizeThreadTitleKey(titleB);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const biA = buildCharBigrams(a);
  const biB = buildCharBigrams(b);
  if (biA.size === 0 || biB.size === 0) return 0;
  let overlap = 0;
  for (const bg of biA) {
    if (biB.has(bg)) overlap++;
  }
  return (2 * overlap) / (biA.size + biB.size);
}

function findMatchingThread(threads, rawThread) {
  const list = Array.isArray(threads) ? threads : [];
  const rawId = String(rawThread?.id || '').trim();
  if (rawId) {
    const byId = list.find(t => t && t.id === rawId);
    if (byId) return byId;
  }
  const titleKey = normalizeThreadTitleKey(rawThread?.title);
  if (!titleKey) return null;

  // 1. Exact normalized title match (prefer open/armed/dormant so closing updates hit the open one)
  const exactMatches = list.filter(t => t && normalizeThreadTitleKey(t.title) === titleKey);
  if (exactMatches.length > 0) {
    return exactMatches.find(t => t.status !== 'resolved' && t.status !== 'dropped') || exactMatches[0];
  }

  // 2. High bigram Dice similarity (>= 0.72) against existing active threads
  let best = null;
  let bestScore = 0;
  for (const t of list) {
    if (!t || t.status === 'resolved' || t.status === 'dropped') continue;
    const sim = threadTitleSimilarity(t.title, rawThread.title);
    if (sim >= 0.72 && sim > bestScore) {
      bestScore = sim;
      best = t;
    }
  }
  return best;
}

function upsertThreadInternal(ledger, rawThread, floorNum, deltaPeerIdMap = null) {
  if (!rawThread || typeof rawThread !== 'object') return;
  const existing = findMatchingThread(ledger.threads, rawThread);
  const id = existing?.id || rawThread.id || generateShortUid('th');

  if (!existing) {
    ledger.threads.push({
      id,
      type: rawThread.type || 'plot_mystery',
      title: rawThread.title || '',
      detail: rawThread.detail || '',
      involvedPeers: redirectPeerIdList(ledger, rawThread.involvedPeers, deltaPeerIdMap),
      knownBy: redirectPeerIdList(ledger, rawThread.knownBy || ['user'], deltaPeerIdMap),
      ...(typeof rawThread.visibility === 'string' && rawThread.visibility.trim() ? { visibility: rawThread.visibility.trim() } : {}),
      triggerCues: dedupeStrings(rawThread.triggerCues),
      status: normalizeThreadStatus(rawThread.status),
      createdFloor: rawThread.createdFloor !== undefined ? rawThread.createdFloor : floorNum,
      sourceFloor: rawThread.sourceFloor !== undefined ? rawThread.sourceFloor : floorNum,
      updatedFloor: rawThread.updatedFloor !== undefined ? rawThread.updatedFloor : floorNum,
      ...(rawThread.resolvedFloor !== undefined ? { resolvedFloor: rawThread.resolvedFloor } : {}),
      lockedFields: Array.isArray(rawThread.lockedFields) ? dedupeStrings(rawThread.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(rawThread.userLocked),
    });
    return;
  }

  if (existing.userLocked === true) return;

  const normalizedPatch = {
    ...rawThread,
    ...(rawThread.status !== undefined ? { status: normalizeThreadStatus(rawThread.status) } : {}),
  };
  applyUnlockedFields(existing, normalizedPatch, ['type', 'title', 'detail', 'status', 'visibility']);
  if (!isFieldLocked(existing, 'involvedPeers') && Array.isArray(rawThread.involvedPeers)) {
    existing.involvedPeers = redirectPeerIdList(ledger, [...(existing.involvedPeers || []), ...rawThread.involvedPeers], deltaPeerIdMap);
  }
  if (!isFieldLocked(existing, 'knownBy') && Array.isArray(rawThread.knownBy)) {
    existing.knownBy = redirectPeerIdList(ledger, [...(existing.knownBy || []), ...rawThread.knownBy], deltaPeerIdMap);
  }
  if (!isFieldLocked(existing, 'triggerCues') && Array.isArray(rawThread.triggerCues)) {
    existing.triggerCues = dedupeStrings([...(existing.triggerCues || []), ...rawThread.triggerCues]);
  }
  if (normalizedPatch.status === 'resolved' && !isFieldLocked(existing, 'status')) {
    existing.resolvedFloor = rawThread.resolvedFloor !== undefined ? rawThread.resolvedFloor : floorNum;
  }
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

function upsertWorldCollectionEntry(collection, rawEntry, allowedFields, floorNum) {
  if (!rawEntry || typeof rawEntry !== 'object') return;
  if (rawEntry.frame && rawEntry.frame !== 'present') return;
  const id = rawEntry.id || generateShortUid('w');
  const existing = collection.find(item => (rawEntry.id && item.id === rawEntry.id) || (!rawEntry.id && rawEntry.name && item.name === rawEntry.name));
  if (!existing) {
    const entry = {
      id,
      sourceFloor: rawEntry.sourceFloor !== undefined ? rawEntry.sourceFloor : floorNum,
      updatedFloor: floorNum,
      history: Array.isArray(rawEntry.history) ? deepClone(rawEntry.history) : [],
      lockedFields: Array.isArray(rawEntry.lockedFields) ? dedupeStrings(rawEntry.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(rawEntry.userLocked),
    };
    for (const f of allowedFields) {
      if (rawEntry[f] !== undefined) entry[f] = deepClone(rawEntry[f]);
    }
    collection.push(entry);
    return;
  }
  if (existing.userLocked === true) return;
  const changes: Record<string, any> = {};
  for (const f of allowedFields) {
    if (rawEntry[f] === undefined) continue;
    if (isFieldLocked(existing, f)) continue;
    const prevVal = existing[f];
    const nextVal = rawEntry[f];
    const same = JSON.stringify(prevVal ?? null) === JSON.stringify(nextVal ?? null);
    if (!same) {
      changes[f] = { from: prevVal !== undefined ? deepClone(prevVal) : null, to: deepClone(nextVal) };
    }
  }
  applyUnlockedFields(existing, rawEntry, allowedFields);
  if (Object.keys(changes).length > 0 && Number.isFinite(floorNum)) {
    if (!Array.isArray(existing.history)) existing.history = [];
    const lastH = existing.history[existing.history.length - 1];
    if (lastH && lastH.floor === floorNum && lastH.changes && typeof lastH.changes === 'object') {
      for (const [k, v] of (Object.entries(changes) as [string, any][])) {
        if (!lastH.changes[k]) {
          lastH.changes[k] = v;
        } else {
          lastH.changes[k].to = v.to;
        }
      }
    } else {
      existing.history.push({ floor: floorNum, changes });
    }
  }
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

const VALID_OVERRIDE_CATEGORIES = new Set(['death', 'faction', 'location', 'status', 'rule']);

function upsertCanonicalOverride(ledger, rawOverride, floorNum) {
  if (!rawOverride || typeof rawOverride !== 'object') return;
  if (rawOverride.frame && rawOverride.frame !== 'present') return;
  const summary = String(rawOverride.summary || rawOverride.fact || '').trim();
  if (!summary) return;
  if (!Array.isArray(ledger.worldState.canonicalOverrides)) {
    ledger.worldState.canonicalOverrides = [];
  }
  const list = ledger.worldState.canonicalOverrides;
  const subject = String(rawOverride.subject || '').trim();
  const category = VALID_OVERRIDE_CATEGORIES.has(rawOverride.category) ? rawOverride.category : 'status';
  const existing = list.find(item =>
    (rawOverride.id && item.id === rawOverride.id) ||
    (subject && item.subject && item.subject.toLowerCase() === subject.toLowerCase() && item.category === category) ||
    item.summary === summary,
  );
  if (!existing) {
    list.push({
      id: rawOverride.id || generateShortUid('ovr'),
      subject: subject || summary.slice(0, 16),
      summary,
      category,
      active: rawOverride.active !== false,
      sourceFloor: rawOverride.sourceFloor !== undefined ? rawOverride.sourceFloor : floorNum,
      updatedFloor: floorNum,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: Boolean(rawOverride.userLocked),
    });
    return;
  }
  if (existing.userLocked === true) return;
  applyUnlockedFields(existing, {
    subject: subject || existing.subject,
    summary,
    category,
    ...(rawOverride.active !== undefined ? { active: Boolean(rawOverride.active) } : {}),
  }, ['subject', 'summary', 'category', 'active']);
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

const VALID_CLOCK_STATUSES = new Set(['active', 'triggered', 'paused', 'cancelled']);

function applyClockUpdate(ledger, rawClock, floorNum) {
  if (!rawClock || typeof rawClock !== 'object') return;
  if (rawClock.frame && rawClock.frame !== 'present') return;
  if (!Array.isArray(ledger.worldState.clocks)) {
    ledger.worldState.clocks = [];
  }
  const list = ledger.worldState.clocks;
  const name = String(rawClock.name || rawClock.title || '').trim();
  const existing = list.find(c =>
    (rawClock.id && c.id === rawClock.id) ||
    (name && c.name && c.name.toLowerCase() === name.toLowerCase()),
  );
  if (!existing) {
    if (!name) return;
    const maxVal = Math.max(2, Math.min(12, Math.floor(Number(rawClock.max) || 4)));
    const initCur = Math.max(0, Math.min(maxVal, Math.floor(Number(rawClock.current ?? rawClock.delta ?? 1) || 0)));
    const status = VALID_CLOCK_STATUSES.has(rawClock.status)
      ? rawClock.status
      : (initCur >= maxVal ? 'triggered' : 'active');
    const created = {
      id: rawClock.id || generateShortUid('clk'),
      name,
      owner: String(rawClock.owner || rawClock.faction || '').trim(),
      current: initCur,
      max: maxVal,
      triggerEffect: String(rawClock.triggerEffect || rawClock.consequence || '').trim(),
      status,
      sourceFloor: rawClock.sourceFloor !== undefined ? rawClock.sourceFloor : floorNum,
      updatedFloor: floorNum,
      triggeredFloor: status === 'triggered' ? floorNum : null,
      history: [{ floor: floorNum, from: 0, to: initCur, prevStatus: 'active', nextStatus: status, note: String(rawClock.note || '新建进度钟').trim() }],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: Boolean(rawClock.userLocked),
    };
    list.push(created);
    return;
  }
  if (existing.userLocked === true) return;
  const prevCurrent = Number(existing.current) || 0;
  const prevStatus = existing.status || 'active';
  // Rollback data must outlive UI history windows. Store only changed clock metadata.
  const prevMeta = {
    owner: existing.owner, max: existing.max, triggerEffect: existing.triggerEffect,
    triggeredFloor: existing.triggeredFloor ?? null,
  };
  const requestedMax = rawClock.max !== undefined && !isFieldLocked(existing, 'max')
    ? Math.max(2, Math.min(12, Math.floor(Number(rawClock.max) || existing.max || 4)))
    : (existing.max || 4);
  const maxVal = isFieldLocked(existing, 'current') ? Math.max(requestedMax, prevCurrent) : requestedMax;
  existing.max = maxVal;

  let nextCurrent = Math.min(prevCurrent, maxVal);
  if (!isFieldLocked(existing, 'current')) {
    if (rawClock.current !== undefined && Number.isFinite(Number(rawClock.current))) {
      nextCurrent = Math.max(0, Math.min(maxVal, Math.floor(Number(rawClock.current))));
    } else if (rawClock.delta !== undefined && Number.isFinite(Number(rawClock.delta))) {
      nextCurrent = Math.max(0, Math.min(maxVal, prevCurrent + Math.trunc(Number(rawClock.delta))));
    }
  }
  let nextStatus = prevStatus;
  if (!isFieldLocked(existing, 'status')) {
    if (VALID_CLOCK_STATUSES.has(rawClock.status)) {
      nextStatus = rawClock.status;
    } else if (nextCurrent >= maxVal && prevStatus === 'active') {
      nextStatus = 'triggered';
    } else if (nextCurrent < maxVal && prevStatus === 'triggered') {
      nextStatus = 'active';
    }
  }
  if (rawClock.owner !== undefined && !isFieldLocked(existing, 'owner')) {
    existing.owner = String(rawClock.owner || '').trim();
  }
  if (rawClock.triggerEffect !== undefined && !isFieldLocked(existing, 'triggerEffect')) {
    existing.triggerEffect = String(rawClock.triggerEffect || '').trim();
  }
  existing.current = nextCurrent;
  existing.status = nextStatus;
  if (nextStatus === 'triggered' && prevStatus !== 'triggered') {
    existing.triggeredFloor = floorNum;
    const obsId = `obs_clock_${existing.id}_${floorNum}`;
    if (!ledger.observations.some(o => o.id === obsId)) {
      ledger.observations.push({
        id: obsId,
        sourceFloor: floorNum,
        category: 'event',
        frame: 'present',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: `【暗线爆发】${existing.name}（${existing.current}/${existing.max}）：${existing.triggerEffect || '进度钟已满格触发'}`,
        salience: 0.85,
        archived: false,
        quoteRefs: [],
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      });
    }
  }
  const changedMeta = Object.fromEntries(
    Object.entries(prevMeta).filter(([field, value]) => value !== existing[field]),
  );
  if (nextCurrent !== prevCurrent || nextStatus !== prevStatus || rawClock.note || Object.keys(changedMeta).length) {
    if (!Array.isArray(existing.history)) existing.history = [];
    existing.history.push({
      floor: floorNum,
      ...(Object.keys(changedMeta).length ? { previousFields: changedMeta } : {}),
      from: prevCurrent,
      to: nextCurrent,
      prevStatus,
      nextStatus,
      note: String(rawClock.note || '').trim(),
    });
  }
  if (Number.isFinite(floorNum)) {
    existing.updatedFloor = Math.max(existing.updatedFloor ?? -1, floorNum);
  }
}

function peerHasOpenKnotOrActiveThread(ledger, peerId) {
  for (const rel of ledger.relations || []) {
    if (rel.fromId !== peerId && rel.toId !== peerId) continue;
    if (Array.isArray(rel.openKnots) && rel.openKnots.some(k => k && k.status === 'open')) {
      return true;
    }
  }
  for (const thread of ledger.threads || []) {
    if (thread.status !== 'open' && thread.status !== 'armed') continue;
    if (Array.isArray(thread.involvedPeers) && thread.involvedPeers.includes(peerId)) {
      return true;
    }
  }
  return false;
}

function evaluatePeerPromotions(ledger) {
  const promoted = [];
  const highPriorityPeers = new Set<any>();
  for (const obs of ledger.observations || []) {
    if (obs.priority === 'high' && Array.isArray(obs.knownBy)) {
      for (const pid of obs.knownBy) highPriorityPeers.add(pid);
    }
  }
  const activeThreadPeers = new Set<any>();
  for (const thread of ledger.threads || []) {
    if ((thread.status === 'open' || thread.status === 'armed') && Array.isArray(thread.involvedPeers)) {
      for (const pid of thread.involvedPeers) activeThreadPeers.add(pid);
    }
  }

  for (const peer of (Object.values(ledger.peers || {}) as any[])) {
    if (!peer || peer.id === 'user' || peer.status === 'merged' || peer.status === 'deceased') continue;
    if (peer.userLocked === true || isFieldLocked(peer, 'tier')) continue;

    if (peer.tier === 'transient') {
      const shouldPromoteToRecurring =
        (peer.interactionCount || 0) >= 2 ||
        highPriorityPeers.has(peer.id) ||
        activeThreadPeers.has(peer.id);
      if (shouldPromoteToRecurring) {
        peer.tier = 'recurring';
        promoted.push(peer.id);
      }
    }

    if (peer.tier === 'recurring') {
      let openKnotCount = 0;
      let hasHighTensionKnot = false;
      for (const rel of ledger.relations || []) {
        if (rel.fromId !== peer.id && rel.toId !== peer.id) continue;
        for (const k of rel.openKnots || []) {
          if (k && k.status === 'open') {
            openKnotCount++;
            if (k.intensity === 'high') hasHighTensionKnot = true;
          }
        }
      }
      const shouldPromoteToCore =
        openKnotCount >= 2 ||
        (hasHighTensionKnot && (peer.interactionCount || 0) >= 3);
      if (shouldPromoteToCore) {
        peer.tier = 'core';
        if (!promoted.includes(peer.id)) promoted.push(peer.id);
      }
    }
  }
  return promoted;
}

function wakePeerIfDormant(ledger, peerId, floorNum) {
  const canonicalId = resolveCanonicalPeerId(ledger, peerId);
  const peer = ledger.peers?.[canonicalId];
  if (!peer || peer.status === 'merged' || peer.status === 'deceased') return;
  if (peer.userLocked === true) return;
  if (peer.status === 'dormant' && !isFieldLocked(peer, 'status')) {
    peer.status = 'active';
  }
  if (Number.isFinite(floorNum)) {
    peer.lastSeenFloor = Math.max(peer.lastSeenFloor ?? -1, floorNum);
  }
}

function recomputeLastArchivedFloor(ledger, maxAllowed = Infinity) {
  let maxFloor = -1;
  for (const [key, entry] of (Object.entries(ledger.floorIndex || {}) as [string, any][])) {
    const f = Number(key);
    if (!Number.isFinite(f) || f > maxAllowed) continue;
    if (entry && (entry.status === 'archived' || entry.status === 'skipped_by_safety')) {
      if (f > maxFloor) maxFloor = f;
    }
  }
  ledger.lastArchivedFloor = maxFloor;
}

function cloneLedgerStateForUndo(ledger) {
  const copy: Record<string, any> = {};
  for (const key of Object.keys(ledger)) {
    if (key === 'undoBuffer' || key === 'embeddingIndex' || key === 'staticPrefixSnapshot') continue;
    copy[key] = deepClone(ledger[key]);
  }
  return copy;
}

/* ==================== Exported Public API ==================== */

export function createEmptyLedger({ ledgerId, boundChatId }: Record<string, any> = {}) {
  const now = Date.now();
  return {
    schemaVersion: 2,
    ledgerId: ledgerId || generateShortUid('lg'),
    boundChatId: boundChatId ?? '',
    sessionToken: generateShortUid('sess'),
    createdAt: now,
    updatedAt: now,
    lastArchivedFloor: -1,
    floorIndex: {},
    observations: [],
    epochs: [],
    sagas: [],
    voiceCorpus: [],
    pendingVoiceQuotes: [],
    peers: {},
    relations: [],
    threads: [],
    worldState: {
      sceneState: {
        storyTime: '',
        location: '',
        presentPeers: [],
        atmosphere: '',
        ongoingActivity: '',
        sourceFloor: null,
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      },
      locations: [],
      factions: [],
      items: [],
      canonicalOverrides: [],
      clocks: [],
    },
    mvuMirror: {
      detected: false,
      trackedKeys: [],
      latestValues: {},
      recentDeltas: [],
    },
    customTables: {},
    disabledBuiltins: [],
    staticPrefixSnapshot: null,
    embeddingIndex: {},
    undoBuffer: null,
  };
}

export function getEligibleArchiveFloor(chatLength, { skipLatestFloor = true }: Record<string, any> = {}) {
  if (!Number.isFinite(chatLength)) return -1;
  const len = Math.floor(chatLength);
  if (skipLatestFloor) {
    return len < 2 ? -1 : len - 2;
  }
  return len < 1 ? -1 : len - 1;
}

const VALID_KNOWLEDGE_SCOPES = new Set(['public_world', 'scene_witnessed', 'subset_private', 'inner_only']);
const VALID_KNOWLEDGE_SOURCES = new Set(['witnessed', 'told_by', 'inferred', 'deceived_by', 'rumor', 'special_ability']);
const VALID_KNOWLEDGE_STANCES = new Set(['accepted', 'doubted', 'rejected']);
const VALID_BELIEF_STATUSES = new Set(['believed', 'doubted', 'denied']);

/**
 * Records the FIRST pre-mutation epistemic state snapshot for `(obs, peerId, floorNum)`
 * into `obs._epistemicBackups` without arbitrary cap truncation, guaranteeing exact rollback
 * across >200 mutations, repeated mutations on the same floor, and peer merges.
 */
function ensureEpistemicBackup(obs: any, peerId: string, floorNum: number) {
  if (!obs || typeof obs !== 'object' || !peerId || UNSAFE_KEYS.has(peerId) || !Number.isFinite(floorNum)) return;
  const f = Math.floor(floorNum);
  if (!Array.isArray(obs._epistemicBackups)) {
    obs._epistemicBackups = [];
  }
  if (obs._epistemicBackups.some((b: any) => b && b.floor === f && b.peerId === peerId)) {
    return;
  }
  const prevInKnownBy = Array.isArray(obs.knownBy) && obs.knownBy.includes(peerId);
  const prevKnowledgeMeta =
    obs.knowledgeMeta && Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, peerId)
      ? deepClone(obs.knowledgeMeta[peerId])
      : null;
  const prevOverride =
    obs.beliefOverrides && Object.prototype.hasOwnProperty.call(obs.beliefOverrides, peerId)
      ? deepClone(obs.beliefOverrides[peerId])
      : null;
  const prevConflictRumors =
    obs.conflictRumors && Object.prototype.hasOwnProperty.call(obs.conflictRumors, peerId)
      ? deepClone(obs.conflictRumors[peerId])
      : null;

  obs._epistemicBackups.push({
    floor: f,
    peerId,
    prevInKnownBy,
    prevKnowledgeMeta,
    prevOverride,
    prevConflictRumors,
  });
}

function peerRetainsSubjectiveBelief(obs: any, peerId: string): boolean {
  const stance = obs?.knowledgeMeta?.[peerId]?.stance;
  return stance === 'rejected' || stance === 'doubted';
}

function applyKnowledgeTransferInternal(ledger: any, entry: any, floorNum: number, deltaPeerIdMap: any = null): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obsId = typeof entry.obsId === 'string' ? entry.obsId.trim() : '';
  if (!obsId) return false;
  const target = (ledger.observations || []).find((o: any) => o && o.id === obsId);
  if (!target || target.userLocked === true || target.frame === 'ooc') return false;

  if (target.frame && target.frame !== 'present') return false;
  const mode = entry.mode;
  if (!['truth', 'distorted', 'deception'].includes(mode)) return false;

  const rawFrom = typeof entry.fromPeerId === 'string' ? entry.fromPeerId.trim() : '';
  const fromPeerId = rawFrom ? resolveBeliefPeerKey(ledger, rawFrom, deltaPeerIdMap) : null;
  if (entry.fromPeerId != null && !fromPeerId) return false;
  const sourceKind = typeof entry.source === 'string' && VALID_KNOWLEDGE_SOURCES.has(entry.source)
    ? entry.source
    : (mode === 'deception' ? 'deceived_by' : (mode === 'distorted' ? 'rumor' : (fromPeerId ? 'told_by' : 'rumor')));

  // Programmatic validation (Revision #6): if a specific peer transfers truth,
  // verify the sender actually possesses the truth in `target.knownBy`.
  if (
    mode === 'truth' &&
    fromPeerId &&
    (!Array.isArray(target.knownBy) || !target.knownBy.includes(fromPeerId))
  ) {
    return false;
  }

  const rawRecipients = Array.isArray(entry.toPeerIds)
    ? entry.toPeerIds
    : (typeof entry.toPeerId === 'string' ? [entry.toPeerId] : []);
  const recipientIds = dedupeStrings(
    rawRecipients.map((pid: any) => resolveBeliefPeerKey(ledger, pid, deltaPeerIdMap)).filter(Boolean),
  ).filter(pid => !UNSAFE_KEYS.has(pid) && pid !== fromPeerId);

  if (recipientIds.length === 0) return false;

  // Accept the legacy single anchor too, without letting either form hide an invalid ID.
  const explicit = entry.evidenceObsIds !== undefined;
  if (explicit && (!Array.isArray(entry.evidenceObsIds) || !entry.evidenceObsIds.length)) return false;
  const rawAnchors = explicit ? [...entry.evidenceObsIds] : [];
  if (entry.basisObsId !== undefined) rawAnchors.push(entry.basisObsId);
  if (rawAnchors.some(id => typeof id !== 'string' || !id.trim())) return false;
  const basisObsIds = dedupeStrings(rawAnchors.map(id => id.trim()));
  if (!fromPeerId && !basisObsIds.length) return false;
  const anchors = basisObsIds.map(id => ledger.observations.find(o => o?.id === id));
  if (anchors.some(o => !o || o.sourceFloor !== floorNum || (o.frame && o.frame !== 'present') ||
      o.visibility === 'inner_only' || o.knowledgeScope === 'inner_only' ||
      !Array.isArray(o.knownBy) || (fromPeerId && !o.knownBy.includes(fromPeerId)))) return false;

  let mutatedAny = false;

  for (const pid of recipientIds) {
    if (anchors.some(o => !o.knownBy.includes(pid))) continue;
    if (mode === 'truth') {
      if (isFieldLocked(target, 'knownBy')) continue;
      const requestedStance =
        typeof entry.stance === 'string' && VALID_KNOWLEDGE_STANCES.has(entry.stance)
          ? entry.stance
          : (entry.accept === false ? 'rejected' : 'accepted');

      const alreadyKnown = Array.isArray(target.knownBy) && target.knownBy.includes(pid);
      const existingMeta = target.knowledgeMeta?.[pid] || null;
      const hasExistingOverride = Boolean(
        target.beliefOverrides && Object.prototype.hasOwnProperty.call(target.beliefOverrides, pid),
      );

      // Idempotency check (E15)
      if (
        alreadyKnown &&
        existingMeta &&
        existingMeta.source === sourceKind &&
        (existingMeta.fromPeerId || null) === (fromPeerId || null) &&
        (existingMeta.stance || 'accepted') === requestedStance &&
        (requestedStance !== 'accepted' || !hasExistingOverride)
      ) {
        continue;
      }

      ensureEpistemicBackup(target, pid, floorNum);

      if (!Array.isArray(target.knownBy)) target.knownBy = [];
      if (!target.knownBy.includes(pid)) target.knownBy.push(pid);

      if (!target.knowledgeMeta || typeof target.knowledgeMeta !== 'object') {
        target.knowledgeMeta = {};
      }
      target.knowledgeMeta[pid] = {
        source: sourceKind,
        fromPeerId: fromPeerId || null,
        acquiredFloor: Number.isFinite(existingMeta?.acquiredFloor) ? existingMeta.acquiredFloor : floorNum,
        updatedFloor: floorNum,
        stance: requestedStance,
        ...(basisObsIds.length > 0
          ? { evidenceObsIds: dedupeStrings([...(existingMeta?.evidenceObsIds || []), ...basisObsIds]) }
          : (existingMeta?.evidenceObsIds ? { evidenceObsIds: [...existingMeta.evidenceObsIds] } : {})),
      };

      // Revision #3: truth transfer clears beliefOverrides ONLY when accepted; rejected/doubted preserves subjective belief!
      if (requestedStance === 'accepted' && !isFieldLocked(target, 'beliefOverrides')) {
        if (target.beliefOverrides && Object.prototype.hasOwnProperty.call(target.beliefOverrides, pid)) {
          delete target.beliefOverrides[pid];
          if (Object.keys(target.beliefOverrides).length === 0) delete target.beliefOverrides;
        }
        if (target.conflictRumors && Object.prototype.hasOwnProperty.call(target.conflictRumors, pid)) {
          delete target.conflictRumors[pid];
          if (Object.keys(target.conflictRumors).length === 0) delete target.conflictRumors;
        }
      }
      mutatedAny = true;
    } else {
      if (isFieldLocked(target, 'beliefOverrides')) continue;
      const distortedContent = typeof entry.distortedContent === 'string' && entry.distortedContent.trim()
        ? entry.distortedContent.trim()
        : (typeof entry.content === 'string' ? entry.content.trim() : '');
      if (!distortedContent) continue;

      const alreadyKnown = Array.isArray(target.knownBy) && target.knownBy.includes(pid);
      const existingOv = target.beliefOverrides?.[pid] || null;
      const existingRumors = Array.isArray(target.conflictRumors?.[pid]) ? target.conflictRumors[pid] : [];

      // Idempotency check (E15)
      if (
        (existingOv && existingOv.content === distortedContent) ||
        existingRumors.some((r: any) => r && r.content === distortedContent)
      ) {
        continue;
      }

      ensureEpistemicBackup(target, pid, floorNum);

      const beliefEntry = {
        content: distortedContent,
        sourceType: sourceKind,
        status: 'believed',
        fromPeerId: fromPeerId || null,
        floor: floorNum,
        updatedFloor: floorNum,
        ...(basisObsIds.length > 0 ? { evidenceObsIds: basisObsIds } : {}),
      };

      if (alreadyKnown || (existingOv && existingOv.content && existingOv.content !== distortedContent)) {
        if (!target.conflictRumors || typeof target.conflictRumors !== 'object') {
          target.conflictRumors = {};
        }
        if (!Array.isArray(target.conflictRumors[pid])) {
          target.conflictRumors[pid] = [];
        }
        target.conflictRumors[pid].push(beliefEntry);
      } else {
        if (!target.beliefOverrides || typeof target.beliefOverrides !== 'object') {
          target.beliefOverrides = {};
        }
        target.beliefOverrides[pid] = beliefEntry;
      }
      mutatedAny = true;
    }
  }

  if (mutatedAny) {
    target.updatedFloor = Math.max(Number.isFinite(target.updatedFloor) ? target.updatedFloor : -1, floorNum);
  }
  return mutatedAny;
}

export function truncateFromFloor(ledger, fromFloor, { mode = 'delete', resetLocked = false }: Record<string, any> = {}) {
  const numericFromFloor = Number(fromFloor);
  if (!Number.isFinite(numericFromFloor) || numericFromFloor < 0) {
    return { removedCount: 0, undoToken: undefined };
  }
  const cutoff = Math.floor(numericFromFloor);
  const isDelete = mode === 'delete';
  const dropLocked = isDelete || Boolean(resetLocked);

  let undoToken;
  if (isDelete) {
    undoToken = generateShortUid('undo');
    const snapshot = cloneLedgerStateForUndo(ledger);
    ledger.undoBuffer = {
      token: undoToken,
      fromFloor: cutoff,
      createdAt: Date.now(),
      snapshot,
    };
  }

  let removedCount = 0;
  const incompleteRollbackPeers: string[] = [];

  // 1. Floor index
  for (const key of Object.keys(ledger.floorIndex || {})) {
    if (Number(key) >= cutoff) {
      delete ledger.floorIndex[key];
    }
  }

  // 2. Observations
  const nextObs = [];
  for (const obs of ledger.observations || []) {
    const sf = obs?.sourceFloor;
    if (sf !== null && sf !== undefined && sf >= cutoff) {
      if (dropLocked || !hasAnyLock(obs)) {
        removedCount++;
        continue;
      }
    }
    if (isDelete) {
      pruneFloorBoundFieldLocks(obs, cutoff);
    } else if (resetLocked && ((obs.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
      obs.lockedFields = [];
      obs.fieldLockFloors = {};
      obs.userLocked = false;
    }
    if (obs.supersededBy && Number.isFinite(obs.supersededFloor) && obs.supersededFloor >= cutoff) {
      obs.supersededBy = null;
      obs.supersededFloor = null;
    }
    if (Array.isArray(obs.recallFloors)) {
      const survivingRecalls = obs.recallFloors.filter(f => Number.isFinite(f) && f < cutoff);
      if (survivingRecalls.length > 0) {
        obs.recallFloors = survivingRecalls;
      } else {
        delete obs.recallFloors;
      }
    }
    const restoredEpistemicPeers = new Map<string, number>();
    if (Array.isArray(obs._epistemicBackups) && obs._epistemicBackups.length > 0) {
      const remainingEp = [];
      const toRestoreEp = [];
      for (const b of obs._epistemicBackups) {
        if (b && Number.isFinite(b.floor) && b.floor >= cutoff) {
          toRestoreEp.push(b);
        } else if (b) {
          remainingEp.push(b);
        }
      }
      if (toRestoreEp.length > 0) {
        toRestoreEp.sort((a, b) => a.floor - b.floor);
        for (const b of toRestoreEp) {
          if (!b.peerId || UNSAFE_KEYS.has(b.peerId) || restoredEpistemicPeers.has(b.peerId)) continue;
          restoredEpistemicPeers.set(b.peerId, b.floor);
          if (b.prevInKnownBy) {
            if (!Array.isArray(obs.knownBy)) obs.knownBy = [];
            if (!obs.knownBy.includes(b.peerId)) obs.knownBy.push(b.peerId);
          } else if (Array.isArray(obs.knownBy)) {
            obs.knownBy = obs.knownBy.filter(id => id !== b.peerId);
          }
          if (b.prevKnowledgeMeta) {
            if (!obs.knowledgeMeta || typeof obs.knowledgeMeta !== 'object') obs.knowledgeMeta = {};
            obs.knowledgeMeta[b.peerId] = deepClone(b.prevKnowledgeMeta);
          } else if (obs.knowledgeMeta && Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, b.peerId)) {
            delete obs.knowledgeMeta[b.peerId];
            if (Object.keys(obs.knowledgeMeta).length === 0) delete obs.knowledgeMeta;
          }
          if (b.prevOverride) {
            if (!obs.beliefOverrides || typeof obs.beliefOverrides !== 'object') obs.beliefOverrides = {};
            obs.beliefOverrides[b.peerId] = deepClone(b.prevOverride);
          } else if (obs.beliefOverrides && Object.prototype.hasOwnProperty.call(obs.beliefOverrides, b.peerId)) {
            delete obs.beliefOverrides[b.peerId];
            if (Object.keys(obs.beliefOverrides).length === 0) delete obs.beliefOverrides;
          }
          if (Array.isArray(b.prevConflictRumors) && b.prevConflictRumors.length > 0) {
            if (!obs.conflictRumors || typeof obs.conflictRumors !== 'object') obs.conflictRumors = {};
            obs.conflictRumors[b.peerId] = deepClone(b.prevConflictRumors);
          } else if (obs.conflictRumors && Object.prototype.hasOwnProperty.call(obs.conflictRumors, b.peerId)) {
            delete obs.conflictRumors[b.peerId];
            if (Object.keys(obs.conflictRumors).length === 0) delete obs.conflictRumors;
          }
        }
        if (remainingEp.length > 0) {
          obs._epistemicBackups = remainingEp;
        } else {
          delete obs._epistemicBackups;
        }
      }
    }
    if (Array.isArray(obs._resolvedBeliefBackups) && obs._resolvedBeliefBackups.length > 0) {
      const remainingBackups = [];
      const toRestore = [];
      for (const b of obs._resolvedBeliefBackups) {
        if (b && Number.isFinite(b.floor) && b.floor >= cutoff) {
          toRestore.push(b);
        } else if (b) {
          remainingBackups.push(b);
        }
      }
      if (toRestore.length > 0) {
        // Older legacy snapshots still precede the earliest restored full snapshot.
        toRestore.sort((a, b) => a.floor - b.floor);
        for (let i = toRestore.length - 1; i >= 0; i--) {
          const b = toRestore[i];
          if (!b.peerId || UNSAFE_KEYS.has(b.peerId) || b.floor >= (restoredEpistemicPeers.get(b.peerId) ?? Infinity)) continue;
          if (!obs.beliefOverrides || typeof obs.beliefOverrides !== 'object') {
            obs.beliefOverrides = {};
          }
          obs.beliefOverrides[b.peerId] = deepClone(b.prevOverride);
          if (!b.hadInKnownBy && Array.isArray(obs.knownBy)) {
            obs.knownBy = obs.knownBy.filter(id => id !== b.peerId);
          }
        }
        if (remainingBackups.length > 0) {
          obs._resolvedBeliefBackups = remainingBackups;
        } else {
          delete obs._resolvedBeliefBackups;
        }
      }
    }
    if (obs.updatedFloor != null && obs.updatedFloor >= cutoff) {
      obs.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
    }
    nextObs.push(obs);
  }
  ledger.observations = nextObs;

  // Prune dangling causal / consolidation references pointing to removed observations
  const survivingObsIds = new Set(nextObs.map(o => o?.id).filter(Boolean));
  for (const obs of ledger.observations) {
    if (Array.isArray(obs.causedBy)) {
      const kept = obs.causedBy.filter(refId => survivingObsIds.has(refId) && refId !== obs.id);
      if (kept.length > 0) obs.causedBy = kept;
      else delete obs.causedBy;
    }
    if (Array.isArray(obs.leadsTo)) {
      const kept = obs.leadsTo.filter(refId => survivingObsIds.has(refId) && refId !== obs.id);
      if (kept.length > 0) obs.leadsTo = kept;
      else delete obs.leadsTo;
    }
    if (Array.isArray(obs.mergedFrom)) {
      const kept = obs.mergedFrom.filter(refId => survivingObsIds.has(refId) && refId !== obs.id);
      if (kept.length > 0) obs.mergedFrom = kept;
      else delete obs.mergedFrom;
    }
  }

  // 3. Epochs (unarchive surviving observations belonging to removed epochs)
  const removedEpochIds = new Set<any>();
  const nextEpochs = [];
  for (const ep of ledger.epochs || []) {
    const epFloor = ep.endFloor !== undefined ? ep.endFloor : ep.sourceFloor;
    if (epFloor !== null && epFloor !== undefined && epFloor >= cutoff) {
      if (dropLocked || !ep.userLocked) {
        removedEpochIds.add(ep.id);
        removedCount++;
        continue;
      }
    }
    nextEpochs.push(ep);
  }
  ledger.epochs = nextEpochs;
  if (removedEpochIds.size > 0) {
    for (const obs of ledger.observations) {
      if (obs.epochId && removedEpochIds.has(obs.epochId)) {
        obs.archived = false;
        obs.epochId = null;
      }
    }
  }

  // 3b. Sagas (roll back sagas whose endFloor >= cutoff and unarchive folded epochs)
  if (Array.isArray(ledger.sagas) && ledger.sagas.length > 0) {
    const removedSagaIds = new Set<any>();
    const nextSagas = [];
    for (const sg of ledger.sagas) {
      const sgFloor = sg?.endFloor !== undefined ? sg.endFloor : sg?.sourceFloor;
      if (sgFloor !== null && sgFloor !== undefined && sgFloor >= cutoff) {
        if (dropLocked || !sg.userLocked) {
          removedSagaIds.add(sg.id);
          removedCount++;
          continue;
        }
      }
      nextSagas.push(sg);
    }
    ledger.sagas = nextSagas;
    if (removedSagaIds.size > 0) {
      for (const ep of ledger.epochs || []) {
        const refSagaId = ep?.foldedIntoSagaId || ep?.sagaId;
        if (ep && refSagaId && removedSagaIds.has(refSagaId)) {
          ep.archived = false;
          delete ep.foldedIntoSagaId;
          delete ep.sagaId;
        }
      }
    }
  }

  // 3c. Voice Corpus & Pending Voice Quotes
  if (Array.isArray(ledger.voiceCorpus)) {
    const beforeVc = ledger.voiceCorpus.length;
    ledger.voiceCorpus = ledger.voiceCorpus.filter(vc => {
      if (!vc || typeof vc !== 'object') return false;
      if (vc.floor !== null && vc.floor !== undefined && vc.floor >= cutoff) {
        return !dropLocked && vc.userLocked === true;
      }
      return true;
    });
    removedCount += Math.max(0, beforeVc - ledger.voiceCorpus.length);
  }
  if (Array.isArray(ledger.pendingVoiceQuotes)) {
    ledger.pendingVoiceQuotes = ledger.pendingVoiceQuotes.filter(vq => {
      if (!vq || typeof vq !== 'object') return false;
      return vq.floor === null || vq.floor === undefined || vq.floor < cutoff;
    });
  }

  // 4. Threads
  const nextThreads = [];
  for (const thread of ledger.threads || []) {
    const origin = thread.sourceFloor !== undefined ? thread.sourceFloor : thread.createdFloor;
    if (origin !== null && origin !== undefined && origin >= cutoff) {
      if (dropLocked || !hasAnyLock(thread)) {
        removedCount++;
        continue;
      }
    }
    if (isDelete) {
      pruneFloorBoundFieldLocks(thread, cutoff);
    }
    if (thread.resolvedFloor !== null && thread.resolvedFloor !== undefined && thread.resolvedFloor >= cutoff) {
      if (dropLocked || !isFieldLocked(thread, 'status')) {
        thread.status = 'open';
        delete thread.resolvedFloor;
      }
    }
    if (!isDelete && resetLocked && ((thread.updatedFloor ?? -1) >= cutoff || (origin ?? -1) >= cutoff)) {
      thread.lockedFields = [];
      thread.fieldLockFloors = {};
      thread.userLocked = false;
    }
    if (thread.updatedFloor != null && thread.updatedFloor >= cutoff) {
      thread.updatedFloor = Math.max(origin ?? -1, cutoff - 1);
    }
    nextThreads.push(thread);
  }
  ledger.threads = nextThreads;

  // 5. Peers
  for (const [peerId, peer] of (Object.entries(ledger.peers || {}) as [string, any][])) {
    const sf = peer?.sourceFloor;
    if (sf !== null && sf !== undefined && sf >= cutoff) {
      if (dropLocked || !hasAnyLock(peer)) {
        delete ledger.peers[peerId];
        removedCount++;
        continue;
      }
    }
    // Prune floor-bound field locks on delete; clear locks on touched peers when refill + resetLocked
    if (isDelete) {
      pruneFloorBoundFieldLocks(peer, cutoff);
    } else if (resetLocked && ((peer.lastSeenFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
      peer.lockedFields = [];
      peer.fieldLockFloors = {};
      peer.userLocked = false;
    }

    if (Array.isArray(peer.epistemicNotes)) {
      const prevLen = peer.epistemicNotes.length;
      peer.epistemicNotes = peer.epistemicNotes.filter(note => {
        if (note?.sourceFloor !== null && note?.sourceFloor !== undefined && note.sourceFloor >= cutoff) {
          return !dropLocked && Boolean(note.userLocked);
        }
        return true;
      });
      removedCount += prevLen - peer.epistemicNotes.length;
    }
    if (Array.isArray(peer.appearanceHistory) && peer.appearanceHistory.length > 0) {
      const rolledBack = peer.appearanceHistory
        .filter(h => h && Number.isFinite(h.floor) && h.floor >= cutoff)
        .sort((a, b) => a.floor - b.floor);
      if (rolledBack.length > 0) {
        if (dropLocked || !isFieldLocked(peer, 'appearance')) {
          peer.appearance = String(rolledBack[0].prevValue ?? '');
        }
        peer.appearanceHistory = peer.appearanceHistory.filter(
          h => !(h && Number.isFinite(h.floor) && h.floor >= cutoff),
        );
      }
    }
    let restoredFromStateHistory = false;
    if (Array.isArray(peer.stateHistory) && peer.stateHistory.length > 0) {
      const rolledBackStates = peer.stateHistory
        .filter(h => h && Number.isFinite(h.floor) && h.floor >= cutoff)
        .sort((a, b) => a.floor - b.floor);
      if (rolledBackStates.length > 0) {
        restoredFromStateHistory = true;
        const prevSnap = rolledBackStates[0].prev || {};
        for (const field of ['currentMindset', 'summary', 'role', 'tier', 'status', 'currentLocationId']) {
          if (Object.prototype.hasOwnProperty.call(prevSnap, field) && (dropLocked || !isFieldLocked(peer, field))) {
            peer[field] = prevSnap[field];
          }
        }
        if (Object.prototype.hasOwnProperty.call(prevSnap, 'mindsetFloor') && (dropLocked || !isFieldLocked(peer, 'currentMindset'))) {
          peer.mindsetFloor = prevSnap.mindsetFloor;
        }
        if (Object.prototype.hasOwnProperty.call(prevSnap, 'goals') && (dropLocked || !isFieldLocked(peer, 'goals'))) {
          peer.goals = Array.isArray(prevSnap.goals) ? [...prevSnap.goals] : [];
        }
        if (Object.prototype.hasOwnProperty.call(prevSnap, 'redLines') && (dropLocked || !isFieldLocked(peer, 'redLines'))) {
          peer.redLines = Array.isArray(prevSnap.redLines) ? [...prevSnap.redLines] : [];
        }
        peer.stateHistory = peer.stateHistory.filter(
          h => !(h && Number.isFinite(h.floor) && h.floor >= cutoff),
        );
        delete peer.rollbackIncompleteFromFloor;
      }
    }
    const hadPostCutoffPeerState =
      (peer.mindsetFloor != null && peer.mindsetFloor >= cutoff) ||
      (peer.lastReflectedFloor != null && peer.lastReflectedFloor >= cutoff);
    if (!restoredFromStateHistory && hadPostCutoffPeerState) {
      incompleteRollbackPeers.push(peerId);
      peer.rollbackIncompleteFromFloor = cutoff;
    }
    if (peer.mindsetFloor != null && peer.mindsetFloor >= cutoff && (dropLocked || !isFieldLocked(peer, 'currentMindset'))) {
      peer.mindsetFloor = Math.max(-1, cutoff - 1);
    }
    if (peer.lastSeenFloor != null && peer.lastSeenFloor >= cutoff) {
      peer.lastSeenFloor = Math.max(-1, cutoff - 1);
    }
    if (peer.lastReflectedFloor != null && peer.lastReflectedFloor >= cutoff) {
      peer.lastReflectedFloor = Math.max(-1, cutoff - 1);
    }
  }

  // 6. Relations
  const nextRelations = [];
  for (const rel of ledger.relations || []) {
    const sf = rel?.sourceFloor;
    if (sf !== null && sf !== undefined && sf >= cutoff) {
      if (dropLocked || !hasAnyLock(rel)) {
        removedCount++;
        continue;
      }
    }
    if (isDelete) {
      pruneFloorBoundFieldLocks(rel, cutoff);
    }
    if (Array.isArray(rel.attitudeHistory)) {
      const rolledBack = rel.attitudeHistory
        .filter(h => {
          if (!h) return false;
          const effFloor = Number.isFinite(h.changedFloor) ? h.changedFloor : h.floor;
          return Number.isFinite(effFloor) && effFloor >= cutoff;
        })
        .sort((a, b) => (a.changedFloor ?? a.floor) - (b.changedFloor ?? b.floor));
      if (rolledBack.length > 0) {
        if (dropLocked || !isFieldLocked(rel, 'surfaceAttitude')) {
          rel.surfaceAttitude = String(rolledBack[0].surfaceAttitude ?? '');
        }
        if (dropLocked || !isFieldLocked(rel, 'innerAttitude')) {
          rel.innerAttitude = String(rolledBack[0].innerAttitude ?? '');
        }
      }
      rel.attitudeHistory = rel.attitudeHistory.filter(h => {
        if (!h) return false;
        const effFloor = Number.isFinite(h.changedFloor) ? h.changedFloor : h.floor;
        return effFloor == null || effFloor < cutoff;
      });
    }
    if (Array.isArray(rel.openKnots)) {
      const prevLen = rel.openKnots.length;
      rel.openKnots = rel.openKnots.filter(k => {
        if (k?.sinceFloor !== null && k?.sinceFloor !== undefined && k.sinceFloor >= cutoff) {
          return !dropLocked && Boolean(k.userLocked);
        }
        return true;
      });
      removedCount += prevLen - rel.openKnots.length;
      for (const k of rel.openKnots) {
        if (k && k.resolvedFloor !== null && k.resolvedFloor !== undefined && k.resolvedFloor >= cutoff) {
          if (dropLocked || !k.userLocked) {
            k.status = 'open';
            delete k.resolvedFloor;
          }
        }
      }
    }
    if (Array.isArray(rel.sharedHabits)) {
      const prevLen = rel.sharedHabits.length;
      rel.sharedHabits = rel.sharedHabits.filter(h => {
        if (!Array.isArray(h?.evidenceFloors) || h.evidenceFloors.length === 0) return true;
        const surviving = h.evidenceFloors.filter(f => f < cutoff);
        if (surviving.length === 0) {
          return !dropLocked && Boolean(h.userLocked);
        }
        h.evidenceFloors = surviving;
        return true;
      });
      removedCount += prevLen - rel.sharedHabits.length;
    }
    if (!isDelete && resetLocked && ((rel.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
      rel.lockedFields = [];
      rel.fieldLockFloors = {};
      rel.userLocked = false;
    }
    if (rel.updatedFloor != null && rel.updatedFloor >= cutoff) {
      rel.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
    }
    nextRelations.push(rel);
  }
  ledger.relations = nextRelations;

  // 7. World State
  if (ledger.worldState) {
    for (const key of ['locations', 'factions', 'items']) {
      const list = ledger.worldState[key] || [];
      const kept = [];
      for (const item of list) {
        const sf = item?.sourceFloor;
        if (sf !== null && sf !== undefined && sf >= cutoff) {
          if (dropLocked || !hasAnyLock(item)) {
            removedCount++;
            continue;
          }
        }
        if (isDelete) {
          pruneFloorBoundFieldLocks(item, cutoff);
        } else if (resetLocked && ((item.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
          item.lockedFields = [];
          item.fieldLockFloors = {};
          item.userLocked = false;
        }
        if (item.updatedFloor != null && item.updatedFloor >= cutoff) {
          item.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
        }
        if (Array.isArray(item.history) && item.history.length > 0) {
          const toRevert = item.history.filter(h => h && h.floor >= cutoff).reverse();
          for (const h of toRevert) {
            if (h.changes && typeof h.changes === 'object') {
              for (const [field, diff] of (Object.entries(h.changes) as [string, any][])) {
                if (dropLocked || !hasGlobalFieldLock(item, field)) {
                  if (diff.from === null || diff.from === undefined) {
                    delete item[field];
                  } else {
                    item[field] = deepClone(diff.from);
                  }
                }
              }
            }
          }
          item.history = item.history.filter(h => !h || h.floor < cutoff);
        }
        kept.push(item);
      }
      ledger.worldState[key] = kept;
    }

    if (Array.isArray(ledger.worldState.canonicalOverrides)) {
      const keptOvr = [];
      for (const ovr of ledger.worldState.canonicalOverrides) {
        const sf = ovr?.sourceFloor;
        if (sf !== null && sf !== undefined && sf >= cutoff) {
          if (dropLocked || !hasAnyLock(ovr)) {
            removedCount++;
            continue;
          }
        }
        if (ovr.updatedFloor != null && ovr.updatedFloor >= cutoff) {
          ovr.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
        }
        keptOvr.push(ovr);
      }
      ledger.worldState.canonicalOverrides = keptOvr;
    }

    if (Array.isArray(ledger.worldState.clocks)) {
      const keptClocks = [];
      for (const clk of ledger.worldState.clocks) {
        const sf = clk?.sourceFloor;
        if (sf !== null && sf !== undefined && sf >= cutoff) {
          if (dropLocked || !hasAnyLock(clk)) {
            removedCount++;
            continue;
          }
        }
        if (Array.isArray(clk.history) && clk.history.length > 0) {
          const toRevert = clk.history.filter(h => h && h.floor >= cutoff).reverse();
          for (const h of toRevert) {
            for (const field of ['owner', 'max', 'triggerEffect', 'triggeredFloor']) {
              if (Object.prototype.hasOwnProperty.call(h.previousFields ?? {}, field) &&
                  (dropLocked || !isFieldLocked(clk, field === 'triggeredFloor' ? 'status' : field))) {
                clk[field] = h.previousFields[field];
              }
            }
            if (dropLocked || !isFieldLocked(clk, 'current')) {
              clk.current = h.from;
            }
            if (dropLocked || !isFieldLocked(clk, 'status')) {
              clk.status = h.prevStatus || 'active';
            }
          }
          clk.history = clk.history.filter(h => !h || h.floor < cutoff);
        }
        if (clk.triggeredFloor != null && clk.triggeredFloor >= cutoff &&
            (dropLocked || !isFieldLocked(clk, 'status'))) {
          clk.triggeredFloor = null;
        }
        if (clk.updatedFloor != null && clk.updatedFloor >= cutoff) {
          clk.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
        }
        keptClocks.push(clk);
      }
      ledger.worldState.clocks = keptClocks;
    }

    const ss = ledger.worldState.sceneState;
    if (ss) {
      if (isDelete) {
        pruneFloorBoundFieldLocks(ss, cutoff);
      }
      if (ss.sourceFloor !== null && ss.sourceFloor !== undefined && ss.sourceFloor >= cutoff) {
        const defaults = { storyTime: '', location: '', presentPeers: [], atmosphere: '', ongoingActivity: '' };
        if (isDelete) {
          for (const [k, defVal] of (Object.entries(defaults) as [string, any][])) {
            if (!hasGlobalFieldLock(ss, k)) {
              ss[k] = defVal;
            }
          }
          ss.sourceFloor = null;
        } else if (resetLocked) {
          for (const [k, defVal] of (Object.entries(defaults) as [string, any][])) {
            ss[k] = defVal;
          }
          ss.lockedFields = [];
          ss.fieldLockFloors = {};
          ss.userLocked = false;
          ss.sourceFloor = null;
        } else if (!ss.userLocked) {
          for (const [k, defVal] of (Object.entries(defaults) as [string, any][])) {
            if (!isFieldLocked(ss, k)) {
              ss[k] = defVal;
            }
          }
          ss.sourceFloor = null;
        }
      }
    }
  }

  // 8. Custom Tables (schemas are ALWAYS preserved; global sourceFloor:null rows preserved)
  for (const table of (Object.values(ledger.customTables || {}) as any[])) {
    if (!table || !Array.isArray(table.rows)) continue;
    const keptRows = [];
    for (const row of table.rows) {
      const sf = row?.sourceFloor;
      if (sf !== null && sf !== undefined && sf >= cutoff) {
        if (dropLocked || !hasAnyLock(row)) {
          removedCount++;
          continue;
        }
      }
      if (isDelete) {
        pruneFloorBoundFieldLocks(row, cutoff);
      } else if (resetLocked && ((row.updatedFloor ?? -1) >= cutoff || (sf ?? -1) >= cutoff)) {
        row.lockedFields = [];
        row.fieldLockFloors = {};
        row.userLocked = false;
      }
      // Roll back floor-bound field mutations on surviving rows (including global sourceFloor:null rows)
      if (Array.isArray(row._fieldBackups) && row._fieldBackups.length > 0) {
        const toRollback = row._fieldBackups
          .filter(b => b && Number.isFinite(b.floor) && b.floor >= cutoff)
          .sort((a, b) => b.floor - a.floor);
        for (const b of toRollback) {
          if (!dropLocked && !resetLocked && isFieldLocked(row, b.field)) continue;
          if (b.hadPrev) {
            row[b.field] = deepClone(b.prevValue);
          } else {
            delete row[b.field];
          }
          removedCount++;
        }
        row._fieldBackups = row._fieldBackups.filter(b => b && Number.isFinite(b.floor) && b.floor < cutoff);
      }
      if (row.updatedFloor != null && row.updatedFloor >= cutoff) {
        row.updatedFloor = Math.max(sf ?? -1, cutoff - 1);
      }
      keptRows.push(row);
    }
    table.rows = keptRows;
  }

  recomputeLastArchivedFloor(ledger, cutoff - 1);
  if (Number.isFinite(ledger.lastReflectorFloor) && ledger.lastReflectorFloor >= cutoff) {
    ledger.lastReflectorFloor = Math.max(-1, cutoff - 1);
  }
  if (ledger.embeddingIndex && typeof ledger.embeddingIndex === 'object' && !Array.isArray(ledger.embeddingIndex)) {
    const survivingIds = new Set<any>();
    for (const o of ledger.observations || []) if (o?.id) survivingIds.add(o.id);
    for (const e of ledger.epochs || []) if (e?.id) survivingIds.add(e.id);
    for (const t of ledger.threads || []) if (t?.id) survivingIds.add(t.id);
    for (const k of Object.keys(ledger.embeddingIndex)) {
      if (k !== '_meta' && !survivingIds.has(k)) {
        delete ledger.embeddingIndex[k];
      }
    }
  }
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();

  return {
    removedCount,
    ...(undoToken ? { undoToken } : {}),
    ...(incompleteRollbackPeers.length > 0 ? { incompleteRollbackPeers } : {}),
  };
}

export function restoreLastDeleteUndo(ledger) {
  if (!ledger?.undoBuffer?.snapshot) return false;
  const restored = deepClone(ledger.undoBuffer.snapshot);
  const preservedEmbeddingIndex = ledger.embeddingIndex && typeof ledger.embeddingIndex === 'object' ? ledger.embeddingIndex : {};
  for (const key of Object.keys(ledger)) {
    if (key === 'undoBuffer' || key === 'embeddingIndex') continue;
    if (!(key in restored)) delete ledger[key];
  }
  for (const [key, val] of (Object.entries(restored) as [string, any][])) {
    ledger[key] = val;
  }
  if (!ledger.embeddingIndex || typeof ledger.embeddingIndex !== 'object') {
    ledger.embeddingIndex = preservedEmbeddingIndex;
  }
  ledger.undoBuffer = null;
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return true;
}

export function syncWaterlineWithChat(ledger, cleanedChatRows: any[] = [], { skipLatestFloor = true, chatLength: explicitChatLength = null }: Record<string, any> = {}) {
  const rows = Array.isArray(cleanedChatRows) ? cleanedChatRows : [];
  const validFloors = rows
    .map(r => Math.floor(Number(r?.floor)))
    .filter(f => Number.isFinite(f) && f >= 0);
  const maxRowFloor = validFloors.length > 0 ? Math.max(...validFloors) : -1;
  const inferredLength = validFloors.length === 0 ? 0 : Math.max(validFloors.length, maxRowFloor + 1);
  const chatLength =
    explicitChatLength !== null &&
    explicitChatLength !== undefined &&
    Number.isFinite(Number(explicitChatLength)) &&
    Number(explicitChatLength) >= 0
      ? Math.floor(Number(explicitChatLength))
      : inferredLength;
  const eligibleFloor = getEligibleArchiveFloor(chatLength, { skipLatestFloor });

  const indexedFloors = Object.keys(ledger.floorIndex || {}).map(Number).filter(Number.isFinite);
  const maxIndexedFloor = indexedFloors.length > 0 ? Math.max(...indexedFloors) : -1;
  const highestTracked = Math.max(ledger.lastArchivedFloor ?? -1, maxIndexedFloor);

  let truncated = false;
  let truncatedFrom;
  if (highestTracked > eligibleFloor) {
    truncatedFrom = eligibleFloor + 1;
    truncateFromFloor(ledger, truncatedFrom, { mode: 'delete' });
    truncated = true;
  }

  const dirtySet = new Set<any>();
  const pendingSet = new Set<any>();

  for (const row of rows) {
    const f = Math.floor(Number(row.floor));
    if (!Number.isFinite(f) || f < 0 || f > eligibleFloor) continue;
    const text = row.text !== undefined ? row.text : (row.cleanText ?? row.mes ?? '');
    const entry = ledger.floorIndex?.[f];
    if (entry && (entry.status === 'archived' || entry.status === 'skipped_by_safety')) {
      if (entry.status === 'archived' && entry.fingerprint && isFingerprintChanged(entry.fingerprint, text)) {
        dirtySet.add(f);
      }
    } else {
      pendingSet.add(f);
    }
  }

  const dirtyFloors = [...dirtySet].sort((a, b) => a - b);
  const pendingFloors = [...pendingSet].sort((a, b) => a - b);

  return {
    truncated,
    ...(truncated ? { truncatedFrom } : {}),
    dirtyFloors,
    pendingFloors,
  };
}

function extractObservationEntityIds(ledger, raw, deltaPeerIdMap = null) {
  const ids = new Set<any>();
  if (Array.isArray(raw?.entityIds)) {
    for (const eid of raw.entityIds) {
      if (typeof eid !== 'string' || !eid.trim()) continue;
      const trimmed = eid.trim();
      if (trimmed.startsWith('peer:')) {
        const mapped = resolveCanonicalPeerId(ledger, trimmed.slice(5), deltaPeerIdMap);
        if (mapped) ids.add(`peer:${mapped}`);
      } else {
        ids.add(trimmed);
      }
    }
  }
  const textParts = [String(raw?.fact || '')];
  if (Array.isArray(raw?.verifiedQuotes)) {
    for (const q of raw.verifiedQuotes) {
      if (q?.text) textParts.push(String(q.text));
    }
  }
  const haystack = textParts.join('\n').toLowerCase();
  if (!haystack.trim()) return Array.from(ids);

  const checkWorldList = (list, prefix) => {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry || typeof entry !== 'object') continue;
      const eid = String(entry.id || '').trim();
      const name = String(entry.name || '').trim();
      if (!eid || name.length < 2) continue;
      if (haystack.includes(name.toLowerCase())) {
        ids.add(`${prefix}:${eid}`);
      }
    }
  };
  checkWorldList(ledger?.worldState?.locations, 'loc');
  checkWorldList(ledger?.worldState?.factions, 'fac');
  checkWorldList(ledger?.worldState?.items, 'itm');

  for (const p of (Object.values(ledger?.peers || {}) as any[])) {
    if (!p || p.status === 'merged' || !p.id) continue;
    const terms = [p.name, ...(Array.isArray(p.aliases) ? p.aliases.slice(0, 6) : [])]
      .map(t => String(t || '').trim())
      .filter(t => t.length >= 2);
    if (terms.some(t => haystack.includes(t.toLowerCase()))) {
      ids.add(`peer:${resolveCanonicalPeerId(ledger, p.id)}`);
    }
  }
  return Array.from(ids);
}

export function applyObserverDelta(ledger, floor, delta: Record<string, any> = {}, options: Record<string, any> = {}) {
  const { floorFingerprint, swipeId = 0, expectedSessionToken, status } = options || {};
  if (expectedSessionToken && ledger.sessionToken && expectedSessionToken !== ledger.sessionToken) {
    return { applied: false, reason: 'stale_session_token' };
  }

  const floorNum = Math.floor(Number(floor));
  if (!Number.isFinite(floorNum) || floorNum < 0) {
    return { applied: false, reason: 'invalid_floor' };
  }

  const normalizedFp = normalizeFingerprintInput(floorFingerprint);
  const safeDelta = delta && typeof delta === 'object' ? delta : {};

  // Handle safety-skipped floor without mutating domain state
  if (status === 'skipped_by_safety' || safeDelta.status === 'skipped_by_safety' || safeDelta.skippedBySafety === true) {
    ledger.floorIndex[floorNum] = {
      floor: floorNum,
      fingerprint: normalizedFp ?? ledger.floorIndex?.[floorNum]?.fingerprint ?? null,
      swipeId,
      status: 'skipped_by_safety',
      updatedAt: Date.now(),
    };
    ledger.lastArchivedFloor = Math.max(ledger.lastArchivedFloor ?? -1, floorNum);
    ledger.updatedAt = Date.now();
    return { applied: true };
  }

  // Strict frame === 'present' guard for worldState & customTables
  const rawObs = Array.isArray(safeDelta.observations)
    ? safeDelta.observations
    : (Array.isArray(safeDelta.observations_add) ? safeDelta.observations_add : []);

  const deltaFrameNonPresent = Boolean(safeDelta.frame && NON_PRESENT_FRAMES.has(safeDelta.frame));
  const allObsNonPresent =
    rawObs.length > 0 && rawObs.every(o => o && typeof o.frame === 'string' && NON_PRESENT_FRAMES.has(o.frame));
  const allowWorldAndTables = !deltaFrameNonPresent && !allObsNonPresent;

  // 1. Peer signals (with delta-scoped phantom ID -> canonical ID map)
  const deltaPeerIdMap = new Map<any, any>();
  const rawPeerSignals = Array.isArray(safeDelta.peerSignals)
    ? safeDelta.peerSignals
    : (Array.isArray(safeDelta.peer_signals) ? safeDelta.peer_signals : []);

  for (const sig of allowWorldAndTables ? rawPeerSignals : []) {
    if (!sig || typeof sig !== 'object') continue;
    const explicitId = String(sig.id || sig.peerId || sig.peer_id || '').trim();
    const cleanName = String(sig.name || '').trim();
    if (!explicitId && !cleanName) continue; // Never invent nameless phantom peer_xxx entries
    if (explicitId && UNSAFE_KEYS.has(explicitId)) continue;

    let rawId = explicitId;
    if (rawId !== 'user' && cleanName) {
      const candidateCanonical = rawId ? resolveCanonicalPeerId(ledger, rawId, deltaPeerIdMap) : '';
      if (!candidateCanonical || !Object.prototype.hasOwnProperty.call(ledger.peers || {}, candidateCanonical)) {
        const matched = (Object.values(ledger.peers || {}) as any[]).find(
          p => p && p.id !== 'user' && p.status !== 'merged' && (p.name === cleanName || (Array.isArray(p.aliases) && p.aliases.includes(cleanName))),
        );
        if (matched) {
          rawId = matched.id;
        } else if (!rawId) {
          rawId = generateShortUid('peer');
        }
      }
    }
    const peerId = rawId === 'user' ? 'user' : resolveCanonicalPeerId(ledger, rawId, deltaPeerIdMap);
    if (!peerId || UNSAFE_KEYS.has(peerId)) continue;
    if (explicitId && explicitId !== peerId) {
      deltaPeerIdMap.set(explicitId, peerId);
    }
    const existing = Object.prototype.hasOwnProperty.call(ledger.peers, peerId) ? ledger.peers[peerId] : null;
    const isUserPeer = peerId === 'user';

    if (!existing) {
      if (!isUserPeer && !cleanName && /^peer_[a-z0-9]+_[a-z0-9]+$/i.test(peerId)) continue;
      ledger.peers[peerId] = {
        id: peerId,
        ...(isUserPeer ? { isUser: true } : {}),
        name: cleanName || (isUserPeer ? '主角' : peerId),
        aliases: dedupeStrings(sig.aliases),
        tier: isUserPeer ? 'core' : (sig.tier || 'transient'),
        status: isUserPeer ? 'active' : (VALID_PEER_STATUSES.has(sig.status) ? sig.status : 'active'),
        mergedInto: null,
        ...(typeof sig.role === 'string' && sig.role.trim() ? { role: sig.role.trim() } : (isUserPeer ? { role: '主角' } : {})),
        factionIds: dedupeStrings(sig.factionIds),
        currentLocationId: sig.currentLocationId ?? null,
        sourceFloor: floorNum,
        lastSeenFloor: floorNum,
        mentionCount: 1,
        interactionCount: 1,
        summary: sig.summary || '',
        currentMindset: sig.currentMindset || '',
        mindsetFloor: sig.currentMindset ? floorNum : null,
        goals: dedupeStrings(Array.isArray(sig.goals) ? sig.goals : (typeof sig.goals === 'string' && sig.goals.trim() ? [sig.goals] : [])).slice(0, 2),
        redLines: dedupeStrings(Array.isArray(sig.redLines) ? sig.redLines : (typeof sig.redLines === 'string' && sig.redLines.trim() ? [sig.redLines] : [])).slice(0, 2),
        appearance: typeof sig.appearance === 'string' ? sig.appearance.trim() : '',
        appearanceHistory: [],
        epistemicNotes: normalizeEpistemicNotes(sig.epistemicNotes, floorNum),
        lockedFields: [],
        fieldLockFloors: {},
        userLocked: false,
      };
      continue;
    }

    if (existing.userLocked === true) continue;

    existing.mentionCount = (existing.mentionCount || 0) + 1;
    if (existing.lastSeenFloor !== floorNum) {
      existing.interactionCount = (existing.interactionCount || 0) + 1;
    }
    existing.lastSeenFloor = Math.max(existing.lastSeenFloor ?? -1, floorNum);

    if (existing.status === 'dormant' && !isFieldLocked(existing, 'status')) {
      existing.status = 'active';
    }

    const patch = { ...sig };
    if (typeof patch.role === 'string') {
      patch.role = patch.role.trim();
      if (!patch.role) delete patch.role;
    }
    if (patch.status && !VALID_PEER_STATUSES.has(patch.status)) delete patch.status;
    if (patch.tier !== undefined) {
      const nextRank = TIER_RANK[patch.tier];
      const currRank = TIER_RANK[existing.tier] ?? 0;
      if (nextRank === undefined || nextRank <= currRank) {
        delete patch.tier;
      }
    }
    if (typeof patch.name === 'string') {
      patch.name = patch.name.trim();
      if (!patch.name) delete patch.name;
    }
    const prevName = typeof existing.name === 'string' ? existing.name.trim() : '';
    const prevMindset = existing.currentMindset;
    const prevPeerSnapshot = {
      currentMindset: existing.currentMindset ?? '',
      mindsetFloor: existing.mindsetFloor ?? null,
      goals: Array.isArray(existing.goals) ? [...existing.goals] : [],
      redLines: Array.isArray(existing.redLines) ? [...existing.redLines] : [],
      summary: existing.summary ?? '',
      role: existing.role ?? '',
      tier: existing.tier ?? 'transient',
      status: existing.status ?? 'active',
      currentLocationId: existing.currentLocationId ?? null,
    };
    applyUnlockedFields(existing, patch, ['name', 'role', 'tier', 'status', 'currentLocationId', 'summary', 'currentMindset']);
    if (!isFieldLocked(existing, 'goals') && Array.isArray(sig.goals)) {
      const nextGoals = dedupeStrings(sig.goals).slice(0, 2);
      if (nextGoals.length > 0) existing.goals = nextGoals;
    }
    if (!isFieldLocked(existing, 'redLines') && Array.isArray(sig.redLines)) {
      const nextRed = dedupeStrings(sig.redLines).slice(0, 2);
      if (nextRed.length > 0) existing.redLines = nextRed;
    }
    if (typeof patch.currentMindset === 'string' && patch.currentMindset.trim() && existing.currentMindset !== prevMindset) {
      existing.mindsetFloor = floorNum;
    } else if (typeof patch.currentMindset === 'string' && patch.currentMindset.trim() && existing.currentMindset === patch.currentMindset) {
      existing.mindsetFloor = floorNum;
    }
    const peerMutated =
      (existing.currentMindset ?? '') !== prevPeerSnapshot.currentMindset ||
      (existing.mindsetFloor ?? null) !== prevPeerSnapshot.mindsetFloor ||
      (existing.summary ?? '') !== prevPeerSnapshot.summary ||
      (existing.role ?? '') !== prevPeerSnapshot.role ||
      (existing.tier ?? 'transient') !== prevPeerSnapshot.tier ||
      (existing.status ?? 'active') !== prevPeerSnapshot.status ||
      (existing.currentLocationId ?? null) !== prevPeerSnapshot.currentLocationId ||
      JSON.stringify(existing.goals || []) !== JSON.stringify(prevPeerSnapshot.goals) ||
      JSON.stringify(existing.redLines || []) !== JSON.stringify(prevPeerSnapshot.redLines);
    if (peerMutated && Number.isFinite(floorNum)) {
      if (!Array.isArray(existing.stateHistory)) existing.stateHistory = [];
      if (!existing.stateHistory.some(h => h && h.floor === floorNum)) {
        existing.stateHistory.push({ floor: floorNum, prev: prevPeerSnapshot });
      }
    }
    if (prevName && prevName !== peerId && existing.name && existing.name !== prevName && !isFieldLocked(existing, 'aliases')) {
      existing.aliases = dedupeStrings([...(existing.aliases || []), prevName]).filter(a => a !== existing.name);
    }

    if (
      allowWorldAndTables &&
      !isFieldLocked(existing, 'appearance') &&
      typeof sig.appearance === 'string' &&
      sig.appearance.trim()
    ) {
      const nextAppearance = sig.appearance.trim();
      const prevAppearance = String(existing.appearance || '').trim();
      if (prevAppearance && prevAppearance !== nextAppearance) {
        if (!Array.isArray(existing.appearanceHistory)) existing.appearanceHistory = [];
        if (!existing.appearanceHistory.some(h => h && h.floor === floorNum)) {
          existing.appearanceHistory.push({ floor: floorNum, prevValue: prevAppearance });
        }
      }
      existing.appearance = nextAppearance;
    }

    if (!isFieldLocked(existing, 'aliases') && Array.isArray(sig.aliases)) {
      existing.aliases = dedupeStrings([...(existing.aliases || []), ...sig.aliases]).filter(a => a !== existing.name);
    }
    if (!isFieldLocked(existing, 'factionIds') && Array.isArray(sig.factionIds)) {
      existing.factionIds = dedupeStrings([...(existing.factionIds || []), ...sig.factionIds]);
    }
    if (!isFieldLocked(existing, 'epistemicNotes') && Array.isArray(sig.epistemicNotes)) {
      existing.epistemicNotes = mergeEpistemicNotes(existing.epistemicNotes, sig.epistemicNotes, floorNum);
    }
  }

  // 2. Observations
  const pendingSupersedes = [];
  const pendingResolvesBeliefs = [];
  let firstObsId = null;

  for (const raw of rawObs) {
    if (!raw || typeof raw !== 'object') continue;
    const id = raw.id || generateShortUid('obs');
    if (!firstObsId) firstObsId = id;
    const defaultKnownBy = raw.visibility === 'inner_only' ? [] : ['user'];
    const knownBy = redirectPeerIdList(ledger, raw.knownBy || defaultKnownBy, deltaPeerIdMap);
    const beliefOverrides = normalizeBeliefOverrides(ledger, raw.beliefOverrides, floorNum, deltaPeerIdMap);
    // Enforce mutual exclusion: a peer who knows the truth cannot simultaneously hold a beliefOverride
    for (const kp of knownBy) {
      if (Object.prototype.hasOwnProperty.call(beliefOverrides, kp)) {
        delete beliefOverrides[kp];
      }
    }
    const conflictRumors = normalizeConflictRumors(ledger, raw.conflictRumors, floorNum, deltaPeerIdMap);
    const rawSupersedes = raw.supersedesObsIds !== undefined ? raw.supersedesObsIds : raw.supersedes;
    const supersedesList = Array.isArray(rawSupersedes)
      ? rawSupersedes
      : (typeof rawSupersedes === 'string' ? [rawSupersedes] : []);
    const supersedesObsIds = dedupeStrings(
      supersedesList
        .map(s => (typeof s === 'string' ? s.trim() : ''))
        .filter(s => s && s !== id),
    );
    const rawCausedBy = raw.causedBy !== undefined ? raw.causedBy : raw.causedByObsIds;
    const causedByList = Array.isArray(rawCausedBy)
      ? rawCausedBy
      : (typeof rawCausedBy === 'string' ? [rawCausedBy] : []);
    const causedBy = dedupeStrings(
      causedByList
        .map(s => (typeof s === 'string' ? s.trim() : ''))
        .filter(s => s && s !== id),
    );
    const rawLeadsTo = raw.leadsTo !== undefined ? raw.leadsTo : raw.leadsToObsIds;
    const leadsToList = Array.isArray(rawLeadsTo)
      ? rawLeadsTo
      : (typeof rawLeadsTo === 'string' ? [rawLeadsTo] : []);
    const leadsTo = dedupeStrings(
      leadsToList
        .map(s => (typeof s === 'string' ? s.trim() : ''))
        .filter(s => s && s !== id),
    );
    const hasSalience =
      raw.salience !== undefined &&
      raw.salience !== null &&
      raw.salience !== '' &&
      typeof raw.salience !== 'boolean' &&
      Number.isFinite(Number(raw.salience));
    const clampedSalience = hasSalience ? Math.min(1, Math.max(0, Number(raw.salience))) : undefined;
    const normalizedRecallFloors = Array.isArray(raw.recallFloors)
      ? normalizeRecallFloors(raw.recallFloors)
      : null;

    const entityIds = extractObservationEntityIds(ledger, raw, deltaPeerIdMap);
    let knowledgeScope = VALID_KNOWLEDGE_SCOPES.has(raw.knowledgeScope) ? raw.knowledgeScope : undefined;
    if (raw.visibility === 'private_to_subset' && knowledgeScope === 'public_world') knowledgeScope = 'subset_private';
    const normalized = {
      id,
      sourceFloor: floorNum,
      storyTime: raw.storyTime ?? '',
      frame: raw.frame || safeDelta.frame || 'present',
      category: raw.category || 'event',
      visibility: raw.visibility || 'spoken',
      ...(knowledgeScope ? { knowledgeScope } : {}),
      knownBy,
      ...(entityIds.length > 0 ? { entityIds } : {}),
      fact: raw.fact ?? '',
      claims: Array.isArray(raw.claims) ? raw.claims.map(c => ({ ...c, speaker: resolveCanonicalPeerId(ledger, c.speaker, deltaPeerIdMap) })) : [],
      verifiedQuotes: Array.isArray(raw.verifiedQuotes)
        ? raw.verifiedQuotes.map(q => ({
          ...q,
          speaker: resolveCanonicalPeerId(ledger, q.speaker, deltaPeerIdMap),
          floor: q.floor !== undefined ? q.floor : floorNum,
        }))
        : [],
      ...(Object.keys(beliefOverrides).length > 0 ? { beliefOverrides } : {}),
      ...(Object.keys(conflictRumors).length > 0 ? { conflictRumors } : {}),
      ...(supersedesObsIds.length > 0 ? { supersedesObsIds } : {}),
      ...(causedBy.length > 0 ? { causedBy } : {}),
      ...(leadsTo.length > 0 ? { leadsTo } : {}),
      ...(hasSalience ? { salience: clampedSalience } : {}),
      ...(normalizedRecallFloors ? { recallFloors: normalizedRecallFloors } : {}),
      priority: raw.priority || 'normal',
      pinned: Boolean(raw.pinned),
      archived: Boolean(raw.archived),
      lockedFields: Array.isArray(raw.lockedFields) ? dedupeStrings(raw.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: Boolean(raw.userLocked),
    };

    const existingIdx = ledger.observations.findIndex(o => o.id === id);
    let obsSkippedByLock = false;
    if (existingIdx >= 0) {
      const existing = ledger.observations[existingIdx];
      if (!existing.userLocked) {
        applyUnlockedFields(existing, normalized, [
          'storyTime', 'frame', 'category', 'visibility', 'knownBy',
          'fact', 'claims', 'verifiedQuotes', 'salience', 'priority', 'pinned', 'archived',
        ]);
        if (knowledgeScope && !isFieldLocked(existing, 'knowledgeScope')) existing.knowledgeScope = knowledgeScope;
        if (!isFieldLocked(existing, 'recallFloors') && normalizedRecallFloors) {
          existing.recallFloors = normalizeRecallFloors([
            ...(Array.isArray(existing.recallFloors) ? existing.recallFloors : []),
            ...normalizedRecallFloors,
          ]);
        }
        if (!isFieldLocked(existing, 'beliefOverrides') && Object.keys(beliefOverrides).length > 0) {
          existing.beliefOverrides = {
            ...(existing.beliefOverrides && typeof existing.beliefOverrides === 'object' ? existing.beliefOverrides : {}),
            ...beliefOverrides,
          };
        }
        // Enforce mutual exclusion on update path ONLY for peers without rejected/doubted subjective beliefs (Revision #3)
        if (existing.beliefOverrides && typeof existing.beliefOverrides === 'object' && Array.isArray(existing.knownBy)) {
          for (const kp of existing.knownBy) {
            if (
              Object.prototype.hasOwnProperty.call(existing.beliefOverrides, kp) &&
              !peerRetainsSubjectiveBelief(existing, kp)
            ) {
              delete existing.beliefOverrides[kp];
            }
          }
          if (Object.keys(existing.beliefOverrides).length === 0) {
            delete existing.beliefOverrides;
          }
        }
        if (!isFieldLocked(existing, 'conflictRumors') && Object.keys(conflictRumors).length > 0) {
          existing.conflictRumors = mergeConflictRumorsMaps(existing.conflictRumors, conflictRumors);
        }
        if (!isFieldLocked(existing, 'supersedesObsIds') && supersedesObsIds.length > 0) {
          existing.supersedesObsIds = dedupeStrings([...(existing.supersedesObsIds || []), ...supersedesObsIds]).filter(s => s !== id);
        }
        if (!isFieldLocked(existing, 'causedBy') && causedBy.length > 0) {
          existing.causedBy = dedupeStrings([...(existing.causedBy || []), ...causedBy]).filter(s => s !== id);
        }
        if (!isFieldLocked(existing, 'leadsTo') && leadsTo.length > 0) {
          existing.leadsTo = dedupeStrings([...(existing.leadsTo || []), ...leadsTo]).filter(s => s !== id);
        }
        if (existing.sourceFloor !== null) existing.sourceFloor = floorNum;
        existing.updatedFloor = floorNum;
      } else {
        obsSkippedByLock = true;
      }
    } else {
      ledger.observations.push(normalized);
    }

    if (!obsSkippedByLock && !NON_PRESENT_FRAMES.has(normalized.frame)) {
      for (const oldId of supersedesObsIds) {
        pendingSupersedes.push({ oldId, newId: id });
      }
      if (Array.isArray(raw.resolvesBeliefs)) {
        pendingResolvesBeliefs.push(...raw.resolvesBeliefs);
      }
    }

    // Wake dormant peers mentioned in knownBy (only on present-timeline observations)
    if (allowWorldAndTables && (!raw.frame || raw.frame === 'present')) {
      for (const pid of knownBy) {
        if (pid !== 'user') wakePeerIfDormant(ledger, pid, floorNum);
      }
    }
  }

  // 2b. Bi-Temporal Supersedes & Misbelief Resolution
  if (allowWorldAndTables) {
    const rootSupersedes = Array.isArray(safeDelta.supersedes)
    ? safeDelta.supersedes
    : (Array.isArray(safeDelta.supersedesObsIds) ? safeDelta.supersedesObsIds : []);
  if (rootSupersedes.length > 0) {
      const fallbackNewId = firstObsId || `floor_${floorNum}`;
      for (const item of rootSupersedes) {
        if (typeof item === 'string' && item.trim()) {
          pendingSupersedes.push({ oldId: item.trim(), newId: fallbackNewId });
        } else if (item && typeof item === 'object') {
          const oldId = String(item.obsId || item.oldId || item.targetId || '').trim();
          const newId = String(item.byObsId || item.newId || item.supersededBy || fallbackNewId).trim();
          if (oldId && newId) pendingSupersedes.push({ oldId, newId });
        }
      }
    } else if (safeDelta.supersedes && typeof safeDelta.supersedes === 'object') {
      for (const [oldId, newId] of (Object.entries(safeDelta.supersedes) as [string, any][])) {
        if (!UNSAFE_KEYS.has(oldId) && typeof newId === 'string' && newId.trim()) {
          pendingSupersedes.push({ oldId: oldId.trim(), newId: newId.trim() });
        }
      }
    }
  }
  for (const { oldId, newId } of pendingSupersedes) {
    if (!oldId || oldId === newId) continue;
    const target = ledger.observations.find(o => o && o.id === oldId);
    if (target && !target.userLocked && !isFieldLocked(target, 'supersededBy')) {
      target.supersededBy = newId;
      target.supersededFloor = floorNum;
      const replacer = ledger.observations.find(o => o && o.id === newId);
      const oldFact = typeof target.fact === 'string' ? target.fact.trim() : '';
      if (
        replacer &&
        oldFact &&
        !replacer.userLocked &&
        !isFieldLocked(replacer, 'beliefOverrides') &&
        Array.isArray(target.knownBy) &&
        target.knownBy.length > 0
      ) {
        const replacerKnown = new Set(Array.isArray(replacer.knownBy) ? replacer.knownBy : []);
        for (const pid of target.knownBy) {
          if (!pid || pid === 'user' || replacerKnown.has(pid)) continue;
          if (!replacer.beliefOverrides || typeof replacer.beliefOverrides !== 'object') {
            replacer.beliefOverrides = {};
          }
          if (!Object.prototype.hasOwnProperty.call(replacer.beliefOverrides, pid)) {
            replacer.beliefOverrides[pid] = {
              content: oldFact,
              sourceType: 'outdated_prior_belief',
              floor: target.sourceFloor ?? null,
            };
          }
        }
      }
    }
  }

  if (allowWorldAndTables && Array.isArray(safeDelta.resolvesBeliefs)) {
    pendingResolvesBeliefs.push(...safeDelta.resolvesBeliefs);
  }
  for (const entry of pendingResolvesBeliefs) {
    if (!entry || typeof entry !== 'object') continue;
    const obsId = typeof entry.obsId === 'string' ? entry.obsId.trim() : '';
    if (!obsId) continue;
    const target = ledger.observations.find(o => o && o.id === obsId);
    if (!target || target.userLocked || isFieldLocked(target, 'beliefOverrides')) continue;
    if (!target.beliefOverrides || typeof target.beliefOverrides !== 'object') continue;

    const targetPeerIds = Array.isArray(entry.peerIds) && entry.peerIds.length > 0
      ? dedupeStrings(entry.peerIds.map(pid => resolveBeliefPeerKey(ledger, pid, deltaPeerIdMap)).filter(Boolean))
      : Object.keys(target.beliefOverrides);

    for (const pid of targetPeerIds) {
      if (!target.beliefOverrides || !Object.prototype.hasOwnProperty.call(target.beliefOverrides, pid)) continue;
      ensureEpistemicBackup(target, pid, floorNum);
      if (!Array.isArray(target._resolvedBeliefBackups)) {
        target._resolvedBeliefBackups = [];
      }
      target._resolvedBeliefBackups.push({
        floor: floorNum,
        peerId: pid,
        prevOverride: deepClone(target.beliefOverrides[pid]),
        hadInKnownBy: Array.isArray(target.knownBy) && target.knownBy.includes(pid),
      });
      delete target.beliefOverrides[pid];
      if (Object.keys(target.beliefOverrides).length === 0) {
        delete target.beliefOverrides;
      }
      if (target.conflictRumors && Object.prototype.hasOwnProperty.call(target.conflictRumors, pid)) {
        delete target.conflictRumors[pid];
        if (Object.keys(target.conflictRumors).length === 0) {
          delete target.conflictRumors;
        }
      }
      if (!isFieldLocked(target, 'knownBy')) {
        if (!Array.isArray(target.knownBy)) target.knownBy = [];
        if (!target.knownBy.includes(pid)) {
          target.knownBy.push(pid);
        }
      }
      if (!target.knowledgeMeta || typeof target.knowledgeMeta !== 'object') {
        target.knowledgeMeta = {};
      }
      target.knowledgeMeta[pid] = {
        ...(target.knowledgeMeta[pid] || { source: 'told_by', acquiredFloor: floorNum }),
        updatedFloor: floorNum,
        stance: 'accepted',
      };
      target.updatedFloor = Math.max(Number.isFinite(target.updatedFloor) ? target.updatedFloor : -1, floorNum);
      if (!isFieldLocked(target, 'visibility') && target.visibility === 'inner_only' && Array.isArray(target.knownBy) && target.knownBy.length > 1) {
        target.visibility = 'private_to_subset';
      }
    }
  }

  // 2c. Validated Knowledge Transfers (v3.2 — present timeline only, never dream/hypothetical/ooc)
  if (allowWorldAndTables && Array.isArray(safeDelta.knowledgeTransfers)) {
    for (const kt of safeDelta.knowledgeTransfers) {
      applyKnowledgeTransferInternal(ledger, kt, floorNum, deltaPeerIdMap);
    }
  }

  // 3. Threads (present-timeline guard)
  const rawThreads = allowWorldAndTables
    ? (Array.isArray(safeDelta.threads)
      ? safeDelta.threads
      : (Array.isArray(safeDelta.threadsUpsert)
        ? safeDelta.threadsUpsert
        : (Array.isArray(safeDelta.threads_upsert) ? safeDelta.threads_upsert : [])))
    : [];
  for (const t of rawThreads) {
    upsertThreadInternal(ledger, t, floorNum, deltaPeerIdMap);
  }

  // 4. Directed Relations (present-timeline guard)
  const rawRelations = allowWorldAndTables && Array.isArray(safeDelta.relations) ? safeDelta.relations : [];
  for (const rel of rawRelations) {
    upsertRelationInternal(ledger, rel, floorNum, deltaPeerIdMap);
  }

  // 5. World State & Custom Tables (STRICT frame === 'present' guard)
  if (allowWorldAndTables) {
    const wu = safeDelta.worldUpdates || safeDelta.world_updates;
    if (wu && typeof wu === 'object' && (!wu.frame || !NON_PRESENT_FRAMES.has(wu.frame))) {
      const ssPatch = wu.sceneState || wu.scene_state;
      if (ssPatch && typeof ssPatch === 'object' && (!ssPatch.frame || !NON_PRESENT_FRAMES.has(ssPatch.frame))) {
        const ss = ledger.worldState.sceneState;
        if (ss && ss.userLocked !== true) {
          const normalizedPatch = { ...ssPatch };
          if (Array.isArray(ssPatch.presentPeers)) {
            normalizedPatch.presentPeers = redirectPeerIdList(ledger, ssPatch.presentPeers, deltaPeerIdMap);
            for (const pid of normalizedPatch.presentPeers) {
              if (pid !== 'user') wakePeerIfDormant(ledger, pid, floorNum);
            }
          }
          const changed = applyUnlockedFields(ss, normalizedPatch, [
            'storyTime', 'location', 'presentPeers', 'atmosphere', 'ongoingActivity',
          ]);
          if (changed) ss.sourceFloor = floorNum;
        }
      }
      if (Array.isArray(wu.locations)) {
        for (const loc of wu.locations) {
          upsertWorldCollectionEntry(ledger.worldState.locations, loc, ['name', 'status', 'factionIds', 'clues', 'description'], floorNum);
        }
      }
      if (Array.isArray(wu.factions)) {
        for (const fac of wu.factions) {
          upsertWorldCollectionEntry(ledger.worldState.factions, fac, ['name', 'status', 'stance', 'relationsSummary', 'currentActivity', 'description'], floorNum);
        }
      }
      if (Array.isArray(wu.items)) {
        for (const itm of wu.items) {
          const normalizedItem = itm && typeof itm === 'object'
            ? {
              ...itm,
              ...(itm.owner ? { owner: resolveCanonicalPeerId(ledger, itm.owner, deltaPeerIdMap) } : {}),
              ...(itm.holder ? { holder: resolveCanonicalPeerId(ledger, itm.holder, deltaPeerIdMap) } : {}),
            }
            : itm;
          upsertWorldCollectionEntry(ledger.worldState.items, normalizedItem, ['name', 'status', 'owner', 'holder', 'origin', 'secrets', 'triggerMeaning', 'description'], floorNum);
        }
      }
      const rawOverrides = Array.isArray(wu.canonicalOverrides)
        ? wu.canonicalOverrides
        : (Array.isArray(wu.canonical_overrides) ? wu.canonical_overrides : []);
      for (const ovr of rawOverrides) {
        upsertCanonicalOverride(ledger, ovr, floorNum);
      }
      const rawClocks = Array.isArray(wu.clockUpdates)
        ? wu.clockUpdates
        : (Array.isArray(wu.clocks) ? wu.clocks : []);
      for (const clk of rawClocks) {
        applyClockUpdate(ledger, clk, floorNum);
      }
    }

    const tableOps = Array.isArray(safeDelta.customTableOps)
      ? safeDelta.customTableOps
      : (Array.isArray(safeDelta.custom_table_ops) ? safeDelta.custom_table_ops : []);

    for (const op of tableOps) {
      if (!op || typeof op !== 'object') continue;
      if (op.frame && NON_PRESENT_FRAMES.has(op.frame)) continue;
      const action = op.op || 'upsert';
      if (action === 'upsert' && op.tableId && op.row) {
        const remappedRow = { ...op.row };
        if (typeof remappedRow.peer_id === 'string') {
          remappedRow.peer_id = resolveCanonicalPeerId(ledger, remappedRow.peer_id, deltaPeerIdMap);
        }
        if (typeof remappedRow.peerId === 'string') {
          remappedRow.peerId = resolveCanonicalPeerId(ledger, remappedRow.peerId, deltaPeerIdMap);
        }
        upsertCustomTableRow(ledger, op.tableId, remappedRow, { sourceFloor: floorNum, fromUser: false });
      } else if (action === 'delete' && op.tableId) {
        const table = ledger.customTables?.[op.tableId];
        if (!table) continue;
        const pk = table.schema.primaryKey;
        const rawKeyVal = op.primaryKeyValue !== undefined ? op.primaryKeyValue : op.row?.[pk];
        if (rawKeyVal === undefined) continue;
        const keyVal = (pk === 'peer_id' || pk === 'peerId') && typeof rawKeyVal === 'string'
          ? resolveCanonicalPeerId(ledger, rawKeyVal, deltaPeerIdMap)
          : rawKeyVal;
        const idx = table.rows.findIndex(r => r[pk] === keyVal);
        if (idx >= 0 && !hasAnyLock(table.rows[idx])) {
          table.rows.splice(idx, 1);
        }
      }
    }
  }

  // 6. Auto-promotion check
  const promotedPeers = evaluatePeerPromotions(ledger);
  if (promotedPeers.length > 0) {
    ledger.staticPrefixSnapshot = null;
  }

  // 6b. Enrich entityIds on observations touched in this delta after worldUpdates have been applied
  for (const obs of ledger.observations) {
    if (!obs || (obs.sourceFloor !== floorNum && obs.updatedFloor !== floorNum)) continue;
    const enriched = extractObservationEntityIds(ledger, obs);
    if (enriched.length > 0) {
      obs.entityIds = enriched;
    }
  }

  // 7. Record floorIndex & advance waterline
  ledger.floorIndex[floorNum] = {
    floor: floorNum,
    fingerprint: normalizedFp ?? ledger.floorIndex?.[floorNum]?.fingerprint ?? null,
    swipeId,
    status: 'archived',
    updatedAt: Date.now(),
  };
  ledger.lastArchivedFloor = Math.max(ledger.lastArchivedFloor ?? -1, floorNum);
  ledger.updatedAt = Date.now();

  return { applied: true };
}

export function applyPeerLifecycleTransitions(ledger, currentFloor, dormancyThreshold = 40) {
  if (!ledger || typeof ledger !== 'object') {
    return { promotedPeers: [], dormantPeers: [] };
  }
  const floorNum = Number.isFinite(currentFloor) ? Math.floor(currentFloor) : Math.max(0, ledger.lastArchivedFloor ?? 0);
  const threshold = Number.isFinite(dormancyThreshold) ? dormancyThreshold : 40;

  const promotedPeers = evaluatePeerPromotions(ledger);

  const dormantPeers = [];
  for (const peer of (Object.values(ledger.peers || {}) as any[])) {
    if (!peer || peer.status !== 'active') continue;
    if (peer.tier !== 'recurring' && peer.tier !== 'core') continue;
    if (peer.userLocked === true || isFieldLocked(peer, 'status')) continue;

    const inactiveGap = floorNum - (peer.lastSeenFloor ?? -1);
    if (inactiveGap > threshold && !peerHasOpenKnotOrActiveThread(ledger, peer.id)) {
      peer.status = 'dormant';
      dormantPeers.push(peer.id);
    }
  }

  if (promotedPeers.length > 0 || dormantPeers.length > 0) {
    ledger.staticPrefixSnapshot = null;
    ledger.updatedAt = Date.now();
  }

  return { promotedPeers, dormantPeers };
}

export function compactOldEpochsIntoSaga(ledger, { minActiveEpochs = 12, foldCount = 6 }: Record<string, any> = {}) {
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.epochs)) {
    return { createdSagaId: null, foldedEpochIds: [] };
  }
  if (!Array.isArray(ledger.sagas)) ledger.sagas = [];
  const activeEpochs = ledger.epochs
    .filter(ep => ep && typeof ep === 'object' && !ep.foldedIntoSagaId)
    .sort((a, b) => (a.startFloor ?? 0) - (b.startFloor ?? 0));
  if (activeEpochs.length <= minActiveEpochs) {
    return { createdSagaId: null, foldedEpochIds: [] };
  }
  const toFold = activeEpochs.slice(0, Math.max(2, Math.min(foldCount, activeEpochs.length - 4)));
  const startFloor = Math.min(...toFold.map(e => e.startFloor ?? 0));
  const endFloor = Math.max(...toFold.map(e => e.endFloor ?? 0));
  const sagaId = generateShortUid('saga');
  const foldedEpochIds = toFold.map(e => e.id).filter(Boolean);
  const titleParts = toFold.map(e => e.title).filter(Boolean);
  const summaryParts = toFold.map(e => `${e.title || `#${e.startFloor}~${e.endFloor}楼`}：${String(e.summary || '').slice(0, 80)}`).filter(Boolean);
  const keyTurns = dedupeStrings(toFold.flatMap(e => Array.isArray(e.keyTurns) ? e.keyTurns : [])).slice(0, 8);
  const consequences = dedupeStrings(toFold.flatMap(e => Array.isArray(e.consequences) ? e.consequences : [])).slice(0, 6);

  for (const ep of toFold) {
    ep.foldedIntoSagaId = sagaId;
  }
  ledger.sagas.push({
    id: sagaId,
    startFloor,
    endFloor,
    title: `大卷（#${startFloor}~${endFloor}楼 · ${titleParts.slice(0, 2).join(' / ')}${titleParts.length > 2 ? ' 等' : ''}）`,
    summary: summaryParts.join('；').slice(0, 520),
    keyTurns,
    consequences,
    foldedEpochIds,
  });
  return { createdSagaId: sagaId, foldedEpochIds };
}

export function applyEpochCompaction(ledger, epoch, { currentFloor, expectedSessionToken }: Record<string, any> = {}) {
  if (expectedSessionToken && ledger?.sessionToken && expectedSessionToken !== ledger.sessionToken) {
    return { applied: false, reason: 'stale_session_token' };
  }
  if (!ledger || typeof ledger !== 'object' || !epoch || typeof epoch !== 'object') {
    return { applied: false, reason: 'invalid_epoch' };
  }

  const floorNum = Number.isFinite(currentFloor) ? Math.floor(currentFloor) : Math.max(0, ledger.lastArchivedFloor ?? 0);
  if (!Array.isArray(ledger.epochs)) ledger.epochs = [];
  if (!Array.isArray(ledger.observations)) ledger.observations = [];

  const epochId = epoch.id || generateShortUid('ep');
  const foldedIds = new Set(Array.isArray(epoch.foldedObservationIds) ? epoch.foldedObservationIds : []);
  const startFloor = epoch.startFloor ?? 0;
  const endFloor = epoch.endFloor ?? floorNum;

  const isEpochProtectedObs = obs =>
    obs.pinned === true ||
    obs.userLocked === true ||
    isFieldLocked(obs, 'archived') ||
    Boolean(obs.supersededBy) ||
    obs.visibility === 'inner_only' ||
    obs.frame === 'ooc' ||
    obs.visibility === 'private_to_subset';

  if (epoch.archiveRange === true) {
    for (const obs of ledger.observations) {
      if (
        obs.sourceFloor != null &&
        obs.sourceFloor >= startFloor &&
        obs.sourceFloor <= endFloor &&
        !isEpochProtectedObs(obs)
      ) {
        foldedIds.add(obs.id);
      }
    }
  }

  const actuallyFoldedIds = [];
  for (const obs of ledger.observations) {
    if (!foldedIds.has(obs.id)) continue;
    if (isEpochProtectedObs(obs)) continue;
    obs.archived = true;
    obs.epochId = epochId;
    actuallyFoldedIds.push(obs.id);
  }

  ledger.epochs.push({
    id: epochId,
    title: epoch.title || `Epoch ${ledger.epochs.length + 1}`,
    startFloor,
    endFloor,
    summary: epoch.summary || '',
    keyTurns: Array.isArray(epoch.keyTurns) ? [...epoch.keyTurns] : [],
    consequences: Array.isArray(epoch.consequences) ? [...epoch.consequences] : [],
    representativeQuoteIds: Array.isArray(epoch.representativeQuoteIds) ? [...epoch.representativeQuoteIds] : [],
    foldedObservationIds: actuallyFoldedIds,
    sourceFloor: floorNum,
    createdAt: Date.now(),
    userLocked: Boolean(epoch.userLocked),
  });

  compactOldEpochsIntoSaga(ledger, { minActiveEpochs: 12, foldCount: 6 });

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();

  return { applied: true, createdEpochId: epochId };
}

export function applyReflectorUpdate(ledger, update: Record<string, any> = {}, options: Record<string, any> = {}) {
  const { currentFloor, dormancyThreshold = 40, expectedSessionToken } = options || {};
  if (expectedSessionToken && ledger.sessionToken && expectedSessionToken !== ledger.sessionToken) {
    return { applied: false, reason: 'stale_session_token', promotedPeers: [], dormantPeers: [] };
  }

  const floorNum = Number.isFinite(currentFloor) ? Math.floor(currentFloor) : Math.max(0, ledger.lastArchivedFloor ?? 0);
  const threshold = Number.isFinite(dormancyThreshold) ? dormancyThreshold : 40;
  const safeUpdate = update && typeof update === 'object' ? update : {};

  // 1. Peer reflections
  const peerReflections = Array.isArray(safeUpdate.peerReflections)
    ? safeUpdate.peerReflections
    : (Array.isArray(safeUpdate.peerUpdates) ? safeUpdate.peerUpdates : []);

  for (const ref of peerReflections) {
    if (!ref || typeof ref !== 'object' || ref.status === 'no_new_anomaly') continue;
    const peerId = resolveCanonicalPeerId(ledger, ref.peerId || ref.id);
    if (!peerId || UNSAFE_KEYS.has(peerId)) continue;
    const peer = Object.prototype.hasOwnProperty.call(ledger.peers || {}, peerId) ? ledger.peers[peerId] : null;
    if (!peer || peer.userLocked === true) continue;

    const patch = { ...ref };
    // Never overwrite peer.status with reflection workflow statuses like 'updated'
    if (patch.peerStatus && VALID_PEER_STATUSES.has(patch.peerStatus)) {
      patch.status = patch.peerStatus;
    } else if (!VALID_PEER_STATUSES.has(patch.status)) {
      delete patch.status;
    }
    // Enforce TIER_RANK monotonicity: Reflector may promote but never demote a peer's tier
    if (patch.tier !== undefined) {
      const nextRank = TIER_RANK[patch.tier];
      const currRank = TIER_RANK[peer.tier] ?? 0;
      if (nextRank === undefined || nextRank <= currRank) {
        delete patch.tier;
      }
    }

    const prevRefSnapshot = {
      currentMindset: peer.currentMindset ?? '',
      mindsetFloor: peer.mindsetFloor ?? null,
      goals: Array.isArray(peer.goals) ? [...peer.goals] : [],
      redLines: Array.isArray(peer.redLines) ? [...peer.redLines] : [],
      summary: peer.summary ?? '',
      role: peer.role ?? '',
      tier: peer.tier ?? 'transient',
      status: peer.status ?? 'active',
      currentLocationId: peer.currentLocationId ?? null,
    };

    applyUnlockedFields(peer, patch, ['currentMindset', 'summary', 'tier', 'status']);
    if (!isFieldLocked(peer, 'goals') && Array.isArray(ref.goals)) {
      peer.goals = dedupeStrings(ref.goals).slice(0, 2);
    }
    if (!isFieldLocked(peer, 'redLines') && Array.isArray(ref.redLines)) {
      peer.redLines = dedupeStrings(ref.redLines).slice(0, 2);
    }
    if (typeof patch.currentMindset === 'string' && patch.currentMindset.trim() && !isFieldLocked(peer, 'currentMindset')) {
      peer.mindsetFloor = floorNum;
    }
    const refMutated =
      (peer.currentMindset ?? '') !== prevRefSnapshot.currentMindset ||
      (peer.mindsetFloor ?? null) !== prevRefSnapshot.mindsetFloor ||
      (peer.summary ?? '') !== prevRefSnapshot.summary ||
      (peer.tier ?? 'transient') !== prevRefSnapshot.tier ||
      (peer.status ?? 'active') !== prevRefSnapshot.status ||
      JSON.stringify(peer.goals || []) !== JSON.stringify(prevRefSnapshot.goals) ||
      JSON.stringify(peer.redLines || []) !== JSON.stringify(prevRefSnapshot.redLines);
    if (refMutated && Number.isFinite(floorNum)) {
      if (!Array.isArray(peer.stateHistory)) peer.stateHistory = [];
      if (!peer.stateHistory.some(h => h && h.floor === floorNum)) {
        peer.stateHistory.push({ floor: floorNum, prev: prevRefSnapshot });
      }
    }
    if (!isFieldLocked(peer, 'epistemicNotes') && Array.isArray(ref.epistemicNotes)) {
      peer.epistemicNotes = mergeEpistemicNotes(peer.epistemicNotes, ref.epistemicNotes, floorNum);
    }
    // v3.2: Reflector beliefTransitions (believed/doubted/denied on beliefOverrides; accepted/doubted/rejected on knownBy knowledgeMeta)
    if (Array.isArray(ref.beliefTransitions)) {
      for (const tr of ref.beliefTransitions) {
        if (!tr || typeof tr !== 'object') continue;
        const obsId = typeof tr.obsId === 'string' ? tr.obsId.trim() : '';
        if (!obsId) continue;
        const target = (ledger.observations || []).find((o: any) => o && o.id === obsId);
        if (!target || target.userLocked === true || target.frame === 'ooc') continue;
        const evIds = Array.isArray(tr.evidenceObsIds)
          ? dedupeStrings(tr.evidenceObsIds.map((x: any) => String(x || '').trim()).filter(Boolean))
          : [];
        const hasOv = Boolean(target.beliefOverrides && Object.prototype.hasOwnProperty.call(target.beliefOverrides, peerId));
        const inKnownBy = Array.isArray(target.knownBy) && target.knownBy.includes(peerId);

        if (hasOv && typeof tr.nextStatus === 'string' && VALID_BELIEF_STATUSES.has(tr.nextStatus) && !isFieldLocked(target, 'beliefOverrides')) {
          ensureEpistemicBackup(target, peerId, floorNum);
          target.beliefOverrides[peerId].status = tr.nextStatus;
          target.beliefOverrides[peerId].updatedFloor = floorNum;
          if (evIds.length > 0) {
            target.beliefOverrides[peerId].evidenceObsIds = dedupeStrings([
              ...(target.beliefOverrides[peerId].evidenceObsIds || []),
              ...evIds,
            ]);
          }
          target.updatedFloor = Math.max(Number.isFinite(target.updatedFloor) ? target.updatedFloor : -1, floorNum);
        } else if (inKnownBy) {
          const rawStance = typeof tr.nextStance === 'string' ? tr.nextStance : (tr.nextStatus === 'denied' ? 'rejected' : tr.nextStatus);
          if (typeof rawStance === 'string' && VALID_KNOWLEDGE_STANCES.has(rawStance)) {
            ensureEpistemicBackup(target, peerId, floorNum);
            if (!target.knowledgeMeta || typeof target.knowledgeMeta !== 'object') target.knowledgeMeta = {};
            const prevMeta = target.knowledgeMeta[peerId] || {};
            target.knowledgeMeta[peerId] = {
              source: prevMeta.source || 'witnessed',
              fromPeerId: prevMeta.fromPeerId ?? null,
              acquiredFloor: Number.isFinite(prevMeta.acquiredFloor) ? prevMeta.acquiredFloor : (target.sourceFloor ?? null),
              updatedFloor: floorNum,
              stance: rawStance,
              ...(evIds.length > 0
                ? { evidenceObsIds: dedupeStrings([...(prevMeta.evidenceObsIds || []), ...evIds]) }
                : (prevMeta.evidenceObsIds ? { evidenceObsIds: [...prevMeta.evidenceObsIds] } : {})),
            };
            target.updatedFloor = Math.max(Number.isFinite(target.updatedFloor) ? target.updatedFloor : -1, floorNum);
          }
        }
      }
    }
    if (Number.isFinite(floorNum)) {
      peer.lastReflectedFloor = Math.max(Number.isFinite(peer.lastReflectedFloor) ? peer.lastReflectedFloor : -1, floorNum);
    }
  }

  // Record per-peer reflection waterline even for peers that returned no_new_anomaly
  if (Array.isArray(safeUpdate.reflectedPeerIds) && Number.isFinite(floorNum)) {
    for (const rawPid of safeUpdate.reflectedPeerIds) {
      const pid = resolveCanonicalPeerId(ledger, rawPid);
      const peer = ledger.peers?.[pid];
      if (!peer) continue;
      peer.lastReflectedFloor = Math.max(Number.isFinite(peer.lastReflectedFloor) ? peer.lastReflectedFloor : -1, floorNum);
    }
  }

  // 2. Relation updates (preserving openKnots inertia)
  const relUpdates = Array.isArray(safeUpdate.relationUpdates) ? safeUpdate.relationUpdates : [];
  for (const rel of relUpdates) {
    upsertRelationInternal(ledger, rel, floorNum);
  }

  // 3. Thread updates
  const threadUpdates = Array.isArray(safeUpdate.threadUpdates) ? safeUpdate.threadUpdates : [];
  for (const t of threadUpdates) {
    upsertThreadInternal(ledger, t, floorNum);
  }

  // 4. Optional Epoch compaction
  let createdEpochId;
  const epochDraft = safeUpdate.epoch || safeUpdate.createEpoch;
  if (epochDraft && typeof epochDraft === 'object') {
    const epochRes = applyEpochCompaction(ledger, epochDraft, { currentFloor: floorNum, expectedSessionToken });
    if (epochRes.applied) {
      createdEpochId = epochRes.createdEpochId;
    }
  }

  // 5. Explicit & rule-based peer promotions + 6. Dormancy sweep
  const explicitPromoted = [];
  if (Array.isArray(safeUpdate.promotePeers)) {
    for (const item of safeUpdate.promotePeers) {
      const pid = resolveCanonicalPeerId(ledger, typeof item === 'string' ? item : item?.peerId);
      const targetTier = typeof item === 'object' && item?.tier ? item.tier : 'core';
      const peer = ledger.peers?.[pid];
      if (!peer || peer.userLocked || isFieldLocked(peer, 'tier')) continue;
      if ((TIER_RANK[targetTier] ?? 0) > (TIER_RANK[peer.tier] ?? 0)) {
        peer.tier = targetTier;
        if (!explicitPromoted.includes(pid)) explicitPromoted.push(pid);
      }
    }
  }
  const { promotedPeers: rulePromoted, dormantPeers } = applyPeerLifecycleTransitions(ledger, floorNum, threshold);
  const promotedPeers = [...rulePromoted];
  for (const pid of explicitPromoted) {
    if (!promotedPeers.includes(pid)) promotedPeers.push(pid);
  }

  // 7. Reflector cycle invalidates frozen static prefix snapshot only when domain state actually changed
  const hasDomainMutation =
    peerReflections.length > 0 ||
    (Array.isArray(safeUpdate.relationUpdates) && safeUpdate.relationUpdates.length > 0) ||
    (Array.isArray(safeUpdate.threadUpdates) && safeUpdate.threadUpdates.length > 0) ||
    (Array.isArray(safeUpdate.promotePeers) && safeUpdate.promotePeers.length > 0) ||
    Boolean(safeUpdate.epoch || safeUpdate.createEpoch);
  if (hasDomainMutation) {
    ledger.staticPrefixSnapshot = null;
  }
  ledger.updatedAt = Date.now();

  return {
    applied: true,
    promotedPeers,
    dormantPeers,
    ...(createdEpochId ? { createdEpochId } : {}),
  };
}

function findEntityForLock(ledger, kind, id) {
  switch (kind) {
    case 'peer':
    case 'peers': {
      const cid = resolveCanonicalPeerId(ledger, id);
      if (cid && !UNSAFE_KEYS.has(cid) && Object.prototype.hasOwnProperty.call(ledger.peers || {}, cid)) {
        return ledger.peers[cid];
      }
      if (id && !UNSAFE_KEYS.has(id) && Object.prototype.hasOwnProperty.call(ledger.peers || {}, id)) {
        return ledger.peers[id];
      }
      return null;
    }
    case 'relation':
    case 'relations':
      return (ledger.relations || []).find(r => r.id === id || `${r.fromId}->${r.toId}` === id) || null;
    case 'observation':
    case 'observations':
      return (ledger.observations || []).find(o => o.id === id) || null;
    case 'thread':
    case 'threads':
      return (ledger.threads || []).find(t => t.id === id) || null;
    case 'location':
    case 'locations':
      return (ledger.worldState?.locations || []).find(x => x.id === id) || null;
    case 'faction':
    case 'factions':
      return (ledger.worldState?.factions || []).find(x => x.id === id) || null;
    case 'item':
    case 'items':
      return (ledger.worldState?.items || []).find(x => x.id === id) || null;
    case 'canonicalOverride':
    case 'canonicalOverrides':
      return (ledger.worldState?.canonicalOverrides || []).find(x => x.id === id) || null;
    case 'clock':
    case 'clocks':
      return (ledger.worldState?.clocks || []).find(x => x.id === id) || null;
    case 'sceneState':
    case 'scene_state':
      return ledger.worldState?.sceneState || null;
    case 'customTableRow':
    case 'custom_table_row':
    case 'tableRow': {
      let tableId;
      let rowKey;
      if (id && typeof id === 'object') {
        tableId = id.tableId;
        rowKey = id.rowKey;
      } else if (typeof id === 'string' && id.includes('::')) {
        const idx = id.indexOf('::');
        tableId = id.slice(0, idx);
        rowKey = id.slice(idx + 2);
      }
      const table = ledger.customTables?.[tableId];
      if (!table) return null;
      const pk = table.schema.primaryKey;
      return table.rows.find(r => r[pk] === rowKey) || null;
    }
    default:
      return null;
  }
}

export function setEntityFieldLock(ledger, kind, id, field, value, { locked = true, sourceFloor = null }: Record<string, any> = {}) {
  if (!field || typeof field !== 'string' || UNSAFE_KEYS.has(field)) return false;
  const entity = findEntityForLock(ledger, kind, id);
  if (!entity) return false;

  const lockedFields = ensureLockedFields(entity);

  if (field === '*' || field === 'userLocked') {
    entity.userLocked = Boolean(locked);
  } else {
    if (value !== undefined) {
      entity[field] = value;
    }
    if (locked) {
      if (!lockedFields.includes(field)) lockedFields.push(field);
      entity.fieldLockFloors[field] = sourceFloor ?? null;
    } else {
      entity.lockedFields = lockedFields.filter(f => f !== field);
      delete entity.fieldLockFloors[field];
    }
  }

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return true;
}

export function mergePeerAliases(ledger, sourcePeerId, targetPeerId) {
  if (
    !sourcePeerId ||
    !targetPeerId ||
    sourcePeerId === targetPeerId ||
    UNSAFE_KEYS.has(sourcePeerId) ||
    UNSAFE_KEYS.has(targetPeerId)
  ) {
    return { merged: false, redirectedCount: 0 };
  }
  const source = ledger.peers?.[sourcePeerId];
  const canonicalTargetId = resolveCanonicalPeerId(ledger, targetPeerId);
  const target = ledger.peers?.[canonicalTargetId];
  if (!source || !target || sourcePeerId === canonicalTargetId) {
    return { merged: false, redirectedCount: 0 };
  }
  // Guard against already-merged source or circular merge chains
  if (source.status === 'merged') {
    return { merged: false, redirectedCount: 0 };
  }
  let cycleCheck = canonicalTargetId;
  const seenCycle = new Set([sourcePeerId]);
  while (ledger.peers?.[cycleCheck]?.status === 'merged' && ledger.peers[cycleCheck].mergedInto) {
    if (seenCycle.has(cycleCheck)) {
      return { merged: false, redirectedCount: 0 };
    }
    seenCycle.add(cycleCheck);
    cycleCheck = ledger.peers[cycleCheck].mergedInto;
  }

  // Mark source merged and fold aliases/counts into target
  source.status = 'merged';
  source.mergedInto = canonicalTargetId;

  const newAliases = dedupeStrings([
    ...(target.aliases || []),
    source.name,
    ...(source.aliases || []),
  ]).filter(a => a !== target.name);
  target.aliases = newAliases;

  target.mentionCount = (target.mentionCount || 0) + (source.mentionCount || 0);
  target.interactionCount = (target.interactionCount || 0) + (source.interactionCount || 0);
  target.lastSeenFloor = Math.max(target.lastSeenFloor ?? -1, source.lastSeenFloor ?? -1);
  if (target.sourceFloor === null || source.sourceFloor === null) {
    target.sourceFloor = null;
  } else if (Number.isFinite(source.sourceFloor)) {
    target.sourceFloor = Number.isFinite(target.sourceFloor)
      ? Math.min(target.sourceFloor, source.sourceFloor)
      : source.sourceFloor;
  }
  const srcRefl = Number.isFinite(source.lastReflectedFloor) ? source.lastReflectedFloor : -1;
  const tgtRefl = Number.isFinite(target.lastReflectedFloor) ? target.lastReflectedFloor : -1;
  if (Number.isFinite(target.lastReflectedFloor) || Number.isFinite(source.lastReflectedFloor)) {
    target.lastReflectedFloor = Math.min(tgtRefl, srcRefl);
  }
  if (target.userLocked !== true) {
    const targetHadAppearance = Boolean(target.appearance && String(target.appearance).trim());
    for (const f of ['appearance', 'summary', 'currentMindset', 'role', 'currentLocationId']) {
      if (!isFieldLocked(target, f) && (!target[f] || !String(target[f]).trim()) && source[f] && String(source[f]).trim()) {
        target[f] = source[f];
        if (f === 'currentMindset' && Number.isFinite(source.mindsetFloor)) {
          target.mindsetFloor = source.mindsetFloor;
        }
      }
    }
    if (
      !targetHadAppearance &&
      !isFieldLocked(target, 'appearance') &&
      Array.isArray(source.appearanceHistory) &&
      source.appearanceHistory.length > 0
    ) {
      const existingHist = Array.isArray(target.appearanceHistory) ? target.appearanceHistory : [];
      const seenFloors = new Set(existingHist.filter(h => Number.isFinite(h?.floor)).map(h => h.floor));
      const mergedHist = [...existingHist];
      for (const h of source.appearanceHistory) {
        if (h && (!Number.isFinite(h.floor) || !seenFloors.has(h.floor))) {
          if (Number.isFinite(h.floor)) seenFloors.add(h.floor);
          mergedHist.push(deepClone(h));
        }
      }
      target.appearanceHistory = mergedHist.sort((a, b) => (a?.floor ?? 0) - (b?.floor ?? 0));
    }
  }
  if (!isFieldLocked(target, 'factionIds')) {
    target.factionIds = dedupeStrings([...(target.factionIds || []), ...(source.factionIds || [])]);
  }
  if (!isFieldLocked(target, 'epistemicNotes') && Array.isArray(source.epistemicNotes)) {
    target.epistemicNotes = mergeEpistemicNotes(target.epistemicNotes, source.epistemicNotes, target.lastSeenFloor);
  }
  if (!isFieldLocked(target, 'tier') && (TIER_RANK[source.tier] ?? 0) > (TIER_RANK[target.tier] ?? 0)) {
    target.tier = source.tier;
  }

  let redirectedCount = 0;

  // 1. Redirect observations (knownBy, entityIds, claims, verifiedQuotes)
  const sourceEntityTag = `peer:${sourcePeerId}`;
  const targetEntityTag = `peer:${canonicalTargetId}`;
  for (const obs of ledger.observations || []) {
    if (Array.isArray(obs.knownBy) && obs.knownBy.includes(sourcePeerId)) {
      obs.knownBy = dedupeStrings(obs.knownBy.map(id => (id === sourcePeerId ? canonicalTargetId : id)));
      redirectedCount++;
    }
    if (Array.isArray(obs.entityIds) && obs.entityIds.includes(sourceEntityTag)) {
      obs.entityIds = dedupeStrings(obs.entityIds.map(eid => (eid === sourceEntityTag ? targetEntityTag : eid)));
      redirectedCount++;
    }
    if (Array.isArray(obs.claims)) {
      for (const c of obs.claims) {
        if (c && c.speaker === sourcePeerId) {
          c.speaker = canonicalTargetId;
          redirectedCount++;
        }
      }
    }
    if (Array.isArray(obs.verifiedQuotes)) {
      for (const q of obs.verifiedQuotes) {
        if (q && q.speaker === sourcePeerId) {
          q.speaker = canonicalTargetId;
          redirectedCount++;
        }
      }
    }
    if (obs.beliefOverrides && typeof obs.beliefOverrides === 'object') {
      if (Object.prototype.hasOwnProperty.call(obs.beliefOverrides, sourcePeerId)) {
        if (!Object.prototype.hasOwnProperty.call(obs.beliefOverrides, canonicalTargetId)) {
          obs.beliefOverrides[canonicalTargetId] = obs.beliefOverrides[sourcePeerId];
        }
        delete obs.beliefOverrides[sourcePeerId];
        redirectedCount++;
      }
      for (const override of (Object.values(obs.beliefOverrides) as any[])) {
        if (override && typeof override === 'object' && override.sourcePeerId === sourcePeerId) {
          override.sourcePeerId = canonicalTargetId;
          redirectedCount++;
        }
      }
      // Enforce knownBy vs beliefOverrides mutual exclusion after peer merge ONLY when not retaining rejected/doubted belief
      if (
        Array.isArray(obs.knownBy) &&
        obs.knownBy.includes(canonicalTargetId) &&
        Object.prototype.hasOwnProperty.call(obs.beliefOverrides, canonicalTargetId) &&
        !peerRetainsSubjectiveBelief(obs, canonicalTargetId)
      ) {
        delete obs.beliefOverrides[canonicalTargetId];
      }
      if (Object.keys(obs.beliefOverrides).length === 0) {
        delete obs.beliefOverrides;
      }
    }
    if (obs.knowledgeMeta && typeof obs.knowledgeMeta === 'object') {
      if (Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, sourcePeerId)) {
        if (!Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, canonicalTargetId)) {
          obs.knowledgeMeta[canonicalTargetId] = obs.knowledgeMeta[sourcePeerId];
        }
        delete obs.knowledgeMeta[sourcePeerId];
        redirectedCount++;
      }
      for (const km of (Object.values(obs.knowledgeMeta) as any[])) {
        if (km && typeof km === 'object' && km.fromPeerId === sourcePeerId) {
          km.fromPeerId = canonicalTargetId;
          redirectedCount++;
        }
      }
    }
    if (Array.isArray(obs._epistemicBackups)) {
      for (const b of obs._epistemicBackups) {
        if (!b || typeof b !== 'object') continue;
        if (b.peerId === sourcePeerId) {
          b.peerId = canonicalTargetId;
          redirectedCount++;
        }
        if (b.prevKnowledgeMeta && typeof b.prevKnowledgeMeta === 'object' && b.prevKnowledgeMeta.fromPeerId === sourcePeerId) {
          b.prevKnowledgeMeta.fromPeerId = canonicalTargetId;
          redirectedCount++;
        }
        if (b.prevOverride && typeof b.prevOverride === 'object') {
          if (b.prevOverride.sourcePeerId === sourcePeerId) {
            b.prevOverride.sourcePeerId = canonicalTargetId;
            redirectedCount++;
          }
          if (b.prevOverride.fromPeerId === sourcePeerId) {
            b.prevOverride.fromPeerId = canonicalTargetId;
            redirectedCount++;
          }
        }
      }
    }
    if (Array.isArray(obs._resolvedBeliefBackups)) {
      for (const b of obs._resolvedBeliefBackups) {
        if (!b || typeof b !== 'object') continue;
        if (b.peerId === sourcePeerId) {
          b.peerId = canonicalTargetId;
          redirectedCount++;
        }
        if (b.prevOverride && typeof b.prevOverride === 'object' && b.prevOverride.sourcePeerId === sourcePeerId) {
          b.prevOverride.sourcePeerId = canonicalTargetId;
          redirectedCount++;
        }
      }
    }
    if (
      obs.conflictRumors &&
      typeof obs.conflictRumors === 'object' &&
      Object.prototype.hasOwnProperty.call(obs.conflictRumors, sourcePeerId)
    ) {
      const srcList = Array.isArray(obs.conflictRumors[sourcePeerId]) ? obs.conflictRumors[sourcePeerId] : [];
      const tgtList = Array.isArray(obs.conflictRumors[canonicalTargetId]) ? obs.conflictRumors[canonicalTargetId] : [];
      const seenContent = new Set(tgtList.map(r => r?.content));
      const mergedList = [...tgtList];
      for (const r of srcList) {
        if (!r || typeof r !== 'object' || !r.content || seenContent.has(r.content)) continue;
        seenContent.add(r.content);
        mergedList.push(r);
      }
      if (mergedList.length > 0) {
        obs.conflictRumors[canonicalTargetId] = mergedList;
      }
      delete obs.conflictRumors[sourcePeerId];
      if (Object.keys(obs.conflictRumors).length === 0) {
        delete obs.conflictRumors;
      }
      redirectedCount++;
    }
  }

  // 2. Redirect threads (knownBy, involvedPeers)
  for (const thread of ledger.threads || []) {
    if (Array.isArray(thread.knownBy) && thread.knownBy.includes(sourcePeerId)) {
      thread.knownBy = dedupeStrings(thread.knownBy.map(id => (id === sourcePeerId ? canonicalTargetId : id)));
      redirectedCount++;
    }
    if (Array.isArray(thread.involvedPeers) && thread.involvedPeers.includes(sourcePeerId)) {
      thread.involvedPeers = dedupeStrings(thread.involvedPeers.map(id => (id === sourcePeerId ? canonicalTargetId : id)));
      redirectedCount++;
    }
  }
  for (const vc of ledger.voiceCorpus || []) {
    if (vc && vc.speaker === sourcePeerId) {
      vc.speaker = canonicalTargetId;
      redirectedCount++;
    }
  }

  // 3. Redirect sceneState.presentPeers & worldState.items.owner
  const presentPeers = ledger.worldState?.sceneState?.presentPeers;
  if (Array.isArray(presentPeers) && presentPeers.includes(sourcePeerId)) {
    ledger.worldState.sceneState.presentPeers = dedupeStrings(
      presentPeers.map(id => (id === sourcePeerId ? canonicalTargetId : id)),
    );
    redirectedCount++;
  }
  for (const item of ledger.worldState?.items || []) {
    if (item && item.owner === sourcePeerId) {
      item.owner = canonicalTargetId;
      redirectedCount++;
    }
    if (item && item.holder === sourcePeerId) {
      item.holder = canonicalTargetId;
      redirectedCount++;
    }
  }

  // 4. Redirect relations & merge duplicate directed edges cleanly
  // Process native (untouched) edges first so target's existing relation fields/locks take precedence.
  const untouchedEdges = [];
  const redirectedEdges = [];

  for (const rel of ledger.relations || []) {
    let touched = false;
    let nextFrom = rel.fromId;
    let nextTo = rel.toId;
    if (nextFrom === sourcePeerId) {
      nextFrom = canonicalTargetId;
      touched = true;
    }
    if (nextTo === sourcePeerId) {
      nextTo = canonicalTargetId;
      touched = true;
    }
    if (touched) redirectedCount++;

    // Drop self-loops created by merging source into target
    if (nextFrom === nextTo) continue;

    rel.fromId = nextFrom;
    rel.toId = nextTo;
    if (touched) redirectedEdges.push(rel);
    else untouchedEdges.push(rel);
  }

  const edgeMap = new Map<any, any>();
  const mergedRelations = [];

  for (const rel of [...untouchedEdges, ...redirectedEdges]) {
    const edgeKey = `${rel.fromId}->${rel.toId}`;

    if (!edgeMap.has(edgeKey)) {
      edgeMap.set(edgeKey, rel);
      mergedRelations.push(rel);
    } else {
      const primary = edgeMap.get(edgeKey);
      // Merge duplicate edge into primary without mutating userLocked or field-locked fields
      if (primary.userLocked !== true) {
        for (const f of ['label', 'surfaceAttitude', 'innerAttitude', 'emotionalArc']) {
          if (!isFieldLocked(primary, f) && !primary[f] && rel[f]) primary[f] = rel[f];
        }
        if (!isFieldLocked(primary, 'openKnots')) {
          primary.openKnots = mergeKnotsWithInertia(primary.openKnots, rel.openKnots, rel.updatedFloor ?? primary.updatedFloor);
        }
        if (!isFieldLocked(primary, 'sharedHabits')) {
          primary.sharedHabits = mergeHabits(primary.sharedHabits, rel.sharedHabits, rel.updatedFloor ?? primary.updatedFloor);
        }
        if (!isFieldLocked(primary, 'secretsWithheld')) {
          primary.secretsWithheld = dedupeStrings([...(primary.secretsWithheld || []), ...(rel.secretsWithheld || [])]);
        }
        if (!isFieldLocked(primary, 'debtsAndPromises')) {
          primary.debtsAndPromises = dedupeStrings([...(primary.debtsAndPromises || []), ...(rel.debtsAndPromises || [])]);
        }
      }
      const primaryGlobalLocks = new Set(
        (Array.isArray(primary.lockedFields) ? primary.lockedFields : [])
          .filter(k => !primary.fieldLockFloors || primary.fieldLockFloors[k] === undefined || primary.fieldLockFloors[k] === null),
      );
      const nextLockFloors = { ...(primary.fieldLockFloors || {}) };
      for (const [k, fl] of (Object.entries(rel.fieldLockFloors || {}) as [string, any][])) {
        if (!primaryGlobalLocks.has(k) && nextLockFloors[k] === undefined) {
          nextLockFloors[k] = fl;
        }
      }
      primary.lockedFields = dedupeStrings([...(primary.lockedFields || []), ...(rel.lockedFields || [])]);
      primary.fieldLockFloors = nextLockFloors;
      primary.userLocked = Boolean(primary.userLocked || rel.userLocked);
      primary.updatedFloor = Math.max(primary.updatedFloor ?? -1, rel.updatedFloor ?? -1);
      if (primary.sourceFloor == null || (rel.sourceFloor != null && rel.sourceFloor < primary.sourceFloor)) {
        primary.sourceFloor = rel.sourceFloor;
      }
    }
  }
  ledger.relations = mergedRelations;

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return { merged: true, redirectedCount };
}

export function upsertCustomTableSchema(ledger, schema) {
  if (!schema || typeof schema !== 'object' || !String(schema.tableId || '').trim()) {
    throw new Error('Custom table schema requires a non-empty tableId');
  }
  const tableId = String(schema.tableId).trim();
  if (UNSAFE_KEYS.has(tableId)) {
    throw new Error(`Unsafe custom tableId rejected: ${tableId}`);
  }
  const columns = Array.isArray(schema.columns)
    ? schema.columns
      .filter(c => c && typeof c === 'object' && String(c.key || '').trim() && !UNSAFE_KEYS.has(String(c.key).trim()))
      .map(c => ({
        key: String(c.key).trim(),
        label: c.label || String(c.key).trim(),
        type: c.type || 'string',
        required: Boolean(c.required),
      }))
    : [];
  const rawPrimaryKey = String(schema.primaryKey || columns[0]?.key || 'id').trim();
  const primaryKey = UNSAFE_KEYS.has(rawPrimaryKey) ? (columns[0]?.key || 'id') : rawPrimaryKey;

  const normalizedSchema = {
    tableId,
    name: schema.name || tableId,
    description: schema.description || '',
    primaryKey,
    columns,
    updateRule: schema.updateRule || '',
    injectInPrefix: schema.injectInPrefix !== false,
    maxRowsInPrefix: Number.isFinite(schema.maxRowsInPrefix) ? schema.maxRowsInPrefix : 60,
    createdBy: schema.createdBy || 'user',
  };

  const existing = ledger.customTables?.[tableId];
  ledger.customTables[tableId] = {
    schema: normalizedSchema,
    rows: existing && Array.isArray(existing.rows) ? existing.rows : [],
  };

  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return ledger.customTables[tableId];
}

export function deleteCustomTableSchema(ledger, tableId) {
  if (!ledger?.customTables || !Object.prototype.hasOwnProperty.call(ledger.customTables, tableId)) {
    return false;
  }
  delete ledger.customTables[tableId];
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return true;
}

export function upsertCustomTableRow(ledger, tableId, row, { sourceFloor = null, fromUser = false }: Record<string, any> = {}) {
  if (!tableId || UNSAFE_KEYS.has(tableId)) return null;
  const table = ledger?.customTables?.[tableId];
  if (!table || !row || typeof row !== 'object' || Array.isArray(row)) return null;

  const pk = table.schema.primaryKey;
  const pkVal = row[pk];
  const hasValidPk = pkVal !== undefined && pkVal !== null && String(pkVal).trim() !== '';
  if (!fromUser && !hasValidPk) {
    return null;
  }
  const existing = hasValidPk ? table.rows.find(r => r[pk] === pkVal) : null;

  if (!existing) {
    const cleanRow: Record<string, any> = {};
    for (const [k, v] of (Object.entries(row) as [string, any][])) {
      if (UNSAFE_KEYS.has(k) || ROW_META_KEYS.has(k) || v === undefined) continue;
      cleanRow[k] = deepClone(v);
    }
    const newRow = {
      ...cleanRow,
      sourceFloor: sourceFloor ?? null,
      lockedFields: Array.isArray(row.lockedFields) ? dedupeStrings(row.lockedFields) : [],
      fieldLockFloors: {},
      userLocked: fromUser ? (row.userLocked ?? true) : Boolean(row.userLocked),
    };
    table.rows.push(newRow);
    if (fromUser) ledger.staticPrefixSnapshot = null;
    ledger.updatedAt = Date.now();
    return newRow;
  }

  if (!fromUser && existing.userLocked === true) {
    return null;
  }

  const isFloorMutation = !fromUser && sourceFloor !== null && sourceFloor !== undefined && Number.isFinite(Number(sourceFloor));
  const floorNum = isFloorMutation ? Math.floor(Number(sourceFloor)) : null;

  for (const [key, val] of (Object.entries(row) as [string, any][])) {
    if (UNSAFE_KEYS.has(key) || ROW_META_KEYS.has(key) || val === undefined) continue;
    if (!fromUser && isFieldLocked(existing, key)) continue;
    const prevVal = existing[key];
    const changed = JSON.stringify(prevVal) !== JSON.stringify(val);
    // Preserve all changed fields, including rows wider than 30 columns.
    if (isFloorMutation && changed) {
      if (!Array.isArray(existing._fieldBackups)) existing._fieldBackups = [];
      const alreadyBackedUp = existing._fieldBackups.some(b => b.floor === floorNum && b.field === key);
      if (!alreadyBackedUp) {
        existing._fieldBackups.push({
          floor: floorNum,
          field: key,
          hadPrev: Object.prototype.hasOwnProperty.call(existing, key),
          prevValue: deepClone(prevVal),
        });
      }
    } else if ((fromUser || sourceFloor === null) && Array.isArray(existing._fieldBackups)) {
      // New baseline from user edit or global re-seed clears obsolete backups for this field
      existing._fieldBackups = existing._fieldBackups.filter(b => b.field !== key);
    }
    existing[key] = deepClone(val);
  }

  // Bound the rollback window by complete floors, never by individual cells.
  if (isFloorMutation && existing._fieldBackups?.length > 30) {
    const floors = new Set<number>();
    for (const backup of existing._fieldBackups) floors.add(backup.floor);
    if (floors.size > 30) {
      const oldest = [...floors].sort((a, b) => b - a)[29];
      existing._fieldBackups = existing._fieldBackups.filter(b => b.floor >= oldest);
    }
  }

  if (fromUser) {
    if (row.userLocked !== undefined) existing.userLocked = Boolean(row.userLocked);
    if (sourceFloor === null) existing.sourceFloor = null;
    ledger.staticPrefixSnapshot = null;
  } else if (existing.sourceFloor !== null && sourceFloor !== null && sourceFloor !== undefined) {
    // Keep existing global (sourceFloor === null) intact; floor-bound rows track earliest/latest floor
    existing.updatedFloor = sourceFloor;
  }

  ledger.updatedAt = Date.now();
  return existing;
}

/**
 * Records ACT-R rehearsal recall floor timestamps on matched observations without
 * invalidating `ledger.staticPrefixSnapshot` (keeps KV Prompt Cache warm).
 *
 * @param {object} ledger
 * @param {string[]} obsIds
 * @param {number} currentFloor
 * @param {number} [maxHistory=16]
 * @returns {number} Number of observations updated
 */
export function recordObservationRecalls(ledger, obsIds, currentFloor, maxHistory = 16) {
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.observations)) return 0;
  if (!Array.isArray(obsIds) || obsIds.length === 0) return 0;
  if (currentFloor === null || currentFloor === undefined || currentFloor === '' || typeof currentFloor === 'boolean') return 0;
  const numericFloor = Number(currentFloor);
  if (!Number.isFinite(numericFloor) || numericFloor < 0) return 0;

  const f = Math.floor(numericFloor);
  const cap = typeof maxHistory !== 'boolean' && Number.isFinite(Number(maxHistory)) && Number(maxHistory) > 0
    ? Math.floor(Number(maxHistory))
    : 16;
  const idSet = new Set(obsIds.filter(id => typeof id === 'string' && id.trim()));
  if (idSet.size === 0) return 0;

  let updatedCount = 0;
  for (const obs of ledger.observations) {
    if (!obs || typeof obs !== 'object' || !idSet.has(obs.id)) continue;
    obs.recallFloors = normalizeRecallFloors(
      [...(Array.isArray(obs.recallFloors) ? obs.recallFloors : []), f],
      cap,
    );
    updatedCount++;
  }
  return updatedCount;
}

function extractBigramSetForConsolidation(text) {
  const s = String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set<any>();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

function computeJaccardSets(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) {
    if (large.has(token)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Deterministic sleep-time Memory Consolidation (Mem0 / Letta style):
 * Safely folds near-duplicate, low-salience routine observations into the newer
 * observation by marking the older redundant copy `supersededBy: newer.id` and
 * `supersededFloor: newer.sourceFloor` (100% rollback-safe under truncateFromFloor),
 * while carrying over causal links (`causedBy`) and ACT-R `recallFloors`.
 * Never touches pinned, locked, non-present, high-salience, quote-bearing, or
 * epistemic-override observations.
 *
 * @param {object} ledger
 * @param {{ minSimilarity?: number, maxSalience?: number }} [options]
 * @returns {{ mergedCount: number, pairs: Array<{ fromId: string, intoId: string, similarity: number }> }}
 */
export function consolidateRedundantObservations(ledger, options: Record<string, any> = {}) {
  const result = { mergedCount: 0, pairs: [] };
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.observations) || ledger.observations.length < 2) {
    return result;
  }

  const minSimilarity = Number.isFinite(Number(options?.minSimilarity))
    ? Math.max(0.3, Math.min(0.99, Number(options.minSimilarity)))
    : 0.62;
  const maxSalience = Number.isFinite(Number(options?.maxSalience))
    ? Math.max(0, Math.min(1, Number(options.maxSalience)))
    : 0.45;

  const eligible = [];
  for (const obs of ledger.observations) {
    if (!obs || typeof obs !== 'object' || !obs.id) continue;
    if (obs.archived === true || obs.supersededBy || obs.pinned === true) continue;
    if (hasAnyLock(obs)) continue;
    if ((obs.frame || 'present') !== 'present') continue;
    if (obs.priority === 'high') continue;
    if (obs.sourceFloor === null || obs.sourceFloor === undefined) continue;
    const sal = typeof obs.salience === 'number' && Number.isFinite(obs.salience) ? obs.salience : 0.35;
    if (sal > maxSalience) continue;
    const hasVerifiedQuote = Array.isArray(obs.verifiedQuotes) && obs.verifiedQuotes.some(q => q && q.text && q.verified !== false);
    if (hasVerifiedQuote) continue;
    if (obs.beliefOverrides && Object.keys(obs.beliefOverrides).length > 0) continue;
    if (obs.conflictRumors && Object.keys(obs.conflictRumors).length > 0) continue;
    const fact = String(obs.fact || '').trim();
    if (fact.length < 6) continue;

    const knownKey = dedupeStrings(
      (Array.isArray(obs.knownBy) ? obs.knownBy : []).map(pid => resolveCanonicalPeerId(ledger, pid)),
    )
      .sort()
      .join(',');
    const groupKey = `${obs.category || 'event'}::${knownKey}`;
    eligible.push({
      obs,
      groupKey,
      grams: extractBigramSetForConsolidation(fact),
      floor: Number(obs.sourceFloor),
    });
  }

  if (eligible.length < 2) return result;

  const byGroup = new Map<any, any>();
  for (const item of eligible) {
    let list = byGroup.get(item.groupKey);
    if (!list) {
      list = [];
      byGroup.set(item.groupKey, list);
    }
    list.push(item);
  }

  for (const group of byGroup.values()) {
    if (group.length < 2) continue;
    // Sort oldest -> newest so newer duplicate absorbs older duplicate
    group.sort((a, b) => (a.floor - b.floor) || String(a.obs.id).localeCompare(String(b.obs.id)));

    for (let i = 0; i < group.length; i++) {
      const older = group[i];
      if (older.obs.supersededBy) continue;
      for (let j = group.length - 1; j > i; j--) {
        const newer = group[j];
        if (newer.obs.supersededBy) continue;
        if (newer.floor <= older.floor) continue;
        const sim = computeJaccardSets(older.grams, newer.grams);
        if (sim >= minSimilarity) {
          older.obs.supersededBy = newer.obs.id;
          older.obs.supersededFloor = newer.floor;
          newer.obs.mergedFrom = dedupeStrings([...(newer.obs.mergedFrom || []), older.obs.id]).filter(id => id !== newer.obs.id);
          if (Array.isArray(older.obs.causedBy) && older.obs.causedBy.length > 0) {
            newer.obs.causedBy = dedupeStrings([...(newer.obs.causedBy || []), ...older.obs.causedBy]).filter(id => id !== newer.obs.id);
          }
          if (Array.isArray(older.obs.recallFloors) && older.obs.recallFloors.length > 0) {
            newer.obs.recallFloors = normalizeRecallFloors([
              ...(Array.isArray(newer.obs.recallFloors) ? newer.obs.recallFloors : []),
              ...older.obs.recallFloors,
            ]);
          }
          result.mergedCount++;
          result.pairs.push({
            fromId: older.obs.id,
            intoId: newer.obs.id,
            similarity: Number(sim.toFixed(3)),
          });
          break;
        }
      }
    }
  }

  if (result.mergedCount > 0) {
    ledger.updatedAt = Date.now();
  }
  return result;
}

/**
 * Deletes a single quote entry from an observation's `verifiedQuotes` array (e.g. removing
 * a cliché/八股 line from a character's voice corpus), locks `verifiedQuotes` on that
 * observation so subsequent non-user updates won't resurrect it, and invalidates staticPrefixSnapshot.
 *
 * @param {object} ledger
 * @param {string} obsId
 * @param {{ quoteIndex?: number, quoteText?: string }} [target]
 * @returns {{ deleted: boolean, removedQuote: object|null }}
 */
export function deleteObservationQuote(ledger, obsId, target: Record<string, any> = {}) {
  if (!ledger || typeof ledger !== 'object') {
    return { deleted: false, removedQuote: null };
  }
  // Support deleting from dedicated ledger.voiceCorpus (hybrid voice-corpus entries)
  const voiceId = target?.voiceId || (typeof obsId === 'string' && obsId.startsWith('vc_') ? obsId : '');
  if (voiceId && Array.isArray(ledger.voiceCorpus)) {
    const vIdx = ledger.voiceCorpus.findIndex(v => v && v.id === voiceId);
    if (vIdx >= 0) {
      const [removed] = ledger.voiceCorpus.splice(vIdx, 1);
      ledger.staticPrefixSnapshot = null;
      ledger.updatedAt = Date.now();
      return { deleted: true, removedQuote: removed };
    }
  }
  if (!Array.isArray(ledger.observations) || !obsId) {
    return { deleted: false, removedQuote: null };
  }
  const obs = ledger.observations.find(o => o && o.id === obsId);
  if (!obs || !Array.isArray(obs.verifiedQuotes) || obs.verifiedQuotes.length === 0) {
    return { deleted: false, removedQuote: null };
  }

  let idx = -1;
  const rawIndex = target?.quoteIndex;
  if (rawIndex !== undefined && rawIndex !== null && rawIndex !== '' && typeof rawIndex !== 'boolean') {
    const parsedIdx = Number(rawIndex);
    if (Number.isInteger(parsedIdx) && parsedIdx >= 0 && parsedIdx < obs.verifiedQuotes.length) {
      idx = parsedIdx;
    }
  }
  if (idx < 0 && typeof target?.quoteText === 'string' && target.quoteText.trim()) {
    const want = target.quoteText.trim();
    idx = obs.verifiedQuotes.findIndex(q => q && String(q.text || '').trim() === want);
  }
  if (idx < 0) {
    return { deleted: false, removedQuote: null };
  }

  const [removedQuote] = obs.verifiedQuotes.splice(idx, 1);
  if (!Array.isArray(obs.lockedFields)) obs.lockedFields = [];
  if (!obs.lockedFields.includes('verifiedQuotes')) {
    obs.lockedFields.push('verifiedQuotes');
  }
  if (!obs.fieldLockFloors || typeof obs.fieldLockFloors !== 'object') {
    obs.fieldLockFloors = {};
  }
  obs.fieldLockFloors.verifiedQuotes = null;
  ledger.staticPrefixSnapshot = null;
  ledger.updatedAt = Date.now();
  return { deleted: true, removedQuote: removedQuote || null };
}

/**
 * 0ms deterministic ledger health diagnostics & safe auto-repair.
 * Repairs dangling mergedInto pointers, broken supersededBy links, missing relation IDs,
 * orphan embeddingIndex vectors, out-of-range lastReflectorFloor, and missing sagas array.
 */
export function diagnoseAndRepairLedger(ledger) {
  if (!ledger || typeof ledger !== 'object') {
    return { ok: false, repairedCount: 0, repairs: [], warnings: ['无有效账本对象'] };
  }
  const repairs = [];
  const warnings = [];

  if (!Array.isArray(ledger.observations)) ledger.observations = [];
  if (!Array.isArray(ledger.epochs)) ledger.epochs = [];
  if (!Array.isArray(ledger.sagas)) ledger.sagas = [];
  if (!Array.isArray(ledger.voiceCorpus)) ledger.voiceCorpus = [];
  if (!Array.isArray(ledger.pendingVoiceQuotes)) ledger.pendingVoiceQuotes = [];
  if (!Array.isArray(ledger.relations)) ledger.relations = [];
  if (!Array.isArray(ledger.threads)) ledger.threads = [];
  if (!ledger.peers || typeof ledger.peers !== 'object') ledger.peers = {};

  // 1. Dangling mergedInto pointers & duplicate active peer names
  const activeByName = new Map<any, any>();
  let fixedMerged = 0;
  for (const [pid, peer] of (Object.entries(ledger.peers) as [string, any][])) {
    if (!peer || typeof peer !== 'object') continue;
    if (peer.status === 'merged' && peer.mergedInto) {
      if (!ledger.peers[peer.mergedInto] || peer.mergedInto === pid) {
        peer.status = 'active';
        peer.mergedInto = null;
        fixedMerged++;
      }
    } else if (peer.status !== 'merged' && peer.name) {
      const k = String(peer.name).trim().toLowerCase();
      if (k) {
        if (!activeByName.has(k)) activeByName.set(k, []);
        activeByName.get(k).push(pid);
      }
    }
  }
  if (fixedMerged > 0) repairs.push(`修复 ${fixedMerged} 条悬空合并指向 (mergedInto)`);
  for (const [name, ids] of activeByName.entries()) {
    if (ids.length > 1) warnings.push(`发现重复同名活跃角色「${name}」(${ids.join(', ')})，可在人物页点「🔀 合并」`);
  }

  // 2. Broken supersededBy references on observations
  const obsIds = new Set(ledger.observations.map(o => o?.id).filter(Boolean));
  let fixedSuperseded = 0;
  for (const obs of ledger.observations) {
    if (obs && obs.supersededBy && !/^floor_\d+$/.test(String(obs.supersededBy)) && !obsIds.has(obs.supersededBy)) {
      delete obs.supersededBy;
      delete obs.supersededFloor;
      fixedSuperseded++;
    }
  }
  if (fixedSuperseded > 0) repairs.push(`修复 ${fixedSuperseded} 条断链 supersededBy 标记`);

  // 3. Relations missing IDs
  let fixedRelIds = 0;
  for (const rel of ledger.relations) {
    if (rel && typeof rel === 'object' && !rel.id) {
      rel.id = generateShortUid('rel');
      fixedRelIds++;
    }
  }
  if (fixedRelIds > 0) repairs.push(`为 ${fixedRelIds} 条手动关系补全唯一 ID`);

  // 4. Orphan embeddingIndex entries
  if (ledger.embeddingIndex && typeof ledger.embeddingIndex === 'object') {
    const validIds = new Set(obsIds);
    for (const ep of ledger.epochs) if (ep?.id) validIds.add(ep.id);
    for (const th of ledger.threads) if (th?.id) validIds.add(th.id);
    let prunedVecs = 0;
    for (const k of Object.keys(ledger.embeddingIndex)) {
      if (k !== '_meta' && !validIds.has(k)) {
        delete ledger.embeddingIndex[k];
        prunedVecs++;
      }
    }
    if (prunedVecs > 0) repairs.push(`清理 ${prunedVecs} 条孤儿向量缓存`);
  }

  // 5. Out-of-range lastReflectorFloor
  const maxFloor = Number.isFinite(ledger.lastArchivedFloor) ? ledger.lastArchivedFloor : -1;
  if (Number.isFinite(ledger.lastReflectorFloor) && ledger.lastReflectorFloor > maxFloor) {
    ledger.lastReflectorFloor = maxFloor;
    repairs.push(`修正越界反思水位线 lastReflectorFloor → #${maxFloor}楼`);
  }

  // 6. Deduplicate duplicate threads (exact normalized title or Dice >= 0.78)
  if (ledger.threads.length > 1) {
    const kept = [];
    let mergedThreads = 0;
    for (const th of ledger.threads) {
      if (!th || typeof th !== 'object') continue;
      const dup = kept.find(k =>
        (k.id && th.id && k.id === th.id) ||
        threadTitleSimilarity(k.title, th.title) >= 0.78
      );
      if (!dup) {
        kept.push(th);
        continue;
      }
      mergedThreads++;
      // If either copy is closed, preserve closed status so resolved events don't stay zombie-open
      const dupClosed = dup.status === 'resolved' || dup.status === 'dropped';
      const thClosed = th.status === 'resolved' || th.status === 'dropped';
      if (!dupClosed && thClosed && !dup.userLocked) {
        dup.status = th.status;
        if (th.resolvedFloor !== undefined) dup.resolvedFloor = th.resolvedFloor;
      }
      if (th.detail && (!dup.detail || String(th.detail).length > String(dup.detail).length)) {
        dup.detail = th.detail;
      }
      dup.involvedPeers = dedupeStrings([...(dup.involvedPeers || []), ...(th.involvedPeers || [])]);
      dup.knownBy = dedupeStrings([...(dup.knownBy || []), ...(th.knownBy || [])]);
      dup.triggerCues = dedupeStrings([...(dup.triggerCues || []), ...(th.triggerCues || [])]);
      if (Number.isFinite(th.createdFloor) && (!Number.isFinite(dup.createdFloor) || th.createdFloor < dup.createdFloor)) {
        dup.createdFloor = th.createdFloor;
      }
      if (Number.isFinite(th.updatedFloor) && (!Number.isFinite(dup.updatedFloor) || th.updatedFloor > dup.updatedFloor)) {
        dup.updatedFloor = th.updatedFloor;
      }
    }
    if (mergedThreads > 0) {
      ledger.threads = kept;
      repairs.push(`合并去重 ${mergedThreads} 条重复事件线程`);
    }
  }

  if (repairs.length > 0) {
    ledger.staticPrefixSnapshot = null;
    ledger.updatedAt = Date.now();
  }
  return { ok: true, repairedCount: repairs.length, repairs, warnings };
}
