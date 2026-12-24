# Batch 2: Recall Reliability, Cache Integrity, Mode 2 Fallback, & MVU/Popup Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate Mode 2 subagent final-turn work loss, repeated 60k-char unarchived floor resending, 30-minute caching of timeout/parse failures, 503-retry recall cache misses caused by `lastArchivedFloor` drift, silent empty Mode 2 fallback, MVU `recentDeltas` wiping, and `showNativeErrorPopup` `ReferenceError`.

**Architecture:** Tighten `src/subagent-runner.js` to send `unarchivedRecentFloors` on Turn 0 only, omit `tools` on the final turn (`turn === effectiveMaxTurns - 1`), and return explicit `status` (`'ok' | 'timeout' | 'parse_error' | 'max_turns_exhausted' | 'aborted'`) + `timedOut` metadata. Update `src/compiler.js` so Mode 2 gracefully falls back to `selectMode1BriefingItems` when `subagentBriefing` is `null` or failed (`status !== 'ok'`). Update `index.js` to remove `lastArchivedFloor` from `buildRecallCacheKey` (anchoring on `chatKey | ledgerId | readMode | anchorFloor | swipeId | fullHash`), refuse caching non-`'ok'` briefings, preserve MVU `recentDeltas` across same-floor interceptor/workbench refreshes, and import `escapeHtml`.

**Tech Stack:** Pure Vanilla ESM (Node `node --test`, zero npm dependencies, zero build step), SillyTavern / TauriTavern browser extension.

**Spec:** Converged Batch 2 requirements from `foxfolio_architecture_audit_report.md` (P0-04, P0-10e, P0-10d, P1-02) and `foxfolio_audit_second_opinion.md` (Section 1 P0-04/P0-10e/P0-10d and Section 4 Batch 2).

## Global Constraints

- Pure Vanilla ESM only; zero third-party packages and zero build step.
- Do NOT switch subagent tool loop to native multi-turn `assistant(tool_calls)` + `tool` messages (deferred due to third-party proxy compatibility risk); keep JSON `userPrompt` protocol while eliminating repeated `unarchivedRecentFloors` resends and final-turn `tools`.
- Maintain 100% compatibility with all 263 existing tests (including `tests/v2-read-modes.test.mjs`).
- Keep `manifest.json` `"build"` and `index.js` `UI_BUILD_ID` synchronized (`20261224-7`) at the end of Batch 2.

## Review Focus

1. **Final-turn tool omission (`maxTurns = 2`):** Turn 0 receives `tools: readTools.definitions` and `unarchivedRecentFloors`; Turn 1 (`turn === effectiveMaxTurns - 1`) receives `tools: undefined` and omits `unarchivedRecentFloors`, forcing JSON synthesis instead of discarding Turn 0 work.
2. **Non-`'ok'` briefings never cached:** When `runMemorySubagent` times out (`status: 'timeout', timedOut: true`), fails JSON parsing (`status: 'parse_error'`), or exhausts `maxTurns` with dangling tool calls (`status: 'max_turns_exhausted'`), `writeCachedRecall` must NOT store it in RAM or `sessionStorage`.
3. **503 retry cache hit despite background Observer advancing `lastArchivedFloor`:** After Turn N recall succeeds and正文 fails with 503, background Observer archives floor `N-1` (incrementing `lastArchivedFloor`). Retrying the identical user message must STILL hit the recall cache instead of re-running the subagent.
4. **Mode 2 local fallback when subagent is skipped or failed:** In `mode: 'hybrid_subagent'`, when `subagentBriefing` is `null` (gate skipped / manual mode) or `{ status: 'timeout' }` / `{ status: 'parse_error' }`, `compileDynamicInjection` falls back to `selectMode1BriefingItems`; when `subagentBriefing` is `{ status: 'ok', items: [] }` (subagent succeeded and explicitly found nothing), it stays empty (no redundant fallback noise).
5. **MVU `recentDeltas` survives `MESSAGE_RECEIVED` -> `onGenerateInterceptor`:** Computing non-empty `deltas` on `MESSAGE_RECEIVED` must NOT be wiped to `[]` when `onGenerateInterceptor` or `refreshMvuNow()` runs before the next AI reply arrives; it clears only when a new message advances `chat.length` with zero changes.

---

### Task 1: Subagent Turn-0-Only Unarchived Context, Final-Turn Tool Omission, & Explicit Status (`src/subagent-runner.js`)

**Files:**
- Modify: `src/subagent-runner.js:397-436, 695-858`
- Test: `tests/v2-batch2-recall-reliability.test.mjs`

