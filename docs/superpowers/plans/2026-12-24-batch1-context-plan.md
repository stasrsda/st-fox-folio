# Batch 1: Unified ContextPlan & Coverage Invariant Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate the empty static-prefix freeze, the auto-hide sliding-window memory black hole, unbounded `@D1` `postCheckpointObs` growth, and static-prefix thread/clock eviction behind old observations by introducing a single pure `computeContextPlan()` source of truth enforced across `compiler.js`, `ledger-store.js`, and `index.js`, backed by a multi-turn offline replay harness.

**Architecture:** Extract a zero-dependency pure module `src/context-plan.js` that computes the exact floor-coverage plan (`needsStaticRefresh`, `effectiveCheckpointFloor`, `staticObsCutoff`, `maxHideFloor`, `dynamicMinFloor`, `uncoveredArchivedFloors`) before static compilation, auto-hiding, and `@D1` dynamic compilation. Wire `src/compiler.js`, `src/ledger-store.js`, and `index.js` to consume this plan so every archived floor is guaranteed to appear in at least one of `{raw chat window, <arc_ledger_static>, @D1}`, while preserving KV-cache stability when no boundary or budget threshold is crossed.

**Tech Stack:** Pure Vanilla ESM (Node `node --test`, zero npm dependencies, zero build step), SillyTavern / TauriTavern browser extension.

**Spec:** Converged Batch 1 requirements from `foxfolio_architecture_audit_report.md` (P0-01) and `foxfolio_audit_second_opinion.md` (Root Cause A, Root Cause B, and Section 4 Batch 1).

## Global Constraints

- Pure Vanilla ESM only; zero third-party packages and zero build step.
- Must remain Node-safe (no top-level `window`/`document` access in `src/*.js`).
- Preserve existing KV-cache reuse: do NOT force `staticPrefixSnapshot` rebuild on every turn when `needsStaticRefresh === false`.
- Keep all 249 existing tests in `tests/v2-*.test.mjs` passing alongside new TDD tests.
- Keep `manifest.json` `"build"` and `index.js` `UI_BUILD_ID` synchronized (`20261224-6`) when Batch 1 finishes.
- Register any newly created runtime `src/*.js` module in `PLUGIN_ASSET_FILES` in `index.js` so hard-reload cache-busting covers it.

## Review Focus

1. **Fresh-chat Turn 1 empty snapshot freeze:** `snapshot = { text: '', checkpointFloor: -1 }` followed by floor `0` archiving (`lastArchivedFloor === 0`, default `reflectorInterval: 0`) must trigger `needsStaticRefresh: true` and produce a non-empty `<arc_ledger_static>`.
2. **Default auto-hide sliding-window black hole:** With default `autoHideArchivedFloors: true`, `keepRecentVisibleFloors: 16`, `recentWindow: 12`, advancing 4+ turns after a frozen checkpoint must NEVER hide any floor absent from `<arc_ledger_static>` and must leave `uncoveredArchivedFloors: []`.
3. **Misconfigured `recentWindow > keepRecentVisibleFloors`:** Even if a user sets `recentWindow: 30` and `keepRecentVisibleFloors: 16`, `maxHideFloor` must clamp to `<= staticObsCutoff` (never creating a gap between hidden floors and `<arc_ledger_static>`).
4. **Unbounded `@D1` `postCheckpointObs` bloat:** When `reflectorInterval === 0` and many turns archive without hiding enabled, exceeding `maxPostCheckpointTokens` (default `2400`) or `maxPostCheckpointObs` (default `24`) must trigger `needsStaticRefresh: true` so old `postCheckpointObs` fold into `<arc_ledger_static>` instead of growing `@D1` forever.
5. **Tight static budget thread/clock starvation:** Under a tight `budgetTokens` with dozens of mundane observations and active `armed`/`open` threads (or enabled `clocks`), active threads and clocks must be retained ahead of non-pinned mundane observations.

---

### Task 1: Pure `computeContextPlan()` & Coverage Invariant (`src/context-plan.js`)

**Files:**
- Create: `src/context-plan.js`
- Test: `tests/v2-context-plan.test.mjs`

