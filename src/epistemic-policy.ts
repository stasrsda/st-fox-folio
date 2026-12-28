/**
 * FoxFolio Unified Scene & Per-Peer Epistemic Policy (v3.2 统一认知权限与知识投影模块)
 *
 * Single source of truth for:
 *   - Shared-scene visibility authorization (`isRecordAuthorizedForCurrentScene`, `isFloorAuthorizedForCurrentScene`)
 *   - Per-peer visibility & special-ability authorization (`canPeerReadRecord`)
 *   - Whitelist per-peer observation projection (`projectObservationForPeer`) — strips all other peers'
 *     `knowledgeMeta`, `beliefOverrides`, `conflictRumors`, and internal `_epistemicBackups` / `_resolvedBeliefBackups`
 *   - Macro world-fact visibility filtering (`isCanonicalOverrideVisibleToPeer`, `isEpochVisibleToPeer`)
 *   - Per-peer epistemic activity floor (`getPeerEpistemicActivityFloor`) for delayed-discovery reflection triggers
 *
 * Core Invariants:
 *   - `frame === 'ooc'` is NEVER authorized (even for `omniscience`).
 *   - `knowledgeScope === 'scene_witnessed' | 'subset_private'` or `visibility === 'private_to_subset'`
 *     is NOT worldwide public; unauthorized peers cannot read it.
 *   - Special abilities (`epistemicTraits`) are OFF by default, NEVER expand shared multi-NPC scene context,
 *     and `telepathy_link` is strictly 1-hop (non-recursive).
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

function buildCanonicalKnownSet(ledger: Record<string, any>, knownBy: unknown): Set<string> {
  const knownSet = new Set<string>();
  if (!Array.isArray(knownBy)) return knownSet;
  for (const raw of knownBy) {
    const pid = resolveCanonicalPeerIdForPolicy(ledger, raw);
    if (pid) knownSet.add(pid);
  }
  return knownSet;
}

/**
 * Checks whether a single peer's enabled `epistemicTraits` authorize reading `rec`.
 * Strict guarantees:
 *   - `ooc` is NEVER authorized.
 *   - `telepathy_link` is strictly 1-hop direct (NO recursive A->B->C propagation).
 *   - `mind_reading` requires the inner_only owner to be in `presentPeers` unless `scope === 'all'`.
 */
