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
  if (val && typeof val === 'object') return (Object.values(val) as any[]);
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
export function runConsistencyLinter(params: Record<string, any> = {}) {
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
  const presentSet = new Set<any>();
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
  const peerIdByNameLower = new Map<any, any>();
  for (const [key, peer] of (Object.entries(peersMap) as [string, any][])) {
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
        message: `状态提示：[${displayName}]已故，仅存在于他人的追忆、对话或遗物提及之中`,
        entityIds: [pid],
      });
    }
  }

  // Check 2: location_mismatch (severity: high)
  const sceneLocation = typeof sceneState.location === 'string' ? sceneState.location.trim() : '';
  if (sceneLocation && textLower) {
    const sceneLocLower = sceneLocation.toLowerCase();
    const locNameById = new Map<any, any>();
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
          message: `位置提示：[${displayName}]当前身处「${peerLocName}」（不在当前场景「${sceneLocation}」）`,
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
          message: `物品状态：「${itemName}」现已「${statusStr}」，当前无法直接取用`,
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
        message: `物品归属：「${itemName}」现由不在当前场景的「${holderDisplayName}」保管`,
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
  const seen = new Set<any>();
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

const DECEASED_MEMORY_CTX_RE = /回忆|追忆|想起|提及|遗物|墓|灵堂|牌位|祭|忌日|当年|生前|曾说过|梦里|梦见|幻觉|幽灵|鬼魂/;
const ITEM_REPAIR_CTX_RE = /修补|修复|寻回|找回|重铸|遗失|已经毁|早就毁|碎了|坏了|不在手上|不在身/;

/**
 * Post-Generation 0ms Drift Alert (UI-only, NEVER injected into LLM prompt -> 0% Pink Elephant).
 * Scans a freshly generated AI reply before archiving so the user can swipe/edit immediately
 * if the main model hallucinated a deceased peer acting alive or used a destroyed item as intact.
 *
 * @param {{ ledger?: object, replyText?: string, currentFloor?: number }} params
 * @returns {Array<{ kind: string, severity: 'high'|'medium', message: string, entityIds: string[] }>}
 */
export function lintGeneratedReply({ ledger = {}, replyText = '' }: Record<string, any> = {}) {
  const text = String(replyText || '').trim();
  if (!text || !ledger || typeof ledger !== 'object') return [];
  const textLower = text.toLowerCase();
  const peersMap = ledger.peers && typeof ledger.peers === 'object' ? ledger.peers : {};
  const worldState = ledger.worldState && typeof ledger.worldState === 'object' ? ledger.worldState : {};
  const alerts = [];

  // 1. Deceased peer speaking or taking direct live action in the reply
  for (const [key, peer] of (Object.entries(peersMap) as [string, any][])) {
    if (!peer || typeof peer !== 'object' || peer.status !== 'deceased') continue;
    const pid = peer.id || key;
    const displayName = String(peer.name || '').trim();
    const names = [displayName, ...(Array.isArray(peer.aliases) ? peer.aliases : [])]
      .map(n => String(n || '').trim())
      .filter(n => n.length >= 2);
    for (const name of names) {
      if (!textLower.includes(name.toLowerCase())) continue;
      // Check if the name is followed closely by live speech/action verbs without local memory/flashback framing
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const liveActionRe = new RegExp(`${escaped}[^。！？\\n]{0,14}(?:说道|开口|笑道|冷笑|皱眉|走上前|伸手|点头|摇头|轻声道|喝道|问道|答道|看着你|看向|递过|：“|：「)`);
      const m = liveActionRe.exec(text);
      if (m) {
        const localWin = text.slice(Math.max(0, m.index - 45), Math.min(text.length, m.index + m[0].length + 45));
        if (!DECEASED_MEMORY_CTX_RE.test(localWin)) {
          alerts.push({
            kind: 'post_deceased_alive',
            severity: 'high',
            message: `疑似吃设定：已故角色「${displayName || name}」在刚生成的正文中直接出场说话/行动（建议检查或重摇）`,
            entityIds: [pid],
          });
          break;
        }
      }
    }
  }

  // 2. Destroyed / lost item used directly as intact in the reply
  for (const item of toArray(worldState.items)) {
    if (!item || typeof item !== 'object') continue;
    const itemName = String(item.name || '').trim();
    const statusStr = String(item.status || '').trim();
    if (itemName.length < 2 || !statusStr || !BROKEN_ITEM_STATUS_RE.test(statusStr)) continue;
    if (!textLower.includes(itemName.toLowerCase())) continue;
    const escaped = itemName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const useItemRe = new RegExp(`(?:取出|拿出|递出|拔出|握紧|戴上|举起|亮出|掏出)[^。！？\\n]{0,8}${escaped}|${escaped}[^。！？\\n]{0,10}(?:完好无损|递给你|塞进|握在手)`);
    const m = useItemRe.exec(text);
    if (m) {
      const localWin = text.slice(Math.max(0, m.index - 45), Math.min(text.length, m.index + m[0].length + 45));
      if (!ITEM_REPAIR_CTX_RE.test(localWin)) {
        alerts.push({
          kind: 'post_broken_item_used',
          severity: 'medium',
          message: `疑似吃设定：已「${statusStr}」的物品「${itemName}」在正文中被直接取用（建议检查或重摇）`,
          entityIds: [item.id || itemName],
        });
      }
    }
  }

  return alerts.slice(0, 3);
}