**Interfaces:**
- Consumes: `estimateTokens` from `src/compiler.js` (optional — `computeContextPlan` takes pre-estimated `postCheckpointObsTokens` or computes directly from `ledger` via a helper `computeLedgerContextPlan(ledger, options)`).
- Produces:
  - `export const DEFAULT_MAX_POST_CHECKPOINT_TOKENS = 2400;`
  - `export const DEFAULT_MAX_POST_CHECKPOINT_OBS = 24;`
  - `export function computeContextPlan(input)` returning:
    ```js
    {
      needsStaticRefresh: boolean,
      refreshReasons: string[],          // e.g. ['empty_snapshot', 'auto_hide_boundary', 'dynamic_post_checkpoint_cap']
      effectiveCheckpointFloor: number,  // -1 or >= 0
      staticObsCutoff: number,           // floors <= staticObsCutoff are in <arc_ledger_static>
      maxHideFloor: number,              // -1 or >= 0; guaranteed <= staticObsCutoff when autoHide enabled
      visibleChatMinFloor: number,       // lowest non-hidden floor in raw chat (0 if none hidden, else maxHideFloor + 1; floor 0 is never auto-hidden)
      dynamicMinFloor: number,           // floors >= dynamicMinFloor are included in @D1 postCheckpointObs
      uncoveredArchivedFloors: number[], // invariant check: always []
    }
    ```
  - `export function computeLedgerContextPlan(ledger, options)` — convenience wrapper that counts `postCheckpointObsCount` and `postCheckpointObsTokens` (using `Math.ceil(chars / 2.2)` lightweight estimator or passed `estimateTokensFn`) from `ledger.observations` and delegates to `computeContextPlan`.

- [ ] **Step 1: Write the failing test in `tests/v2-context-plan.test.mjs`**

```js
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeContextPlan, computeLedgerContextPlan } from '../src/context-plan.js';

describe('computeContextPlan & Coverage Invariant', () => {
  it('forces static refresh when snapshot is empty but lastArchivedFloor >= 0 (Review Focus #1)', () => {
    const plan = computeContextPlan({
      chatLength: 4,
      lastArchivedFloor: 2,
      snapshot: { text: '', checkpointFloor: -1, tokenEstimate: 0 },
      recentWindow: 12,
      autoHideArchivedFloors: false,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 2,
      postCheckpointObsTokens: 120,
    });
    assert.equal(plan.needsStaticRefresh, true);
    assert.ok(plan.refreshReasons.includes('empty_snapshot'));
    assert.equal(plan.effectiveCheckpointFloor, 2);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('prevents auto-hide sliding-window black hole after 4+ turns (Review Focus #2)', () => {
    const plan = computeContextPlan({
      chatLength: 42,
      lastArchivedFloor: 40,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 32, tokenEstimate: 2000 },
      recentWindow: 12,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 8,
      postCheckpointObsTokens: 600,
    });
    // Desired hide cutoff is min(40, 41 - 16) = 25, which exceeds old staticObsCutoff (32 - 12 = 20)
    assert.equal(plan.needsStaticRefresh, true);
    assert.ok(plan.refreshReasons.includes('auto_hide_boundary'));
    assert.equal(plan.effectiveCheckpointFloor, 40);
    assert.equal(plan.staticObsCutoff, 28);
    assert.equal(plan.maxHideFloor, 25);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('clamps maxHideFloor <= staticObsCutoff when recentWindow > keepRecentVisibleFloors (Review Focus #3)', () => {
    const plan = computeContextPlan({
      chatLength: 60,
      lastArchivedFloor: 58,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 58, tokenEstimate: 3000 },
      recentWindow: 30,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 0,
      postCheckpointObsTokens: 0,
    });
    // staticObsCutoff = 58 - 30 = 28; naive hide would be 59 - 16 = 43 -> must clamp to 28
    assert.equal(plan.staticObsCutoff, 28);
    assert.equal(plan.maxHideFloor, 28);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('triggers static refresh when @D1 postCheckpointObs exceeds token or count cap (Review Focus #4)', () => {
    const plan = computeContextPlan({
      chatLength: 40,
      lastArchivedFloor: 38,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 20, tokenEstimate: 3000 },
      recentWindow: 12,
      autoHideArchivedFloors: false,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 10,
      postCheckpointObsTokens: 2600,
    });
    assert.equal(plan.needsStaticRefresh, true);
    assert.ok(plan.refreshReasons.includes('dynamic_post_checkpoint_cap'));
    assert.equal(plan.effectiveCheckpointFloor, 38);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('keeps staticPrefixSnapshot frozen (KV cache hit) when no threshold is breached', () => {
    const plan = computeContextPlan({
      chatLength: 36,
      lastArchivedFloor: 34,
      snapshot: { text: '<arc_ledger_static>ok</arc_ledger_static>', checkpointFloor: 32, tokenEstimate: 3000 },
      recentWindow: 12,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 16,
      postCheckpointObsCount: 2,
      postCheckpointObsTokens: 180,
    });
    // Desired hide = min(34, 35 - 16) = 19 <= staticObsCutoff (32 - 12 = 20) -> no refresh needed!
    assert.equal(plan.needsStaticRefresh, false);
    assert.deepEqual(plan.refreshReasons, []);
    assert.equal(plan.effectiveCheckpointFloor, 32);
    assert.equal(plan.maxHideFloor, 19);
    assert.equal(plan.dynamicMinFloor, 33);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });

  it('computeLedgerContextPlan reads ledger state and detects uncovered floors as empty', () => {
    const ledger = {
      lastArchivedFloor: 5,
      staticPrefixSnapshot: { text: '', checkpointFloor: -1, tokenEstimate: 0 },
      observations: [
        { id: 'o1', sourceFloor: 1, fact: '事实一', archived: false },
        { id: 'o2', sourceFloor: 4, fact: '事实二', archived: false },
      ],
    };
    const plan = computeLedgerContextPlan(ledger, { chatLength: 7, recentWindow: 12 });
    assert.equal(plan.needsStaticRefresh, true);
    assert.deepEqual(plan.uncoveredArchivedFloors, []);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-context-plan.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/context-plan.js`.

