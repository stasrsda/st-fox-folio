/**
 * ArcLedger v2.6 Deterministic Zero-Latency Consistency Linter (防吃设定巡检器)
 *
 * Pure Vanilla ES Module (zero LLM calls, zero third-party dependencies, <2ms typical).
 * Emits high-precision consistency warnings strictly into volatile @D1 (<arc_ledger_dynamic>)
 * without ever mutating the frozen static prefix (<arc_ledger_static>).
 */

const BROKEN_ITEM_STATUS_RE = /destroyed|lost|broken|已毁|遗失|损毁|烧毁/i;
const SEVERITY_RANK = Object.freeze({ high: 0, medium: 1 });
const OVERDUE_PROMISE_MIN_FLOORS = 15;

function resolveCanonicalPeerId(peers, rawPeerId) {
  if (typeof rawPeerId !== 'string') return '';
  const trimmed = rawPeerId.trim();
  if (!trimmed) return '';
  if (trimmed === 'user') return 'user';
  if (!peers || typeof peers !== 'object') return trimmed;
  let cur = trimmed;
  const visited = new Set();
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

function mentionsNameOrAlias(textLower, entity) {
  if (!textLower || !entity || typeof entity !== 'object') return false;
  const name = typeof entity.name === 'string' ? entity.name.trim() : '';
  if (name.length >= 2 && textLower.includes(name.toLowerCase())) {
    return true;
  }
  if (Array.isArray(entity.aliases)) {
    for (const rawAlias of entity.aliases) {
      if (typeof rawAlias !== 'string') continue;
      const alias = rawAlias.trim();
      if (alias.length >= 2 && textLower.includes(alias.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

function toArray(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === 'object') return Object.values(val);
  return [];
}

/**
 * Runs deterministic consistency checks on the current turn against ledger state.
 *
 * @param {object} [params]
 * @param {object} [params.ledger]
 * @param {string} [params.latestUserText]
 * @param {number} [params.currentFloor]
 * @param {number} [params.maxWarnings=3]
 * @returns {Array<{ kind: 'deceased_mention'|'location_mismatch'|'item_holder_conflict'|'overdue_promise', severity: 'high'|'medium', message: string, entityIds: string[] }>}
 */
export function runConsistencyLinter(params = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  const {
    ledger = {},
    latestUserText = '',
    currentFloor,
    maxWarnings = 3,
  } = safeParams;
  const safeMax = Number.isFinite(Number(maxWarnings)) ? Math.floor(Number(maxWarnings)) : 3;
  if (safeMax <= 0) return [];
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return [];

  const peersMap = ledger.peers && typeof ledger.peers === 'object' && !Array.isArray(ledger.peers)
    ? ledger.peers
    : {};
  const worldState = ledger.worldState && typeof ledger.worldState === 'object' ? ledger.worldState : {};
  const sceneState = worldState.sceneState && typeof worldState.sceneState === 'object' ? worldState.sceneState : {};

  // Build canonical present peer set (exclude 'user' so solo scenes don't trigger off-scene NPC alerts)
  const presentSet = new Set();
  if (Array.isArray(sceneState.presentPeers)) {
    for (const rawPid of sceneState.presentPeers) {
      const canonical = resolveCanonicalPeerId(peersMap, rawPid);
      if (canonical && canonical !== 'user') presentSet.add(canonical);
    }
  }

  const textLower = typeof latestUserText === 'string'
    ? latestUserText.toLowerCase()
    : (latestUserText == null ? '' : String(latestUserText).toLowerCase());

  // Collect non-merged peers once and build name/alias -> canonical id lookup for item holders
  const activePeers = [];
  const peerIdByNameLower = new Map();
  for (const [key, peer] of Object.entries(peersMap)) {
    if (!peer || typeof peer !== 'object' || peer.status === 'merged') continue;
    const pid = (typeof peer.id === 'string' && peer.id.trim()) ? peer.id.trim() : key;
    activePeers.push({ pid, peer });
    const nameStr = typeof peer.name === 'string' ? peer.name.trim() : '';
    if (nameStr) {
      peerIdByNameLower.set(nameStr.toLowerCase(), pid);
    }
    if (Array.isArray(peer.aliases)) {
      for (const rawAlias of peer.aliases) {
        if (typeof rawAlias !== 'string') continue;
        const alias = rawAlias.trim();
        if (alias && !peerIdByNameLower.has(alias.toLowerCase())) {
          peerIdByNameLower.set(alias.toLowerCase(), pid);
        }
      }
    }
  }

  const warnings = [];

  // Check 1: deceased_mention (severity: high)
  for (const { pid, peer } of activePeers) {
    if (peer.status !== 'deceased') continue;
    if (presentSet.has(pid) || (textLower && mentionsNameOrAlias(textLower, peer))) {
      const displayName = (typeof peer.name === 'string' && peer.name.trim()) ? peer.name.trim() : pid;
      warnings.push({
        kind: 'deceased_mention',
        severity: 'high',
        message: `⚠️ 设定校验：[${displayName}]已处于「已故」状态，请勿直接作为活人现身互动（除非明确为回忆/幻觉/灵异场景）`,
        entityIds: [pid],
      });
    }
  }

  // Check 2: location_mismatch (severity: high)
  const sceneLocation = typeof sceneState.location === 'string' ? sceneState.location.trim() : '';
  if (sceneLocation && textLower) {
    const sceneLocLower = sceneLocation.toLowerCase();
    const locNameById = new Map();
    for (const loc of toArray(worldState.locations)) {
      if (!loc || typeof loc !== 'object') continue;
      const locId = typeof loc.id === 'string' ? loc.id.trim() : '';
      const locName = typeof loc.name === 'string' ? loc.name.trim() : '';
      if (locId && locName) {
        locNameById.set(locId, locName);
      }
    }

    for (const { pid, peer } of activePeers) {
      if (peer.status === 'deceased') continue;
      if (presentSet.has(pid)) continue;
      const rawLocId = typeof peer.currentLocationId === 'string' ? peer.currentLocationId.trim() : '';
      if (!rawLocId) continue;

      const peerLocName = locNameById.get(rawLocId) || rawLocId;
      const peerLocLower = peerLocName.toLowerCase();
      if (
        peerLocLower !== sceneLocLower &&
        !peerLocLower.includes(sceneLocLower) &&
        !sceneLocLower.includes(peerLocLower) &&
        mentionsNameOrAlias(textLower, peer)
      ) {
        const displayName = (typeof peer.name === 'string' && peer.name.trim()) ? peer.name.trim() : pid;
        warnings.push({
          kind: 'location_mismatch',
          severity: 'high',
          message: `⚠️ 位置校验：[${displayName}]当前记录位于「${peerLocName}」（与当前场景「${sceneLocation}」不同），若需同场请先描写赶到或远程传讯`,
          entityIds: [pid],
        });
      }
    }
  }

  // Check 3: item_holder_conflict (severity: medium)
  if (textLower) {
    for (const item of toArray(worldState.items)) {
      if (!item || typeof item !== 'object') continue;
      const itemName = typeof item.name === 'string' ? item.name.trim() : '';
      if (!itemName || !mentionsNameOrAlias(textLower, item)) continue;
      const itemId = (typeof item.id === 'string' && item.id.trim()) ? item.id.trim() : itemName;

      const statusStr = typeof item.status === 'string' ? item.status.trim() : '';
      if (statusStr && BROKEN_ITEM_STATUS_RE.test(statusStr)) {
        warnings.push({
          kind: 'item_holder_conflict',
          severity: 'medium',
          message: `⚠️ 物品校验：「${itemName}」当前状态为「${statusStr}」，请勿按完好/在手状态使用`,
          entityIds: [itemId],
        });
        continue;
      }

      const rawHolder = String(item.holder || item.owner || '').trim();
      if (!rawHolder) continue;
      if (rawHolder.toLowerCase() === 'user') continue;

      let holderCanonicalId = resolveCanonicalPeerId(peersMap, rawHolder);
      if (!Object.prototype.hasOwnProperty.call(peersMap, holderCanonicalId)) {
        const byName = peerIdByNameLower.get(rawHolder.toLowerCase());
        if (byName) holderCanonicalId = byName;
      }
      if (holderCanonicalId === 'user' || presentSet.has(holderCanonicalId)) continue;

      const holderDisplayName =
        (Object.prototype.hasOwnProperty.call(peersMap, holderCanonicalId) && peersMap[holderCanonicalId]?.name) || rawHolder;
      warnings.push({
        kind: 'item_holder_conflict',
        severity: 'medium',
        message: `⚠️ 物品校验：「${itemName}」当前归属「${holderDisplayName}」（不在当前场景），请勿凭空出现在现场手中`,
        entityIds: [itemId],
      });
    }
  }

  // Check 4: overdue_promise (severity: medium)
  if (presentSet.size > 0 && Array.isArray(ledger.threads)) {
    const hasValidCurrentFloor =
      currentFloor != null && currentFloor !== '' && Number.isFinite(Number(currentFloor));
    const fallbackArchived =
      ledger.lastArchivedFloor != null && ledger.lastArchivedFloor !== '' && Number.isFinite(Number(ledger.lastArchivedFloor))
        ? Math.floor(Number(ledger.lastArchivedFloor))
        : 0;
    const floorNow = hasValidCurrentFloor ? Math.floor(Number(currentFloor)) : fallbackArchived + 1;

    for (const th of ledger.threads) {
      if (!th || typeof th !== 'object') continue;
      if (th.status !== 'open' && th.status !== 'armed') continue;
      if (th.type !== 'promise' && th.kind !== 'promise') continue;
      const involved = Array.isArray(th.involvedPeers) ? th.involvedPeers : [];
      if (!involved.some(pid => presentSet.has(resolveCanonicalPeerId(peersMap, pid)))) continue;

      const rawOrigin = th.sourceFloor ?? th.createdFloor;
      if (rawOrigin == null || rawOrigin === '' || !Number.isFinite(Number(rawOrigin))) continue;
      const originFloor = Math.floor(Number(rawOrigin));
      if (floorNow - originFloor >= OVERDUE_PROMISE_MIN_FLOORS) {
        const label = th.title || th.detail || th.context || th.id || '未命名约定';
        const threadId = (typeof th.id === 'string' && th.id.trim()) ? th.id.trim() : String(label);
        warnings.push({
          kind: 'overdue_promise',
          severity: 'medium',
          message: `⚠️ 约定提醒：在场角色仍有未兑现约定「${label}」（始于#${originFloor}楼）`,
          entityIds: [threadId],
        });
      }
    }
  }

  if (warnings.length === 0) return [];

  // Sort by severity (high before medium), preserving discovery order within same severity
  warnings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));

  // Deduplicate by kind + entityIds and slice to maxWarnings
  const seen = new Set();
  const deduped = [];
  for (const w of warnings) {
    const key = `${w.kind}::${w.entityIds.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(w);
    if (deduped.length >= safeMax) break;
  }
  return deduped;
}
