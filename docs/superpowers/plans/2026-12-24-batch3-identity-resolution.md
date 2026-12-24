# Batch 3: Peer Identity Resolution & Relationship Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate character identity drift and role-swapping (e.g., a servant "小厮" hijacking the protagonist's brother's persona/relations) by enforcing unified delta-scoped peer resolution, preserving old names as aliases on rename, preventing `rel.id` cross-edge overwrites, completing `mergePeerAliases` migration (`entityIds`, dossier fields, floor bounds, locks), and capping/enriching Observer `knownPeers` with user-relation labels and roles.

**Architecture:** Introduce a unified helper `resolveDeltaPeerId(ledger, rawId, deltaPeerIdMap)` inside `src/ledger-store.js` used across all steps of `applyObserverDelta`; tighten `upsertRelationInternal` so `(fromId, toId)` identity always takes precedence over colliding LLM-invented `rel.id`; harden `mergePeerAliases` to migrate `obs.entityIds`, dossier fields, `sourceFloor`/`lastReflectedFloor`, and `items[].holder`; and upgrade `buildObserverUserPrompt` in `src/write-agents.js` to select the top `40` most relevant `knownPeers` (in-scene -> text-mentioned -> core -> recent recurring -> recent transient) annotated with `role` and `userRelLabel`.

**Tech Stack:** Pure Vanilla ESM (Node `node --test`, zero npm dependencies, zero build step).

**Spec:** Converged Batch 3 requirements from `foxfolio_architecture_audit_report.md` (P0-07.4, P0-07.5, P1-03.4) and `foxfolio_audit_second_opinion.md` (Root Cause C and Section 4 Batch 3).

## Global Constraints

- Pure Vanilla ESM only; zero third-party packages and zero build step.
- Maintain 100% compatibility with all 274 existing tests.
- Keep `manifest.json` `"build"` and `index.js` `UI_BUILD_ID` synchronized (`20261224-8`).

## Review Focus

1. **Same-delta `peerSignals` name-match remapping leaves zero phantom IDs:** When Observer invents `explicitId: 'peer_new_didi'` in `peerSignals` that matches existing `peer_didi` (`name: '阿弟'`), all `observations[].knownBy`, `claims`, `verifiedQuotes`, `beliefOverrides`, `relations`, `threads`, `sceneState.presentPeers`, and `items[].owner` in the SAME delta must resolve `'peer_new_didi'` to `'peer_didi'`.
2. **Peer rename preserves old name as alias:** Renaming `peer_didi` from `'阿弟'` to `'林小弟'` must push `'阿弟'` into `peer_didi.aliases` (unless `aliases` is locked) so later mentions of `'阿弟'` resolve to `peer_didi` instead of spawning a duplicate peer.
3. **`rel.id` collision cannot overwrite another pair's relation:** If `peer_xiaosi -> user` (`label: '小厮'`) emits `id: 'rel_1'` which already belongs to `peer_didi -> user` (`label: '弟弟'`), `upsertRelationInternal` must NOT overwrite `peer_didi -> user`; it must create/update `peer_xiaosi -> user` with a non-colliding ID.
4. **`mergePeerAliases` preserves `entityIds`, dossier fields, and floor bounds:** Merging `source` (`sourceFloor: 5`, `appearance: '蓝布短衫'`, `obs.entityIds: ['peer:source']`) into `target` (`sourceFloor: 50`, `appearance: ''`) must rewrite `obs.entityIds` to `'peer:target'`, copy non-empty `appearance`/`summary`/`role`, lower `target.sourceFloor` to `5` (and `lastReflectedFloor` to `min`), and respect `primary.userLocked` on duplicate edges.
5. **Observer `knownPeers` capped & disambiguated with `userRelLabel` + `role`:** On a 117-peer ledger, `buildObserverUserPrompt` caps `knownPeers` to `<= 40`, guarantees all in-scene and text-mentioned peers are included, and attaches `userRelLabel` (`'弟弟'` vs `'小厮'`) + `role` so Observer never conflates them.

---

### Task 1: Unified Delta Peer Resolution, Rename-to-Alias, `role` Persistence, & `rel.id` Collision Guard (`src/ledger-store.js`)