- [ ] **Step 3: Implement `src/context-plan.js`**

Implement `computeContextPlan` and `computeLedgerContextPlan`:
- Sanitize numeric inputs (`chatLength`, `lastArchivedFloor`, `recentWindow` default `12`, `keepRecentVisibleFloors` clamped `4..100` default `16`, `maxPostCheckpointTokens` default `2400`, `maxPostCheckpointObs` default `24`).
- Evaluate `refreshReasons`:
  - `'empty_snapshot'`: `(!snapshot || typeof snapshot.text !== 'string' || !snapshot.text.trim() || (snapshot.checkpointFloor ?? -1) < 0) && (lastArchivedFloor >= 0 || hasLedgerContent)`
  - `'auto_hide_boundary'`: `autoHideArchivedFloors && desiredHideFloor > oldStaticCutoff && lastArchivedFloor > oldCheckpoint`
  - `'dynamic_post_checkpoint_cap'`: `lastArchivedFloor > oldCheckpoint && (postCheckpointObsTokens > maxPostCheckpointTokens || postCheckpointObsCount > maxPostCheckpointObs)`
- Set `effectiveCheckpointFloor = needsStaticRefresh ? lastArchivedFloor : oldCheckpoint` and `staticObsCutoff = Math.max(-1, effectiveCheckpointFloor - recentWindow)`.
- Clamp `maxHideFloor = autoHideArchivedFloors ? Math.min(desiredHideFloor, staticObsCutoff) : -1` (never `< -1`).
- Set `dynamicMinFloor = effectiveCheckpointFloor + 1`, and if `maxHideFloor >= 0 && maxHideFloor > staticObsCutoff`, pull `dynamicMinFloor = Math.min(dynamicMinFloor, staticObsCutoff + 1)`.
- Compute `uncoveredArchivedFloors` by checking every floor `f` in `1..lastArchivedFloor` against `(f <= staticObsCutoff) || (f >= dynamicMinFloor) || (f > maxHideFloor)` (floor `0` is never auto-hidden).

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-context-plan.test.mjs`
Expected: PASS (6/6 tests).

- [ ] **Step 5: Commit Task 1**

Run: `git add src/context-plan.js tests/v2-context-plan.test.mjs; git commit -m "feat(context-plan): add pure ContextPlan and zero-gap coverage invariant"`

---

### Task 2: Compiler Guardrails — Empty Snapshot Refusal, Thread/Clock Priority Promotion, & `@D1` Gap Bridge (`src/compiler.js`)

**Files:**
- Modify: `src/compiler.js:510-650, 685-705, 1335-1365`
- Test: `tests/v2-context-plan.test.mjs` (append compiler integration suite) + existing `tests/v2-compiler.test.mjs`

**Interfaces:**
- Consumes: `options.dynamicMinFloor` (number, optional) and `options.maxPostCheckpointLines` (number, optional, default `40`) in `compileDynamicInjection`.
- Produces:
  - `getOrRefreshStaticPrefix(ledger, options)`: never reuses an empty snapshot (`!existing.text.trim()` or `(existing.checkpointFloor ?? -1) < 0`) when the ledger has any archived floor or content (`lastArchivedFloor >= 0 || observations.length > 0 || Object.keys(peers).length > 0 || Object.keys(customTables).length > 0`).
  - `compileStaticPrefixSnapshot(ledger, options)`: priority tiers updated to:
    - P0: `canonicalOverrides`
    - P1: `epochs`
    - P2: `pinned` observations (`subPriority: 0`), active `threads` (`armed` subPriority `1`, `open` subPriority `2`), enabled `clocks` (`triggered` subPriority `3`, `active` subPriority `4`)
    - P3: non-pinned active `observations` (out-of-window)
    - P4: compact `peers` & `relations` index
    - P5: `world` (`locations`/`factions`/`items`) & `customTables`
  - `compileDynamicInjection`: uses `dynamicMinFloor = Number.isFinite(options?.dynamicMinFloor) ? options.dynamicMinFloor : (checkpointFloor + 1)` to filter `postCheckpointObs` (`obs.sourceFloor >= dynamicMinFloor`), and keeps at most the newest `maxPostCheckpointLines` (default `40`) lines if called standalone without a static refresh.

- [ ] **Step 1: Write the failing tests in `tests/v2-context-plan.test.mjs`**

Add 3 tests covering:
1. `getOrRefreshStaticPrefix` rebuilds automatically when `ledger.staticPrefixSnapshot` is `{ text: '', checkpointFloor: -1, tokenEstimate: 0 }` and `ledger.lastArchivedFloor >= 0`.
2. `compileStaticPrefixSnapshot` under a tight budget (`budgetTokens: 450`) preserves an `armed` thread and enabled `active` clock ahead of 30 mundane out-of-window observations (Review Focus #5).
3. `compileDynamicInjection` respects `options.dynamicMinFloor` to bridge observations below `checkpointFloor` when requested, and caps standalone `postCheckpointObs` at `maxPostCheckpointLines`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-context-plan.test.mjs`
Expected: FAIL on the 3 new tests.

