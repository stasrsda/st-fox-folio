/**
 * FoxFolio Unified Scene Epistemic Policy (轻量统一认知权限判定)
 *
 * Single source of truth for shared-scene visibility authorization across:
 *   - `src/compiler.ts` (@D0 static prefix, @D1 post-checkpoint delta, Mode 1 briefing, selectRawFloorExcerpts)
 *   - `src/read-tools.ts` (search_ledger, causalIndex, read_raw_floors)
 *   - `src/subagent-runner.ts` (single-shot fallback catalog, verifySubagentItems)
 *
 * Semantics (R1 strict shared-view isolation):
 *   - `frame === 'ooc'` or `visibility === 'inner_only'` -> always denied for main-model / shared reads.
 *   - `visibility === 'private_to_subset'`:
 *       - Empty `knownBy` -> denied by default (fail-closed).
 *       - When one or more non-user NPCs are present in the scene -> requires STRICT INTERSECTION:
 *         EVERY present non-user NPC must be in `knownBy`.
 *       - When no non-user NPC is present (solo user scene) -> allowed iff `'user'` is in `knownBy`.
 *   - Public / `spoken` / `witnessed` records -> allowed (downstream dramatic-irony / beliefOverrides still apply).
 */

export function resolveCanonicalPeerIdForPolicy(ledger: Record<string, any>, rawPeerId: unknown): string {
  if (typeof rawPeerId !== 'string') return '';
  const trimmed = rawPeerId.trim();
  if (!trimmed) return '';
  if (trimmed === 'user') return 'user';

  const peers = ledger?.peers || {};
  let candidateId = trimmed;
  if (!Object.prototype.hasOwnProperty.call(peers, candidateId)) {
    const byName = (Object.values(peers) as any[]).find(
      p =>
        p &&
        p.status !== 'merged' &&
        (p.name === trimmed || (Array.isArray(p.aliases) && p.aliases.includes(trimmed))),
    );
    if (!byName) return trimmed;
    candidateId = byName.id;
  }

  let cur = candidateId;
  const visited = new Set<string>();
  while (peers[cur]?.status === 'merged' && peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = peers[cur].mergedInto;
  }
  return cur;
}

export function resolvePresentNpcIds(
  ledger: Record<string, any>,
  presentPeersOverride?: any[],
): string[] {
  const rawList = Array.isArray(presentPeersOverride)
    ? presentPeersOverride
    : (Array.isArray(ledger?.worldState?.sceneState?.presentPeers)
      ? ledger.worldState.sceneState.presentPeers
      : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const pid = resolveCanonicalPeerIdForPolicy(ledger, raw);
    if (!pid || pid === 'user' || seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
  }
  return out;
}

export function isKnownByAuthorizedForScene(
  ledger: Record<string, any>,
  knownBy: unknown,
  options: { presentPeers?: any[] } = {},
): boolean {
  if (!Array.isArray(knownBy) || knownBy.length === 0) return false;
  const knownSet = new Set<string>();
  for (const raw of knownBy) {
    const pid = resolveCanonicalPeerIdForPolicy(ledger, raw);
    if (pid) knownSet.add(pid);
  }
  if (knownSet.size === 0) return false;

  const presentNpcIds = resolvePresentNpcIds(ledger, options?.presentPeers);
  if (presentNpcIds.length > 0) {
    return presentNpcIds.every(pid => knownSet.has(pid));
  }
  return knownSet.has('user');
}

export function isRecordAuthorizedForCurrentScene(
  ledger: Record<string, any>,
  rec: any,
  options: { presentPeers?: any[] } = {},
): boolean {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.frame === 'ooc') return false;
  if (rec.visibility === 'inner_only') return false;
  if (rec.visibility === 'private_to_subset') {
    return isKnownByAuthorizedForScene(ledger, rec.knownBy, options);
  }
  return true;
}

export function isFloorAuthorizedForCurrentScene(
  ledger: Record<string, any>,
  floorObservations: any[],
  options: { presentPeers?: any[] } = {},
): boolean {
  if (!Array.isArray(floorObservations) || floorObservations.length === 0) return true;
  for (const obs of floorObservations) {
    if (!obs || typeof obs !== 'object') continue;
    if (!isRecordAuthorizedForCurrentScene(ledger, obs, options)) {
      return false;
    }
  }
  return true;
}

/**
 * Collects ALL observations belonging to the target floor(s) for raw-floor visibility authorization.
 * Intentionally INCLUDES superseded, archived, and `ooc` observations: superseding or archiving
 * a fact never decrypts or erases restricted text that still exists on the raw chat floor.
 */
export function collectFloorObservationsForVisibility(
  ledger: Record<string, any>,
  options: { floorSet?: Set<number> | Map<number, any>; minFloor?: number; maxFloor?: number } = {},
): Map<number, any[]> {
  const byFloor = new Map<number, any[]>();
  const obsList = Array.isArray(ledger?.observations) ? ledger.observations : [];
  const floorSet = options?.floorSet || null;
  const minFloor = Number.isFinite(options?.minFloor) ? Math.floor(Number(options.minFloor)) : null;
  const maxFloor = Number.isFinite(options?.maxFloor) ? Math.floor(Number(options.maxFloor)) : null;

  for (const obs of obsList) {
    if (!obs || typeof obs !== 'object' || !Number.isInteger(obs.sourceFloor)) continue;
    const f = obs.sourceFloor;
    if (floorSet && !floorSet.has(f)) continue;
    if (minFloor !== null && f < minFloor) continue;
    if (maxFloor !== null && f > maxFloor) continue;
    let list = byFloor.get(f);
    if (!list) {
      list = [];
      byFloor.set(f, list);
    }
    list.push(obs);
  }
  return byFloor;
}