**Files:**
- Modify: `src/ledger-store.js:520-555, 1665-2040`
- Test: `tests/v2-batch3-identity-resolution.test.mjs`

**Interfaces:**
- Produces:
  - `applyObserverDelta`: builds `deltaPeerIdMap = new Map()` during Step 1 (`peerSignals`), persists `sig.role` on new/existing peers, pushes old `existing.name` into `existing.aliases` on rename, and resolves all peer IDs in Steps 2–5 through `deltaPeerIdMap` -> `resolveCanonicalPeerId`.
  - `upsertRelationInternal(ledger, rawRel, floorNum, deltaPeerIdMap)`: matches existing edge strictly by `(fromId, toId)` first; only uses `rawRel.id` if no colliding different-pair edge owns that ID (mints `rel_${fromId}_to_${toId}` on collision).

- [ ] **Step 1: Write failing tests in `tests/v2-batch3-identity-resolution.test.mjs`** (covering Review Focus #1, #2, #3 + `role` persistence)
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement in `src/ledger-store.js`**
- [ ] **Step 4: Run tests to verify GREEN** (`v2-batch3-identity-resolution.test.mjs` + `v2-ledger-store.test.mjs`)
- [ ] **Step 5: Commit Task 1**

---

### Task 2: Complete `mergePeerAliases` Migration (`src/ledger-store.js`)

**Files:**
- Modify: `src/ledger-store.js:2390-2590`
- Test: `tests/v2-batch3-identity-resolution.test.mjs`

**Interfaces:**
- Produces: `mergePeerAliases` additionally:
  - Rewrites `obs.entityIds` (`peer:${sourcePeerId}` -> `peer:${canonicalTargetId}`, deduped);
  - Lowers `target.sourceFloor` to `null` (if either is `null`) or `Math.min(target.sourceFloor, source.sourceFloor)`, and lowers `target.lastReflectedFloor` to `Math.min(...)` when both/either exist;
  - Merges non-empty `appearance`, `summary`, `currentMindset`, `role`, `currentLocationId` from `source` into empty unlocked fields of `target`, plus merges `appearanceHistory` sorted by `floor`;
  - Redirects `worldState.items[].holder` alongside `.owner`;
  - Respects `primary.userLocked` / `isFieldLocked(primary, f)` when folding duplicate relations.

- [ ] **Step 1: Write failing tests in `tests/v2-batch3-identity-resolution.test.mjs`** (covering Review Focus #4)
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement in `src/ledger-store.js`**
- [ ] **Step 4: Run tests to verify GREEN**
- [ ] **Step 5: Commit Task 2**

---

### Task 3: Capped & Disambiguated `knownPeers` in Observer Prompt + Build Bump (`src/write-agents.js`, `index.js`, `manifest.json`)

**Files:**
- Modify: `src/write-agents.js:443-460`
- Modify: `index.js` (`UI_BUILD_ID = '20261224-8'`)
- Modify: `manifest.json` (`"build": "20261224-8"`)
- Test: `tests/v2-batch3-identity-resolution.test.mjs`

**Interfaces:**
- Produces: `buildObserverUserPrompt` selects at most `MAX_OBSERVER_KNOWN_PEERS = 40` non-merged peers ordered by priority:
  1. In-scene `presentPeers`
  2. Peers whose `name` or `aliases` appear in `annotatedText`
  3. `core` peers (sorted by `lastSeenFloor` desc)
  4. `recurring` peers (sorted by `lastSeenFloor` desc)
  5. `transient` peers (sorted by `lastSeenFloor` desc)
  Each entry includes `{ id, name, aliases, tier, ...(role ? { role } : {}), ...(userRelLabel ? { userRelLabel } : {}), hasAppearance }`.

- [ ] **Step 1: Write failing test in `tests/v2-batch3-identity-resolution.test.mjs`** (covering Review Focus #5 with 117-peer fixture including `弟弟` vs `小厮`)
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement in `src/write-agents.js`, bump `index.js` & `manifest.json` to `20261224-8`**
- [ ] **Step 4: Run full test suite (`node --test tests\v2-*.test.mjs`) to verify GREEN**
- [ ] **Step 5: Commit Task 3 & launch independent whole-branch review**