- [ ] **Step 3: Implement the 3 updates in `src/compiler.js`**

- In `compileStaticPrefixSnapshot` (`L524-L622`):
  - Keep `obs.pinned` at `priority: 2, subPriority: 0`; move non-pinned observations to `priority: 3`.
  - Move `openThreads` to `priority: 2` (`subPriority: th.status === 'armed' ? 1 : 2`) and enabled `clocks` to `priority: 2` (`subPriority: clk.status === 'triggered' ? 3 : 4`).
  - Move `peers` & `relations` to `priority: 4`.
- In `getOrRefreshStaticPrefix` (`L690-L701`):
  - Check `hasLedgerContent(ledger)` and refuse reusing `existing` when `!existing.text.trim() || (existing.checkpointFloor ?? -1) < 0` and ledger has content.
- In `compileDynamicInjection` (`L1338-L1358`):
  - Filter `postCheckpointObs` by `obs.sourceFloor >= dynamicMinFloor` (default `checkpointFloor + 1`), slicing the tail to `maxPostCheckpointLines` (default `40`) if oversized.

- [ ] **Step 4: Run tests (new + full suite)**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-context-plan.test.mjs tests\v2-compiler.test.mjs`
Expected: PASS on all tests (0 failures).

- [ ] **Step 5: Commit Task 2**

Run: `git add src/compiler.js tests/v2-context-plan.test.mjs; git commit -m "fix(compiler): prevent empty static prefix freeze, promote threads/clocks priority, and bridge @D1 gap"`

---

### Task 3: Wire `ContextPlan` into `index.js` & Peer Promotion Invalidation in `src/ledger-store.js`

**Files:**
- Modify: `src/ledger-store.js:2080-2090`
- Modify: `index.js` (`import { computeLedgerContextPlan } from './src/context-plan.js'`, `syncAutoHiddenFloors`, `onGenerateInterceptor`, `PLUGIN_ASSET_FILES`, `UI_BUILD_ID`)
- Modify: `manifest.json` (`"build": "20261224-6"`)
- Test: `tests/v2-host-integration.test.mjs` or `tests/v2-context-plan.test.mjs`

**Interfaces:**
- Consumes: `computeLedgerContextPlan` from `src/context-plan.js`.
- Produces:
  - `applyObserverDelta` invalidates `ledger.staticPrefixSnapshot = null` whenever `evaluatePeerPromotions(ledger)` returns a non-empty array.
  - `syncAutoHiddenFloors(ctx, ledger, { maxHideFloorOverride } = {})`: computes `maxHideFloor` via `computeLedgerContextPlan` when `maxHideFloorOverride` is omitted, guaranteeing neither interceptor nor backfill can ever hide an uncovered floor.
  - `onGenerateInterceptor`: computes `contextPlan = computeLedgerContextPlan(...)`, passes `forceRefresh: contextPlan.needsStaticRefresh` to `getOrRefreshStaticPrefix`, passes `{ maxHideFloorOverride: contextPlan.maxHideFloor }` to `syncAutoHiddenFloors`, passes `dynamicMinFloor: contextPlan.dynamicMinFloor` to `compileDynamicInjection`, and records `contextPlan` summary (`needsStaticRefresh`, `refreshReasons`, `effectiveCheckpointFloor`, `staticObsCutoff`, `maxHideFloor`, `uncoveredCount`) in `diagLogger`.

- [ ] **Step 1: Write the failing test in `tests/v2-context-plan.test.mjs`**

Add 2 integration tests:
1. `applyObserverDelta` invalidates `ledger.staticPrefixSnapshot` when a `transient` peer promotes to `recurring` (interactionCount >= 2).
2. `createArcLedgerController` end-to-end `onGenerateInterceptor` test: starting from an empty `staticPrefixSnapshot` with `autoHideArchivedFloors: true`, `keepRecentVisibleFloors: 16`, `recentWindow: 12`, after archiving floors `0..25` in a 30-floor chat, interceptor refreshes static prefix, clamps hidden floors to `<= staticObsCutoff`, and logs `uncoveredCount: 0`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-context-plan.test.mjs`
Expected: FAIL on the 2 new tests.

