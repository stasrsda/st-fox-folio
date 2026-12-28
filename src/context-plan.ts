/**
 * FoxFolio Unified Context Coverage Planner (Pure Vanilla ESM)
 *
 * Single source of truth for coordinating the three prompt coverage layers:
 *   1. Raw chat window (floors > maxHideFloor, plus floor 0 which is never auto-hidden)
 *   2. Frozen <arc_ledger_static> snapshot (floors <= staticObsCutoff)
 *   3. Volatile @D1 <arc_ledger_dynamic> postCheckpointObs (floors >= dynamicMinFloor)
 *
 * Hard invariant: every archived floor in [1, lastArchivedFloor] is covered by
 * at least one of those three layers (uncoveredArchivedFloors is always []).
 */

export const DEFAULT_MAX_POST_CHECKPOINT_TOKENS = 2400;
export const DEFAULT_MAX_POST_CHECKPOINT_OBS = 24;

function toSafeInt(val, fallback, min = -Infinity, max = Infinity) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function defaultEstimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 2.2);
}

/**
 * Computes the unified context coverage plan for a turn.
 *
 * @param {object} input
 * @returns {{
 *   needsStaticRefresh: boolean,
 *   refreshReasons: string[],
 *   effectiveCheckpointFloor: number,
 *   staticObsCutoff: number,
 *   maxHideFloor: number,
 *   visibleChatMinFloor: number,
 *   dynamicMinFloor: number,
 *   uncoveredArchivedFloors: number[],
 * }}
 */
export function computeContextPlan(input: Record<string, any> = {}) {
  const chatLength = toSafeInt(input.chatLength, 0, 0);
  const lastArchivedFloor = toSafeInt(input.lastArchivedFloor, -1, -1);
  const recentWindow = toSafeInt(input.recentWindow, 12, 0, 200);
  const autoHideArchivedFloors = Boolean(input.autoHideArchivedFloors);
  const keepRecentVisibleFloors = toSafeInt(input.keepRecentVisibleFloors, 16, 4, 100);
  const postCheckpointObsCount = toSafeInt(input.postCheckpointObsCount, 0, 0);
  const postCheckpointObsTokens = toSafeInt(input.postCheckpointObsTokens, 0, 0);
  const maxPostCheckpointTokens = toSafeInt(input.maxPostCheckpointTokens, DEFAULT_MAX_POST_CHECKPOINT_TOKENS, 200);
  const maxPostCheckpointObs = toSafeInt(input.maxPostCheckpointObs, DEFAULT_MAX_POST_CHECKPOINT_OBS, 4);
  const hasLedgerContent = Boolean(input.hasLedgerContent) || lastArchivedFloor >= 0;

  const snapshot = input.snapshot && typeof input.snapshot === 'object' ? input.snapshot : null;
  const snapshotText = typeof snapshot?.text === 'string' ? snapshot.text.trim() : '';
  const oldCheckpoint = snapshot ? toSafeInt(snapshot.checkpointFloor ?? snapshot.frozenAtFloor, -1, -1) : -1;
  const oldStaticCutoff = Math.max(-1, oldCheckpoint - recentWindow);

  const desiredHideFloor = autoHideArchivedFloors && chatLength > 1
    ? Math.min(lastArchivedFloor, chatLength - 1 - keepRecentVisibleFloors)
    : -1;

  const refreshReasons = [];

  if (
    (!snapshot && hasLedgerContent) ||
    (snapshot && !snapshotText && lastArchivedFloor > oldCheckpoint) ||
    (snapshot && oldCheckpoint < 0 && lastArchivedFloor >= 0)
  ) {
    refreshReasons.push('empty_snapshot');
  }

  if (autoHideArchivedFloors && desiredHideFloor > oldStaticCutoff && lastArchivedFloor > oldCheckpoint) {
    refreshReasons.push('auto_hide_boundary');
  }

  if (
    lastArchivedFloor > oldCheckpoint &&
    (postCheckpointObsTokens > maxPostCheckpointTokens || postCheckpointObsCount > maxPostCheckpointObs)
  ) {
    refreshReasons.push('dynamic_post_checkpoint_cap');
  }

  const needsStaticRefresh = refreshReasons.length > 0;
  const effectiveCheckpointFloor = needsStaticRefresh ? lastArchivedFloor : oldCheckpoint;
  const staticObsCutoff = Math.max(-1, effectiveCheckpointFloor - recentWindow);

  // Hard clamp: never hide a floor that is not already covered by <arc_ledger_static>
  const maxHideFloor = autoHideArchivedFloors && desiredHideFloor >= 1
    ? Math.min(desiredHideFloor, staticObsCutoff)
    : -1;

  const visibleChatMinFloor = maxHideFloor >= 1 ? maxHideFloor + 1 : 0;

  const dynamicMinFloor = effectiveCheckpointFloor + 1;

  // Verify zero-gap invariant across all archived floors [1..lastArchivedFloor] (floor 0 is never auto-hidden)
  const uncoveredArchivedFloors = [];
  for (let f = 1; f <= lastArchivedFloor; f++) {
    const inStatic = f <= staticObsCutoff;
    const inDynamic = f >= dynamicMinFloor;
    const inRawChat = f > maxHideFloor;
    if (!inStatic && !inDynamic && !inRawChat) {
      uncoveredArchivedFloors.push(f);
    }
  }

  return {
    needsStaticRefresh,
    refreshReasons,
    effectiveCheckpointFloor,
    staticObsCutoff,
    maxHideFloor,
    visibleChatMinFloor,
    dynamicMinFloor,
    uncoveredArchivedFloors,
  };
}

