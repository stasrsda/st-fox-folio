# Batch 4: Epistemic Isolation & Epoch Compaction Hardening Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Close all confirmed epistemic isolation leaks and P0-sovereignty violations across Reflector, Epoch Compaction, `knownBy`/`beliefOverrides`, Mode 2 `verifySubagentItems`, raw-floor recall, and `@D1` epistemic projection.

**Architecture:** Enforce canonical ownership & visibility boundaries at every boundary where private or superseded observations cross into shared state: lock Reflector target to canonical `peer.id` and whitelist `threadUpdates`; exclude `supersededBy`, `pinned`, `userLocked`, `inner_only`, and restricted `private_to_subset` secrets from public Epoch folding; enforce `knownBy` vs `beliefOverrides` mutual exclusion in `ledger-store.js`; filter/tag `ooc`/`dream`/`hypothetical`/`supersededBy`/`inner_only` in `selectRawFloorExcerpts` and `verifySubagentItems`; and extend `@D1` epistemic projection to cover in-scene NPC-to-NPC secrets under a strict line cap.

**Tech Stack:** Pure Vanilla ESM (Node `node --test`, zero dependencies).

## Review Focus

1. **Reflector identity & thread scoping:** LLM emitting a wrong `peerId` cannot overwrite another peer; `threadUpdates` cannot mutate threads outside `visibleInput.visibleThreads`; Reflector cannot demote a `core` peer to `transient`.
2. **Epoch compaction P0 sovereignty & secret safety:** `runEpochCompactionIfNeeded` and `applyEpochCompaction` skip `supersededBy`, `pinned`, `userLocked`, `inner_only`, and restricted `private_to_subset` observations; `compiler.js` checks `obs.pinned === true` before `obs.archived === true`.
3. **`knownBy` vs `beliefOverrides` mutual exclusion & `resolvesBeliefs` visibility promotion:** A peer in `knownBy` is stripped from `beliefOverrides` in both `applyObserverDelta` and `mergePeerAliases`; `resolvesBeliefs` adding a second knower to an `inner_only` obs upgrades `visibility` to `'private_to_subset'`.
4. **Raw-floor recall & Mode 2 `verifySubagentItems` frame/secret guards:** `selectRawFloorExcerpts` skips `ooc` floors and tags `dream`/`hypothetical`/`flashback` excerpts; `verifySubagentItems` skips `supersededBy` & `inner_only` observations, tags non-`present` frames, and falls back to `th.involvedPeers` for manual threads without `knownBy`.
5. **In-scene NPC-to-NPC secret projection in `@D1`:** A secret known by present `peer_A` (not `user` and not present `peer_B`) generates a blind-spot warning for `peer_B` in `@D1`, bounded by `maxLines = 8`.

---

### Tasks
- **Task 1:** Reflector hard-bound `peer.id`, `threadUpdates` whitelist, `TIER_RANK` guard in `applyReflectorUpdate`, `knownBy` vs `beliefOverrides` mutual exclusion, and `resolvesBeliefs` visibility upgrade (`src/write-agents.js`, `src/ledger-store.js`).
- **Task 2:** Epoch compaction skips `supersededBy`, `pinned`, `userLocked`, `inner_only`, and `private_to_subset`; `compiler.js` checks `pinned` before `archived` (`src/write-agents.js`, `src/ledger-store.js`, `src/compiler.js`).
- **Task 3:** `selectRawFloorExcerpts` frame gating/tagging, `verifySubagentItems` `supersededBy`/`inner_only`/manual-thread/frame guards, and `@D1` in-scene NPC-to-NPC epistemic projection (`src/compiler.js`, `src/subagent-runner.js`, `index.js`, `manifest.json` -> `20261224-9`).