- [ ] **Step 3: Implement wiring in `src/ledger-store.js`, `index.js`, and `manifest.json`**

- In `src/ledger-store.js`: capture `const promoted = evaluatePeerPromotions(ledger); if (promoted.length > 0) ledger.staticPrefixSnapshot = null;`.
- In `index.js`: import `computeLedgerContextPlan`, wire into `syncAutoHiddenFloors` and `onGenerateInterceptor`, add `'src/context-plan.js'` to `PLUGIN_ASSET_FILES`, bump `UI_BUILD_ID` to `'20261224-6'`.
- In `manifest.json`: bump `"build"` to `"20261224-6"`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-context-plan.test.mjs tests\v2-host-integration.test.mjs`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit Task 3**

Run: `git add src/ledger-store.js index.js manifest.json tests/v2-context-plan.test.mjs; git commit -m "feat(host): wire ContextPlan coverage invariant into interceptor and auto-hide (20261224-6)"`

---

### Task 4: Multi-Turn Offline Replay Harness (`tests/v2-replay-coverage.test.mjs`)

**Files:**
- Create: `tests/v2-replay-coverage.test.mjs`

**Interfaces:**
- Consumes: `createEmptyLedger`, `applyObserverDelta`, `computeLedgerContextPlan`, `getOrRefreshStaticPrefix`, `compileDynamicInjection`, `compileStaticPrefixSnapshot`.
- Produces: Deterministic 60-turn replay test + 200-floor scale fixture test proving zero memory black holes, KV-cache reuse across quiet turns, bounded `@D1`, and thread survival under tight budget.

- [ ] **Step 1: Write `tests/v2-replay-coverage.test.mjs`**

Two test cases:
1. **60-turn default-config replay (`reflectorInterval: 0`, `autoHideArchivedFloors: true`, `keepRecentVisibleFloors: 16`, `recentWindow: 12`)**:
   - Simulates floors `0..60` arriving 1 turn at a time; on every turn:
     - Runs `computeLedgerContextPlan` -> `getOrRefreshStaticPrefix` (with `forceRefresh: plan.needsStaticRefresh`) -> `compileDynamicInjection` (with `dynamicMinFloor: plan.dynamicMinFloor`).
     - Asserts `plan.uncoveredArchivedFloors.length === 0` on ALL 60 turns.
     - Asserts `snapshot.text.length > 0` for every turn after floor 0 is archived.
     - Asserts KV cache reuse count (`reusedTurns > 0`) over the 60 turns (does NOT rebuild every turn).
     - Asserts every archived floor `1..lastArchivedFloor` is present in at least one of `{unhidden chat floors, static snapshot, @D1 postCheckpointObs}`.
2. **200-floor real-shape scale fixture (12 epochs, 150 threads, 117 peers, 80 active observations)**:
   - Compiles `<arc_ledger_static>` at tight budget (`8000t`) and asserts `armed` threads survive ahead of old mundane observations, and `tokenEstimate <= 8000`.

- [ ] **Step 2: Run replay test and full test suite**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-*.test.mjs`
Expected: ALL tests PASS (0 failures).

- [ ] **Step 3: Commit Task 4**

Run: `git add tests/v2-replay-coverage.test.mjs; git commit -m "test(replay): add 60-turn coverage invariant replay and 200-floor scale fixture"`