/**
 * Convenience helper that inspects a ledger object and delegates to computeContextPlan().
 *
 * @param {object} ledger
 * @param {object} [options]
 */
export function computeLedgerContextPlan(ledger, options: Record<string, any> = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const snapshot = safeLedger.staticPrefixSnapshot || null;
  const lastArchivedFloor = toSafeInt(safeLedger.lastArchivedFloor, -1, -1);
  const oldCheckpoint = snapshot ? toSafeInt(snapshot.checkpointFloor ?? snapshot.frozenAtFloor, -1, -1) : -1;
  const estFn = typeof options.estimateTokensFn === 'function' ? options.estimateTokensFn : defaultEstimateTokens;

  let postCheckpointObsCount = 0;
  let postCheckpointObsTokens = 0;
  for (const obs of Array.isArray(safeLedger.observations) ? safeLedger.observations : []) {
    if (!obs || obs.archived === true || obs.supersededBy) continue;
    if (obs.sourceFloor == null || obs.sourceFloor <= oldCheckpoint) continue;
    postCheckpointObsCount += 1;
    postCheckpointObsTokens += estFn(obs.fact || '') + 18;
  }

  const hasLedgerContent =
    lastArchivedFloor >= 0 ||
    (Array.isArray(safeLedger.observations) && safeLedger.observations.length > 0) ||
    Object.keys(safeLedger.peers || {}).length > 0 ||
    Object.keys(safeLedger.customTables || {}).length > 0 ||
    (Array.isArray(safeLedger.worldState?.canonicalOverrides) && safeLedger.worldState.canonicalOverrides.length > 0);

  return computeContextPlan({
    chatLength: options.chatLength ?? 0,
    lastArchivedFloor,
    snapshot,
    hasLedgerContent,
    recentWindow: options.recentWindow ?? 12,
    autoHideArchivedFloors: Boolean(options.autoHideArchivedFloors),
    keepRecentVisibleFloors: options.keepRecentVisibleFloors ?? 16,
    postCheckpointObsCount,
    postCheckpointObsTokens,
    maxPostCheckpointTokens: options.maxPostCheckpointTokens ?? DEFAULT_MAX_POST_CHECKPOINT_TOKENS,
    maxPostCheckpointObs: options.maxPostCheckpointObs ?? DEFAULT_MAX_POST_CHECKPOINT_OBS,
  });
}