**Interfaces:**
- Produces: `runMemorySubagent(...)` returns:
  ```js
  {
    items: Array,
    trace: Array,
    degradedToSingleShot: boolean,
    aborted: boolean,
    timedOut: boolean,
    status: 'ok' | 'timeout' | 'parse_error' | 'max_turns_exhausted' | 'aborted',
  }
  ```
- Behavior:
  - `buildToolTurnUserPrompt`: includes `unarchivedRecentFloors` ONLY when `turn === 0` (when `turn > 0` and `unarchivedRecentFloors.length > 0`, includes `unarchivedRecentFloorsOmitted: true` instead of resending 60k chars).
  - `runMemorySubagent`: passes `tools: turn < effectiveMaxTurns - 1 ? readTools.definitions : undefined` to `callSecondaryLLM`.
  - On non-final turn JSON parse failure (non-truncation), pushes a compact `{ turn: turn + 1, parseError: '上轮输出不是合法JSON，请严格按 outputSchema 输出纯JSON对象。' }` entry to `toolHistory`.
  - Sets `status: 'parse_error'` if final turn fails JSON parsing; `status: 'max_turns_exhausted'` if loop finishes with `rawItems === null`; `status: 'timeout'` + `timedOut: true` on timeout; `status: 'aborted'` on external abort; `status: 'ok'` otherwise.

- [ ] **Step 1: Write failing tests in `tests/v2-batch2-recall-reliability.test.mjs`**

Test:
1. Turn 0 receives `tools` and `unarchivedRecentFloors`; Turn 1 (`maxTurns: 2`) receives `tools === undefined` and omits `unarchivedRecentFloors`, returning `status: 'ok'` with verified items.
2. Timeout returns `{ status: 'timeout', timedOut: true, aborted: false, items: [] }`.
3. Final-turn non-JSON returns `{ status: 'parse_error', timedOut: false, aborted: false, items: [] }`.
4. Non-final-turn non-JSON (`maxTurns: 3`) appends `parseError` feedback to `toolHistory` on next turn.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-batch2-recall-reliability.test.mjs`
Expected: FAIL on all 4 tests.

- [ ] **Step 3: Implement updates in `src/subagent-runner.js`**

Update `buildToolTurnUserPrompt`, `makeAbortOrTimeoutReturn`, and `runMemorySubagent` loop/return shapes.

- [ ] **Step 4: Run tests to verify they pass**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-batch2-recall-reliability.test.mjs tests\v2-read-modes.test.mjs`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit Task 1**

Run: `git add src/subagent-runner.js tests/v2-batch2-recall-reliability.test.mjs; git commit -m "fix(subagent): omit tools on final turn, send unarchived floors on turn 0 only, and return explicit status"`

---

### Task 2: Mode 2 Graceful Local Fallback in `src/compiler.js`

**Files:**
- Modify: `src/compiler.js:1377-1398`
- Test: `tests/v2-batch2-recall-reliability.test.mjs`

**Interfaces:**
- Consumes: `subagentBriefing?.status` from Task 1 (`'ok' | 'timeout' | 'parse_error' | 'max_turns_exhausted' | 'aborted'`).
- Produces: In `compileDynamicInjection`, when `mode === 'hybrid_subagent'`:
  - If `subagentBriefing` is `null`/`undefined` OR `subagentBriefing.status` is one of `'timeout' | 'parse_error' | 'max_turns_exhausted'`, fall back to `selectMode1BriefingItems(...)`.
  - If `subagentBriefing` is `{ items: [...] }` with `status === 'ok'` (or legacy object without `status`), use `formatSubagentBriefingItems(subagentBriefing)`.
  - `mode === 'native_main_tools'` stays unchanged (no Mode 1 fallback since main LLM calls native tools directly).

- [ ] **Step 1: Write failing tests in `tests/v2-batch2-recall-reliability.test.mjs`**

