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

  it('computeLedgerContextPlan reads ledger state and guarantees zero uncovered floors', () => {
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