export function isAuthorizedByPeerSpecialAbility(
  ledger: Record<string, any>,
  peerId: string,
  rec: any,
  options: { presentPeers?: any[] } = {},
): boolean {
  if (!rec || typeof rec !== 'object' || rec.frame === 'ooc') return false;
  const canonicalPeer = resolveCanonicalPeerIdForPolicy(ledger, peerId);
  if (!canonicalPeer || canonicalPeer === 'user') return false;
  const peer = ledger?.peers?.[canonicalPeer];
  const traits = Array.isArray(peer?.epistemicTraits) ? peer.epistemicTraits : [];
  if (traits.length === 0) return false;

  const knownSet = buildCanonicalKnownSet(ledger, rec.knownBy);
  const presentIds = new Set(resolvePresentNpcIds(ledger, options?.presentPeers));

  for (const tr of traits) {
    if (!tr || typeof tr !== 'object' || tr.enabled !== true) continue;

    if (tr.type === 'omniscience') {
      return true;
    }

    if (tr.type === 'mind_reading' && rec.visibility === 'inner_only') {
      if (tr.scope === 'all') return true;
      // Default scope 'present_scene': target owner must be present alongside the mind reader
      if (!presentIds.has(canonicalPeer)) continue;
      for (const ownerId of knownSet) {
        if (ownerId !== canonicalPeer && (ownerId === 'user' || presentIds.has(ownerId))) {
          return true;
        }
      }
    }

    if (tr.type === 'telepathy_link') {
      // Strictly 1-hop: only direct linkedPeerIds who directly possess the record in knownBy (NO recursion)
      const linked = Array.isArray(tr.linkedPeerIds) ? tr.linkedPeerIds : [];
      for (const rawLink of linked) {
        const lid = resolveCanonicalPeerIdForPolicy(ledger, rawLink);
        if (lid && lid !== canonicalPeer && knownSet.has(lid)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Determines whether a specific peer is authorized to know/read `rec`.
 */
export function canPeerReadRecord(
  ledger: Record<string, any>,
  peerId: string,
  rec: any,
  options: { presentPeers?: any[]; allowSpecialAbilities?: boolean } = {},
): boolean {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.frame === 'ooc') return false;
  const canonicalPeer = resolveCanonicalPeerIdForPolicy(ledger, peerId);
  if (!canonicalPeer) return false;

  const knownSet = buildCanonicalKnownSet(ledger, rec.knownBy);

  if (rec.visibility === 'inner_only' || rec.knowledgeScope === 'inner_only') {
    if (knownSet.size === 1 && knownSet.has(canonicalPeer)) return true;
    if (options.allowSpecialAbilities === true) {
      return isAuthorizedByPeerSpecialAbility(ledger, canonicalPeer, rec, options);
    }
    return false;
  }

  if (rec.knowledgeScope === 'public_world' && rec.visibility !== 'private_to_subset') {
    return true;
  }

  if (knownSet.has(canonicalPeer)) {
    return true;
  }

  if (options.allowSpecialAbilities === true) {
    return isAuthorizedByPeerSpecialAbility(ledger, canonicalPeer, rec, options);
  }
  return false;
}

export function isKnownByAuthorizedForScene(
  ledger: Record<string, any>,
  knownBy: unknown,
  options: { presentPeers?: any[] } = {},
): boolean {
  const knownSet = buildCanonicalKnownSet(ledger, knownBy);
  if (knownSet.size === 0) return false;

  const presentNpcIds = resolvePresentNpcIds(ledger, options?.presentPeers);
  if (presentNpcIds.length > 0) {
    return presentNpcIds.every(pid => knownSet.has(pid));
  }
  return knownSet.has('user');
}

/**
 * Shared-scene visibility authorization for main-model prompts and shared read tools.
 * Note: In multi-NPC co-present shared generation (`presentNpcIds.length > 1`),
 * a single NPC's special ability NEVER expands the shared context (prevents leaking to ordinary co-present NPCs).
 * Only when a SINGLE NPC is present (or explicit `perspectiveMode === 'single_actor'`) may their enabled
 * `epistemicTraits` unlock records within their authorized scope.
 */
export function isRecordAuthorizedForCurrentScene(
  ledger: Record<string, any>,
  rec: any,
  options: { presentPeers?: any[]; perspectiveMode?: string } = {},
): boolean {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.frame === 'ooc') return false;

  const presentNpcIds = resolvePresentNpcIds(ledger, options?.presentPeers);
  const singleNpcCanUseTrait = presentNpcIds.length === 1;

  if (rec.visibility === 'inner_only' || rec.knowledgeScope === 'inner_only') {
    if (singleNpcCanUseTrait) {
      return isAuthorizedByPeerSpecialAbility(ledger, presentNpcIds[0], rec, options);
    }
    return false;
  }

  const requiresScopedKnownBy =
    rec.visibility === 'private_to_subset' ||
    rec.knowledgeScope === 'subset_private' ||
    rec.knowledgeScope === 'scene_witnessed';

  if (requiresScopedKnownBy) {
    if (isKnownByAuthorizedForScene(ledger, rec.knownBy, options)) {
      return true;
    }
    if (singleNpcCanUseTrait) {
      return isAuthorizedByPeerSpecialAbility(ledger, presentNpcIds[0], rec, options);
    }
    return false;
  }

  return true;
}

export function isFloorAuthorizedForCurrentScene(
  ledger: Record<string, any>,
  floorObservations: any[],
  options: { presentPeers?: any[]; perspectiveMode?: string } = {},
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

/**
 * Computes the latest floor on which `peerId`'s knowledge, belief, stance, or rumors
 * for `obs` changed (Revision #5 / E10: learning a floor-100 event at floor 300 yields 300).
 */
export function getPeerEpistemicActivityFloor(ledger: Record<string, any>, obs: any, peerId: string): number {
  if (!obs || typeof obs !== 'object') return -1;
  const canonicalPeer = resolveCanonicalPeerIdForPolicy(ledger, peerId);
  let maxFloor = Number.isFinite(obs.sourceFloor) ? Number(obs.sourceFloor) : -1;

  const km = obs.knowledgeMeta && Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, canonicalPeer)
    ? obs.knowledgeMeta[canonicalPeer]
    : null;
  if (km && typeof km === 'object') {
    if (Number.isFinite(km.acquiredFloor)) maxFloor = Math.max(maxFloor, Number(km.acquiredFloor));
    if (Number.isFinite(km.updatedFloor)) maxFloor = Math.max(maxFloor, Number(km.updatedFloor));
  }

  const ov = obs.beliefOverrides && Object.prototype.hasOwnProperty.call(obs.beliefOverrides, canonicalPeer)
    ? obs.beliefOverrides[canonicalPeer]
    : null;
  if (ov && typeof ov === 'object') {
    if (Number.isFinite(ov.floor)) maxFloor = Math.max(maxFloor, Number(ov.floor));
    if (Number.isFinite(ov.updatedFloor)) maxFloor = Math.max(maxFloor, Number(ov.updatedFloor));
  }

  const rumors = obs.conflictRumors && Object.prototype.hasOwnProperty.call(obs.conflictRumors, canonicalPeer)
    ? obs.conflictRumors[canonicalPeer]
    : null;
  if (Array.isArray(rumors)) {
    for (const r of rumors) {
      if (r && Number.isFinite(r.floor)) maxFloor = Math.max(maxFloor, Number(r.floor));
      if (r && Number.isFinite(r.updatedFloor)) maxFloor = Math.max(maxFloor, Number(r.updatedFloor));
    }
  }

  return maxFloor;
}

/**
 * Whitelist per-peer projection of an Observation (Revision #2).
 * NEVER exposes other peers' `knowledgeMeta`, `beliefOverrides`, `conflictRumors`,
 * or internal rollback logs (`_epistemicBackups`, `_resolvedBeliefBackups`).
 * Returns `null` if `peerId` has neither knowledge nor a beliefOverride on `obs`.
 */
export function projectObservationForPeer(
  ledger: Record<string, any>,
  obs: any,
  peerId: string,
  options: { presentPeers?: any[]; allowSpecialAbilities?: boolean } = {},
): Record<string, any> | null {
  if (!obs || typeof obs !== 'object' || obs.archived === true || Boolean(obs.supersededBy)) return null;
  if (obs.frame === 'ooc') return null;

  const canonicalPeer = resolveCanonicalPeerIdForPolicy(ledger, peerId);
  if (!canonicalPeer) return null;

  const knowsTruth = canPeerReadRecord(ledger, canonicalPeer, obs, options);
  if ((obs.visibility === 'inner_only' || obs.knowledgeScope === 'inner_only') && !knowsTruth) {
    return null;
  }
  const override =
    obs.beliefOverrides && Object.prototype.hasOwnProperty.call(obs.beliefOverrides, canonicalPeer)
      ? obs.beliefOverrides[canonicalPeer]
      : null;
  const peerRumors =
    obs.conflictRumors && Object.prototype.hasOwnProperty.call(obs.conflictRumors, canonicalPeer)
      ? obs.conflictRumors[canonicalPeer]
      : null;
  const peerMeta =
    obs.knowledgeMeta && Object.prototype.hasOwnProperty.call(obs.knowledgeMeta, canonicalPeer)
      ? obs.knowledgeMeta[canonicalPeer]
      : null;

  const activityFloor = getPeerEpistemicActivityFloor(ledger, obs, canonicalPeer);

  if (knowsTruth) {
    const projected: Record<string, any> = {
      id: obs.id,
      sourceFloor: obs.sourceFloor ?? null,
      epistemicActivityFloor: activityFloor,
      storyTime: obs.storyTime || '',
      frame: obs.frame || 'present',
      category: obs.category || 'event',
      fact: obs.fact || '',
      knownBy: [canonicalPeer],
      ...(Number.isFinite(obs.salience) ? { salience: obs.salience } : {}),
      ...(obs.priority ? { priority: obs.priority } : {}),
      ...(obs.pinned ? { pinned: true } : {}),
      ...(Array.isArray(obs.claims) && obs.claims.length > 0 ? { claims: JSON.parse(JSON.stringify(obs.claims)) } : {}),
      ...(Array.isArray(obs.verifiedQuotes) && obs.verifiedQuotes.length > 0 ? { verifiedQuotes: JSON.parse(JSON.stringify(obs.verifiedQuotes)) } : {}),
    };
    if (peerMeta && typeof peerMeta === 'object') {
      projected.peerKnowledgeMeta = {
        source: peerMeta.source || 'witnessed',
        ...(peerMeta.fromPeerId ? { fromPeerId: peerMeta.fromPeerId } : {}),
        acquiredFloor: peerMeta.acquiredFloor ?? obs.sourceFloor ?? null,
        ...(peerMeta.stance ? { stance: peerMeta.stance } : {}),
        ...(Array.isArray(peerMeta.evidenceObsIds) && peerMeta.evidenceObsIds.length > 0
          ? { evidenceObsIds: [...peerMeta.evidenceObsIds] }
          : {}),
      };
    }
    // Revision #3: if peer was exposed to truth but rejected/doubted it and still holds a subjective override
    if (override && typeof override === 'object' && typeof override.content === 'string' && override.content.trim()) {
      projected.peerSubjectiveBelief = {
        content: override.content.trim(),
        status: override.status || 'believed',
        sourceType: override.sourceType || 'distorted',
      };
    }
    if (Array.isArray(peerRumors) && peerRumors.length > 0) {
      projected.peerConflictRumors = peerRumors.map((r: any) => ({
        content: r.content,
        sourceType: r.sourceType || 'rumor',
        ...(r.fromPeerId ? { fromPeerId: r.fromPeerId } : {}),
        ...(Number.isFinite(r.floor) ? { floor: r.floor } : {}),
      }));
    }
    return projected;
  }

  if (override && typeof override === 'object' && typeof override.content === 'string' && override.content.trim()) {
    const projected: Record<string, any> = {
      id: obs.id,
      sourceFloor: obs.sourceFloor ?? null,
      epistemicActivityFloor: activityFloor,
      storyTime: obs.storyTime || '',
      frame: obs.frame || 'present',
      category: obs.category || 'event',
      fact: override.content.trim(),
      beliefSourceType: override.sourceType || 'distorted',
      beliefStatus: override.status || 'believed',
      isDistortedBelief: true,
      verifiedQuotes: [],
      claims: [],
      knownBy: [canonicalPeer],
    };
    if (Array.isArray(peerRumors) && peerRumors.length > 0) {
      projected.peerConflictRumors = peerRumors.map((r: any) => ({
        content: r.content,
        sourceType: r.sourceType || 'rumor',
        ...(r.fromPeerId ? { fromPeerId: r.fromPeerId } : {}),
        ...(Number.isFinite(r.floor) ? { floor: r.floor } : {}),
      }));
    }
    return projected;
  }

  return null;
}

/**
 * Checks whether a macro `canonicalOverride` is visible to a specific peer (E07).
 * Prevents Reflector from leaking unpropagated regional/private canonicalOverrides.
 */
export function isCanonicalOverrideVisibleToPeer(
  ledger: Record<string, any>,
  co: any,
  peerId: string,
  options: { presentPeers?: any[]; allowSpecialAbilities?: boolean } = {},
): boolean {
  if (!co || typeof co !== 'object' || co.active === false || !co.summary) return false;
  const canonicalPeer = resolveCanonicalPeerIdForPolicy(ledger, peerId);
  if (!canonicalPeer) return false;

  if (co.sourceObsId) {
    const srcObs = (ledger?.observations || []).find((o: any) => o && o.id === co.sourceObsId);
    if (srcObs && !canPeerReadRecord(ledger, canonicalPeer, srcObs, options)) {
      return false;
    }
  }

  if (Array.isArray(co.knownBy) && co.knownBy.length > 0) {
    const knownSet = buildCanonicalKnownSet(ledger, co.knownBy);
    if (knownSet.has(canonicalPeer)) return true;
    if (options.allowSpecialAbilities === true) {
      return isAuthorizedByPeerSpecialAbility(ledger, canonicalPeer, co, options);
    }
    return false;
  }

  if (
    co.visibility === 'inner_only' ||
    co.visibility === 'private_to_subset' ||
    co.knowledgeScope === 'subset_private' ||
    co.knowledgeScope === 'scene_witnessed'
  ) {
    return false;
  }

  return true;
}

/**
 * Checks whether a macro `epoch` summary is visible to a specific peer (E07).
 */
export function isEpochVisibleToPeer(
  ledger: Record<string, any>,
  ep: any,
  peerId: string,
  options: { presentPeers?: any[]; allowSpecialAbilities?: boolean } = {},
): boolean {
  if (!ep || typeof ep !== 'object' || !ep.summary) return false;
  const canonicalPeer = resolveCanonicalPeerIdForPolicy(ledger, peerId);
  if (!canonicalPeer) return false;

  if (Array.isArray(ep.knownBy) && ep.knownBy.length > 0) {
    const knownSet = buildCanonicalKnownSet(ledger, ep.knownBy);
    if (knownSet.has(canonicalPeer)) return true;
    if (options.allowSpecialAbilities === true) {
      return isAuthorizedByPeerSpecialAbility(ledger, canonicalPeer, ep, options);
    }
    return false;
  }

  if (
    ep.visibility === 'inner_only' ||
    ep.visibility === 'private_to_subset' ||
    ep.knowledgeScope === 'subset_private' ||
    ep.knowledgeScope === 'scene_witnessed'
  ) {
    return false;
  }

  // If foldedObservationIds are present and all resolved observations are invisible to this peer, exclude the epoch
  const foldedIds = Array.isArray(ep.foldedObservationIds) ? ep.foldedObservationIds : [];
  if (foldedIds.length > 0) {
    const obsById = new Map<string, any>();
    for (const o of Array.isArray(ledger?.observations) ? ledger.observations : []) {
      if (o?.id) obsById.set(o.id, o);
    }
    const resolvedObs = foldedIds.map((id: string) => obsById.get(id)).filter(Boolean);
    if (resolvedObs.length > 0) {
      const anyVisible = resolvedObs.some(o => canPeerReadRecord(ledger, canonicalPeer, o, options));
      if (!anyVisible) return false;
    }
  }

  return true;
}