Test:
1. `mode: 'hybrid_subagent'` with `subagentBriefing: null` falls back to `selectMode1BriefingItems` and surfaces relevant thread/observation.
2. `mode: 'hybrid_subagent'` with `subagentBriefing: { status: 'timeout', timedOut: true, items: [] }` falls back to `selectMode1BriefingItems`.
3. `mode: 'hybrid_subagent'` with `subagentBriefing: { status: 'ok', items: [] }` stays empty (does NOT override subagent's explicit empty judgment).

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-batch2-recall-reliability.test.mjs`
Expected: FAIL on tests 1 & 2.

- [ ] **Step 3: Implement Mode 2 fallback logic in `src/compiler.js`**

Compute `useLocalFallback = mode === 'pure_wide_prefix' || (mode === 'hybrid_subagent' && (!subagentBriefing || subagentBriefing.status === 'timeout' || subagentBriefing.status === 'parse_error' || subagentBriefing.status === 'max_turns_exhausted'))` and branch `mode1QueryText` + `briefingLines` on `useLocalFallback`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-batch2-recall-reliability.test.mjs tests\v2-compiler.test.mjs`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit Task 2**

Run: `git add src/compiler.js tests/v2-batch2-recall-reliability.test.mjs; git commit -m "fix(compiler): fall back to local Mode 1 briefing when Mode 2 subagent is skipped or degraded"`

---

### Task 3: Recall Cache Key Integrity, Non-OK Cache Guard, MVU `recentDeltas` Preservation, & `escapeHtml` Import (`index.js` + `manifest.json`)

**Files:**
- Modify: `index.js` (`import { escapeHtml } from './src/ui/themes.js'`, `refreshMvuMirror`, `buildRecallCacheKey`, `writeCachedRecall`, subagent status handling, `UI_BUILD_ID = '20261224-7'`)
- Modify: `manifest.json` (`"build": "20261224-7"`)
- Test: `tests/v2-batch2-recall-reliability.test.mjs`

**Interfaces:**
- Consumes: `fnv1aHash` (or existing hash from `src/message-key.js`), `escapeHtml` from `src/ui/themes.js`, `subRes.status` from Task 1.
- Produces:
  - `buildRecallCacheKey`: `${chatKey}|lg:${ledgerId}|m:${effectiveMode}|f:${anchorFloor}|sw:${anchorSwipeId}|l:${anchorText.length}|h:${fnv1aHash(anchorText)}` (NO `lastArchivedFloor`!).
  - `writeCachedRecall`: skips caching unless `briefing && !briefing.aborted && !briefing.timedOut && (!briefing.status || briefing.status === 'ok')`.
  - `refreshMvuMirror`: stores `deltasChatLen` alongside `recentDeltas`; when `deltas.length === 0` and `currChatLen <= prevDeltasChatLen` (same floor re-read on `onGenerateInterceptor` or `refreshMvuNow`), preserves existing `ledger.mvuMirror.recentDeltas` instead of wiping to `[]`! Clears `recentDeltas` only when `currChatLen > prevDeltasChatLen` with no new deltas.
  - `showNativeErrorPopup`: uses imported `escapeHtml` without throwing `ReferenceError`.

- [ ] **Step 1: Write failing tests in `tests/v2-batch2-recall-reliability.test.mjs`**

Test:
1. **503 retry cache hit**: Run `onGenerateInterceptor` (Mode 2, mocked subagent returns 1 item, `calls === 1`). Advance `ledger.lastArchivedFloor += 1` (simulating background Observer finishing during 503). Run `onGenerateInterceptor` again on the same user turn -> subagent is NOT called again (`calls === 1`, cache hit!).
2. **Timeout not cached**: Mock subagent timing out (`timeoutMs` or returning timeout) -> second `onGenerateInterceptor` on same turn DOES retry the subagent (not stuck on cached empty result).
3. **MVU `recentDeltas` preserved**: After `MESSAGE_RECEIVED` computes a non-empty MVU delta at `chat.length === 4`, calling `onGenerateInterceptor` (or `refreshMvuNow`) at the same `chat.length === 4` preserves `ledger.mvuMirror.recentDeltas` (still non-empty!).
4. **`showNativeErrorPopup` does not throw**: Triggering an error with a mock `ctx.callGenericPopup` actually invokes `callGenericPopup` with escaped HTML.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-batch2-recall-reliability.test.mjs`
Expected: FAIL on all 4 new tests.

- [ ] **Step 3: Implement updates in `index.js` and `manifest.json`**

Apply the 4 fixes in `index.js` and bump `UI_BUILD_ID` & `manifest.json` `"build"` to `20261224-7`.

- [ ] **Step 4: Run tests (new + full suite)**

Run: `Set-Location d:\str\st-arc-ledger; node --test tests\v2-*.test.mjs`
Expected: ALL tests PASS (0 failures).

- [ ] **Step 5: Commit Task 3**

Run: `git add index.js manifest.json tests/v2-batch2-recall-reliability.test.mjs; git commit -m "fix(host): stabilize recall cache across 503 retries, block non-ok caching, preserve MVU deltas, import escapeHtml (20261224-7)"`
