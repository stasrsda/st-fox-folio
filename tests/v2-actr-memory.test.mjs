import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  inferObservationSalience,
  computeActRActivation,
  hybridLocalRetrieveObservations,
} from '../src/local-search.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  recordObservationRecalls,
  truncateFromFloor,
} from '../src/ledger-store.js';
import { compileDynamicInjection } from '../src/compiler.js';
import { buildObserverSystemPrompt } from '../src/write-agents.js';

describe('ACT-R Base-Level Activation & Flashbulb Memory Anchors', () => {
  describe('inferObservationSalience', () => {
    it('returns clamped finite numeric salience when provided', () => {
      assert.equal(inferObservationSalience({ salience: 0.92 }), 0.92);
      assert.equal(inferObservationSalience({ salience: 0 }), 0);
      assert.equal(inferObservationSalience({ salience: 1 }), 1);
      assert.equal(inferObservationSalience({ salience: 1.8 }), 1);
      assert.equal(inferObservationSalience({ salience: -0.5 }), 0);
    });

    it('falls back deterministically for missing or invalid salience', () => {
      assert.equal(inferObservationSalience({ pinned: true }), 1.0);
      assert.equal(inferObservationSalience({ priority: 'high' }), 0.8);
      assert.equal(inferObservationSalience({ category: 'promise' }), 0.65);
      assert.equal(inferObservationSalience({ category: 'secret' }), 0.65);
      assert.equal(inferObservationSalience({ category: 'event' }), 0.3);
      assert.equal(inferObservationSalience({ salience: Number.NaN, priority: 'high' }), 0.8);
      assert.equal(inferObservationSalience({ salience: Infinity, category: 'secret' }), 0.65);
      assert.equal(inferObservationSalience(null), 0.3);
    });
  });

  describe('computeActRActivation', () => {
    it('enforces high-salience flashbulb anchor floor (>= 0.72 when S >= 0.85) even after 500+ floors', () => {
      const milestone = { id: 'obs_m', sourceFloor: 10, salience: 0.95 };
      const mundane = { id: 'obs_d', sourceFloor: 10, salience: 0.2 };
      const actMilestone = computeActRActivation(milestone, 600);
      const actMundane = computeActRActivation(mundane, 600);

      assert.ok(actMilestone >= 0.72, `expected flashbulb anchor >= 0.72, got ${actMilestone}`);
      assert.ok(actMilestone > actMundane, `milestone (${actMilestone}) must strictly exceed mundane (${actMundane})`);
    });

    it('gives strictly higher activation to frequently recalled observations (ACT-R rehearsal boost)', () => {
      const rehearsed = {
        id: 'obs_rehearsed',
        sourceFloor: 10,
        salience: 0.4,
        recallFloors: [10, 60, 140, 220],
      };
      const neverRecalled = {
        id: 'obs_cold',
        sourceFloor: 10,
        salience: 0.4,
      };

      const actRehearsed = computeActRActivation(rehearsed, 300);
      const actCold = computeActRActivation(neverRecalled, 300);

      assert.ok(
        actRehearsed > actCold,
        `rehearsed (${actRehearsed}) must strictly exceed never-recalled (${actCold})`,
      );
    });

    it('3. Boundary safety: never returns NaN/Infinity and always stays in [0, 1]', () => {
      const edgeCases = [
        [{ sourceFloor: 100, recallFloors: [] }, 50],
        [{ sourceFloor: 100, recallFloors: [100] }, 100],
        [{ sourceFloor: -5, recallFloors: [-10, -1, Number.NaN] }, -20],
        [{ sourceFloor: undefined, recallFloors: [], salience: Number.NaN }, 0],
        [{ sourceFloor: 10, recallFloors: [10, Infinity], salience: Infinity }, Number.NaN],
        [null, 100],
      ];

      for (const [obs, floor] of edgeCases) {
        const val = computeActRActivation(obs, floor);
        assert.ok(Number.isFinite(val), `activation must be finite, got ${val}`);
        assert.ok(val >= 0 && val <= 1, `activation must be in [0, 1], got ${val}`);
      }
    });
  });

  describe('hybridLocalRetrieveObservations integration', () => {
    it('1. Flashbulb durability (Review Focus #2): 500-floor-old milestone outranks identical mundane observation and carries flashbulb tag', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_flashbulb', boundChatId: 'c_flashbulb' });
      ledger.lastArchivedFloor = 599;

      ledger.observations.push(
        {
          id: 'obs_mundane_100',
          sourceFloor: 100,
          category: 'event',
          knownBy: ['user', 'peer_a'],
          salience: 0.2,
          fact: '两人在白梅亭下约定交接密信。',
        },
        {
          id: 'obs_milestone_100',
          sourceFloor: 100,
          category: 'event',
          knownBy: ['user', 'peer_a'],
          salience: 0.95,
          fact: '两人在白梅亭下约定交接密信。',
        },
      );

      const results = hybridLocalRetrieveObservations('白梅亭 密信', ledger, {
        topK: 4,
        currentFloor: 600,
        recentSpineCount: 0,
      });

      assert.equal(results.length, 2);
      assert.equal(results[0].obs.id, 'obs_milestone_100');
      assert.equal(results[1].obs.id, 'obs_mundane_100');
      assert.ok(results[0].score > results[1].score, 'milestone score must strictly exceed mundane score');
      assert.ok(results[0].matchedBy.includes('flashbulb'), 'milestone must carry flashbulb matchedBy tag');
      assert.ok(!results[1].matchedBy.includes('flashbulb'), 'mundane observation must not carry flashbulb tag');
      assert.ok(Number.isFinite(results[0].recencyScore), 'recencyScore must remain present and finite');
      assert.ok(Number.isFinite(results[0].activationScore), 'activationScore must be present and finite');
      assert.ok(results[0].activationScore > results[1].activationScore);
    });

    it('2. ACT-R rehearsal boost: recalled observation outranks identical-match never-recalled observation at floor 300', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_rehearsal', boundChatId: 'c_rehearsal' });
      ledger.lastArchivedFloor = 299;

      ledger.observations.push(
        {
          id: 'obs_cold_10',
          sourceFloor: 10,
          category: 'event',
          knownBy: ['user'],
          salience: 0.4,
          fact: '青铜钥匙藏在钟楼阁楼的松动地砖下。',
        },
        {
          id: 'obs_rehearsed_10',
          sourceFloor: 10,
          category: 'event',
          knownBy: ['user'],
          salience: 0.4,
          recallFloors: [10, 60, 140, 220],
          fact: '青铜钥匙藏在钟楼阁楼的松动地砖下。',
        },
      );

      const results = hybridLocalRetrieveObservations('青铜钥匙 钟楼', ledger, {
        topK: 4,
        currentFloor: 300,
        recentSpineCount: 0,
      });

      assert.equal(results.length, 2);
      assert.equal(results[0].obs.id, 'obs_rehearsed_10');
      assert.equal(results[1].obs.id, 'obs_cold_10');
      assert.ok(results[0].activationScore > results[1].activationScore);
      assert.ok(results[0].score > results[1].score);
    });
  });

  describe('ledger-store salience persistence & recordObservationRecalls', () => {
    it('persists clamped salience and normalized recallFloors in applyObserverDelta', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_delta', boundChatId: 'c_delta' });
      const res = applyObserverDelta(ledger, 12, {
        frame: 'present',
        observations: [
          {
            id: 'obs_12_1',
            fact: '立下血誓永不背弃。',
            knownBy: ['user'],
            salience: 1.4,
            recallFloors: [12, 5, 12, -3, Number.NaN, 8.9],
          },
        ],
      });

      assert.equal(res.applied, true);
      const saved = ledger.observations.find(o => o.id === 'obs_12_1');
      assert.ok(saved);
      assert.equal(saved.salience, 1);
      assert.deepEqual(saved.recallFloors, [5, 8, 12]);
    });

    it('4. recordObservationRecalls deduplicates, caps to maxHistory, ignores invalid floors, and NEVER invalidates staticPrefixSnapshot', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_recall', boundChatId: 'c_recall' });
      const frozenSnapshot = {
        text: '<arc_ledger_static>frozen</arc_ledger_static>',
        checkpointFloor: 10,
        tokenEstimate: 10,
        generatedAt: 123456,
        reusedTurns: 3,
      };
      ledger.staticPrefixSnapshot = frozenSnapshot;
      ledger.observations.push({
        id: 'obs_a',
        sourceFloor: 2,
        fact: '旧约',
        knownBy: ['user'],
        recallFloors: [10, 20, 30],
      });

      // Invalid inputs return 0
      assert.equal(recordObservationRecalls(null, ['obs_a'], 40), 0);
      assert.equal(recordObservationRecalls(ledger, [], 40), 0);
      assert.equal(recordObservationRecalls(ledger, ['obs_a'], -1), 0);
      assert.equal(recordObservationRecalls(ledger, ['obs_a'], Number.NaN), 0);

      // Deduplicate & sort ascending
      assert.equal(recordObservationRecalls(ledger, ['obs_a'], 20, 4), 1);
      assert.deepEqual(ledger.observations[0].recallFloors, [10, 20, 30]);

      // Append & cap to maxHistory = 4
      assert.equal(recordObservationRecalls(ledger, ['obs_a'], 40, 4), 1);
      assert.deepEqual(ledger.observations[0].recallFloors, [10, 20, 30, 40]);

      assert.equal(recordObservationRecalls(ledger, ['obs_a'], 50.8, 4), 1);
      assert.deepEqual(ledger.observations[0].recallFloors, [20, 30, 40, 50]);

      // KV Cache static prefix snapshot must remain strictly untouched (same reference & text)
      assert.strictEqual(ledger.staticPrefixSnapshot, frozenSnapshot);
      assert.equal(ledger.staticPrefixSnapshot.text, '<arc_ledger_static>frozen</arc_ledger_static>');
    });
  });

  describe('compiler & write-agents integration', () => {
    it('documents optional salience 0.0~1.0 in buildObserverSystemPrompt', () => {
      const prompt = buildObserverSystemPrompt(true);
      assert.ok(prompt.includes('salience'), 'Observer system prompt should mention salience');
      assert.ok(prompt.includes('0.0~1.0') || prompt.includes('0.85~1.0'));
    });

    it('compileDynamicInjection records recalls when options.recordRecalls === true without invalidating staticPrefixSnapshot', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_comp', boundChatId: 'c_comp' });
      ledger.lastArchivedFloor = 30;
      const frozenSnapshot = {
        text: '<arc_ledger_static>keep-warm</arc_ledger_static>',
        checkpointFloor: 30,
        tokenEstimate: 12,
        generatedAt: 999,
        reusedTurns: 1,
      };
      ledger.staticPrefixSnapshot = frozenSnapshot;
      ledger.observations.push({
        id: 'obs_f2',
        sourceFloor: 2,
        category: 'promise',
        visibility: 'spoken',
        knownBy: ['user'],
        salience: 0.9,
        fact: '在雨夜城楼上把银质怀表交给了主角。',
      });

      const chat = Array.from({ length: 35 }, (_, idx) => ({
        name: idx % 2 === 0 ? 'User' : 'Alice',
        is_user: idx % 2 === 0,
        mes: idx === 2 ? '暴雨倾盆，他在城楼上郑重递过那枚银质怀表。' : `第${idx}楼日常对话。`,
      }));

      // Default (recordRecalls not enabled): does not mutate recallFloors
      compileDynamicInjection({
        ledger,
        latestUserText: '雨夜城楼 银质怀表',
        currentChatLength: chat.length,
        chat,
        options: { rawRecallMinScore: 0.1, currentFloor: 34 },
      });
      assert.equal(ledger.observations[0].recallFloors, undefined);

      // With recordRecalls: true -> records currentFloor 34 without touching staticPrefixSnapshot
      const out = compileDynamicInjection({
        ledger,
        latestUserText: '雨夜城楼 银质怀表',
        currentChatLength: chat.length,
        chat,
        options: { rawRecallMinScore: 0.1, currentFloor: 34, recordRecalls: true },
      });
      assert.ok(out.rawExcerptCount > 0, 'expected raw excerpt to be recalled');
      assert.deepEqual(ledger.observations[0].recallFloors, [34]);
      assert.strictEqual(ledger.staticPrefixSnapshot, frozenSnapshot);
    });

    it('truncateFromFloor prunes obs.recallFloors >= cutoff and deletes recallFloors when empty', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_trunc_recall', boundChatId: 'c_trunc_recall' });
      applyObserverDelta(ledger, 2, {
        frame: 'present',
        observations: [
          {
            id: 'obs_partial',
            fact: '部分回滚测试观察',
            knownBy: ['user'],
            recallFloors: [4, 7, 10, 15],
          },
          {
            id: 'obs_all_pruned',
            fact: '全部剪枝测试观察',
            knownBy: ['user'],
            recallFloors: [10, 12],
          },
        ],
      });

      truncateFromFloor(ledger, 10, { mode: 'delete' });

      const partial = ledger.observations.find(o => o.id === 'obs_partial');
      const allPruned = ledger.observations.find(o => o.id === 'obs_all_pruned');
      assert.deepEqual(partial.recallFloors, [4, 7], 'recallFloors >= cutoff must be pruned');
      assert.equal(allPruned.recallFloors, undefined, 'empty recallFloors after pruning must be deleted');
    });

    it('boolean salience: false and boolean recallFloors/currentFloor are ignored cleanly without coercing to 0', () => {
      const ledger = createEmptyLedger({ ledgerId: 'lg_bool_guard', boundChatId: 'c_bool_guard' });
      applyObserverDelta(ledger, 3, {
        frame: 'present',
        observations: [
          {
            id: 'obs_bool',
            fact: '布尔值防护测试',
            knownBy: ['user'],
            priority: 'high',
            salience: false,
            recallFloors: [true, false, 5],
          },
        ],
      });

      const saved = ledger.observations.find(o => o.id === 'obs_bool');
      assert.equal(saved.salience, undefined, 'boolean salience: false must not be stored as 0');
      assert.deepEqual(saved.recallFloors, [5], 'boolean entries in recallFloors must be ignored');
      assert.equal(inferObservationSalience({ salience: false, priority: 'high' }), 0.8);
      assert.equal(recordObservationRecalls(ledger, ['obs_bool'], false), 0, 'boolean currentFloor must be ignored');
      assert.equal(recordObservationRecalls(ledger, ['obs_bool'], true), 0, 'boolean currentFloor must be ignored');
    });
  });
});
