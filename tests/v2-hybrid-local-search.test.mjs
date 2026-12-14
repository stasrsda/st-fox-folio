import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  estimateTokens,
  extractSearchGrams,
  scoreQueryOverlap,
  localRetrieve,
  buildCompactEventCatalog,
  detectTemporalCue,
  hybridLocalRetrieveObservations,
} from '../src/local-search.js';
import { createEmptyLedger } from '../src/ledger-store.js';
import { createReadTools } from '../src/read-tools.js';

function assertAllFinite(results) {
  for (const item of results) {
    assert.ok(Number.isFinite(item.score), `score must be finite, got ${item.score}`);
    assert.ok(Number.isFinite(item.lexicalScore), `lexicalScore must be finite, got ${item.lexicalScore}`);
    assert.ok(Number.isFinite(item.graphScore), `graphScore must be finite, got ${item.graphScore}`);
    assert.ok(Number.isFinite(item.recencyScore), `recencyScore must be finite, got ${item.recencyScore}`);
    assert.ok(item.score >= 0, 'score must be non-negative');
    assert.ok(item.lexicalScore >= 0, 'lexicalScore must be non-negative');
    assert.ok(item.graphScore >= 0, 'graphScore must be non-negative');
    assert.ok(item.recencyScore >= 0 && item.recencyScore <= 1.0001, 'recencyScore must be in [0, 1]');
    assert.ok(Array.isArray(item.matchedBy), 'matchedBy must be an array');
  }
}

describe('detectTemporalCue', () => {
  it('detects Chinese and English recent-biased temporal cues', () => {
    const zh = detectTemporalCue('昨晚和刚刚茶馆里发生了什么？');
    assert.equal(zh.hasTemporalCue, true);
    assert.equal(zh.relativeBias, 'recent');
    assert.ok(zh.terms.includes('昨晚'));
    assert.ok(zh.terms.includes('刚刚'));

    const en = detectTemporalCue('What happened last night and yesterday?');
    assert.equal(en.hasTemporalCue, true);
    assert.equal(en.relativeBias, 'recent');
    assert.ok(en.terms.some(t => t.toLowerCase() === 'last night'));
    assert.ok(en.terms.some(t => t.toLowerCase() === 'yesterday'));
  });

  it('detects Chinese and English earlier-biased cues and general date patterns with unique terms', () => {
    const zh = detectTemporalCue('三日前和去年初遇的那天，三日前到底谁来了？');
    assert.equal(zh.hasTemporalCue, true);
    assert.equal(zh.relativeBias, 'earlier');
    assert.ok(zh.terms.includes('三日前'));
    assert.ok(zh.terms.includes('去年'));
    assert.ok(zh.terms.includes('初遇'));
    assert.equal(
      zh.terms.filter(t => t === '三日前').length,
      1,
      'duplicate matched terms must be deduplicated',
    );

    const en = detectTemporalCue('Back then, years ago, we met at the pier.');
    assert.equal(en.hasTemporalCue, true);
    assert.equal(en.relativeBias, 'earlier');
    assert.ok(en.terms.some(t => t.toLowerCase() === 'back then'));
    assert.ok(en.terms.some(t => t.toLowerCase() === 'years ago'));

    const general = detectTemporalCue('第三天初五的密谈');
    assert.equal(general.hasTemporalCue, true);
    assert.ok(general.terms.includes('第三天'));
    assert.ok(general.terms.includes('初五'));
  });

  it('returns neutral empty descriptor for empty, non-string, or non-temporal queries', () => {
    for (const input of ['', '   ', null, undefined, 42, {}, '茶馆里的玉佩和茶杯']) {
      const res = detectTemporalCue(input);
      assert.deepEqual(res, {
        hasTemporalCue: false,
        terms: [],
        relativeBias: 'any',
      });
    }
  });
});

describe('hybridLocalRetrieveObservations — Review Focus Pinned Tests', () => {
  it('1. BM25 IDF discrimination: rare term (玉佩 in 1/30) strictly outranks frequent filler (茶馆 in 15/30)', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_bm25', boundChatId: 'c_bm25' });
    ledger.lastArchivedFloor = 30;

    // 15 observations with frequent filler "茶馆"
    for (let i = 1; i <= 15; i++) {
      ledger.observations.push({
        id: `obs_tea_${i}`,
        sourceFloor: i,
        category: 'event',
        knownBy: ['user', 'peer_a'],
        fact: `众人在茶馆闲聊日常琐事编号${i}。`,
      });
    }
    // 14 unrelated observations
    for (let i = 16; i <= 29; i++) {
      ledger.observations.push({
        id: `obs_misc_${i}`,
        sourceFloor: i,
        category: 'event',
        knownBy: ['user'],
        fact: `集市南街行人来往如常记录${i}。`,
      });
    }
    // 1 observation with rare specific term "玉佩" (older floor to ensure IDF wins on merit, not recency)
    ledger.observations.push({
      id: 'obs_jade',
      sourceFloor: 5,
      category: 'secret',
      knownBy: ['user'],
      fact: '她悄悄把半枚残缺的玉佩藏进袖袋。',
    });

    const results = hybridLocalRetrieveObservations('茶馆 玉佩', ledger, {
      topK: 6,
      currentFloor: 31,
      recentSpineCount: 0,
    });

    assertAllFinite(results);
    assert.ok(results.length >= 2);
    assert.equal(results[0].obs.id, 'obs_jade', 'rare term 玉佩 must strictly outrank frequent filler 茶馆');

    const jadeHit = results.find(r => r.obs.id === 'obs_jade');
    const teaHit = results.find(r => r.obs.id.startsWith('obs_tea_'));
    assert.ok(jadeHit && teaHit);
    assert.ok(jadeHit.lexicalScore > teaHit.lexicalScore * 2, 'rare IDF lexicalScore must strongly exceed frequent filler');
    assert.ok(jadeHit.score > teaHit.score);
  });

  it('2. Entity co-occurrence PPR 2-hop diffusion: querying 沈墨 surfaces 青铜钥匙 obs with 0 direct overlap', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ppr', boundChatId: 'c_ppr' });
    ledger.peers = {
      peer_shen: { id: 'peer_shen', name: '沈墨', aliases: ['墨公子'], status: 'active' },
      peer_lin: { id: 'peer_lin', name: '林掌柜', aliases: [], status: 'active' },
    };
    ledger.lastArchivedFloor = 20;

    // Seed obs (direct match on 沈墨 + bridge entity 城南废窑)
    ledger.observations.push({
      id: 'obs_seed',
      sourceFloor: 10,
      category: 'event',
      knownBy: ['user', 'peer_shen'],
      fact: '沈墨独自前往城南废窑查看线索。',
    });
    // Intermediate obs linking 沈墨/城南废窑 with 青铜钥匙
    ledger.observations.push({
      id: 'obs_bridge',
      sourceFloor: 11,
      category: 'event',
      knownBy: ['user', 'peer_shen'],
      fact: '沈墨在城南废窑砖缝下取出了一把青铜钥匙。',
    });
    // Target obs: 0 direct overlap with 沈墨, connected via 青铜钥匙
    ledger.observations.push({
      id: 'obs_key_target',
      sourceFloor: 12,
      category: 'secret',
      knownBy: ['user'],
      fact: '那把青铜钥匙正是开启地下密室铁闸的唯一机关。',
    });
    // True 2-hop chain without 沈墨 on intermediate node:
    // obs_seed (沈墨 + 城南废窑) -> obs_mid_hop (城南废窑 + 虎符残片) -> obs_two_hop (虎符残片 + 调兵暗令)
    ledger.observations.push({
      id: 'obs_mid_hop',
      sourceFloor: 13,
      category: 'event',
      knownBy: ['user'],
      fact: '城南废窑地砖下还压着一块虎符残片。',
    });
    ledger.observations.push({
      id: 'obs_two_hop',
      sourceFloor: 14,
      category: 'secret',
      knownBy: ['user'],
      fact: '虎符残片背面的纹路记录着调兵暗令。',
    });

    // Unrelated distractors
    for (let i = 1; i <= 12; i++) {
      ledger.observations.push({
        id: `obs_noise_${i}`,
        sourceFloor: i,
        category: 'event',
        knownBy: ['user', 'peer_lin'],
        fact: `酒楼后厨采购青菜豆腐记账第${i}笔。`,
      });
    }

    const results = hybridLocalRetrieveObservations('沈墨', ledger, {
      topK: 6,
      currentFloor: 21,
      recentSpineCount: 0,
    });

    assertAllFinite(results);
    const keyHit = results.find(r => r.obs.id === 'obs_key_target');
    assert.ok(keyHit, 'obs_key_target (青铜钥匙) must surface via PPR diffusion');
    assert.equal(keyHit.lexicalScore, 0, 'obs_key_target has 0 direct lexical overlap with 沈墨');
    assert.ok(keyHit.graphScore > 0, 'obs_key_target must receive positive graphScore from PPR');
    assert.ok(keyHit.matchedBy.includes('graph'), 'matchedBy must include graph');

    const twoHopHit = results.find(r => r.obs.id === 'obs_two_hop');
    assert.ok(twoHopHit, '2-hop bridged obs_two_hop must also surface via PPR diffusion');
    assert.equal(twoHopHit.lexicalScore, 0);
    assert.ok(twoHopHit.graphScore > 0);
  });

  it('3. MMR diversity: near-duplicate observations are diversified so a distinct relevant observation enters Top-3', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_mmr', boundChatId: 'c_mmr' });
    ledger.lastArchivedFloor = 25;

    ledger.observations.push(
      {
        id: 'obs_dup_1',
        sourceFloor: 24,
        category: 'event',
        knownBy: ['user'],
        fact: '茶馆后院石桌下发现暗杀刺客遗落的毒针与黑布包袱。',
      },
      {
        id: 'obs_dup_2',
        sourceFloor: 23,
        category: 'event',
        knownBy: ['user'],
        fact: '茶馆后院石桌下发现暗杀刺客遗落的毒针和黑布包袱。',
      },
      {
        id: 'obs_dup_3',
        sourceFloor: 22,
        category: 'event',
        knownBy: ['user'],
        fact: '茶馆后院石桌下发现暗杀刺客遗落的毒针及黑布包袱。',
      },
      {
        id: 'obs_distinct',
        sourceFloor: 20,
        category: 'secret',
        knownBy: ['user'],
        fact: '暗杀行动的幕后金主其实是茶馆二楼账房先生私下雇佣的。',
      },
    );

    const results = hybridLocalRetrieveObservations('茶馆 暗杀', ledger, {
      topK: 3,
      currentFloor: 26,
      mmrLambda: 0.72,
      recentSpineCount: 0,
    });

    assertAllFinite(results);
    assert.equal(results.length, 3);
    const topIds = results.map(r => r.obs.id);
    assert.ok(
      topIds.includes('obs_distinct'),
      `MMR must elevate distinct relevant obs into Top-3, got: ${topIds.join(', ')}`,
    );
  });

  it('4. Recency half-life & recent spine: fresher equal-match outranks ancient, and recent spine preserves recent context without displacing #1', () => {
    // Part A: Recency half-life
    const recLedger = createEmptyLedger({ ledgerId: 'lg_rec', boundChatId: 'c_rec' });
    recLedger.observations.push(
      {
        id: 'obs_ancient',
        sourceFloor: 5,
        category: 'event',
        knownBy: ['user'],
        fact: '城西渡口停泊着一艘黑帆商船。',
      },
      {
        id: 'obs_fresh',
        sourceFloor: 95,
        category: 'event',
        knownBy: ['user'],
        fact: '城西渡口停泊着一艘黑帆商船。',
      },
    );

    const recResults = hybridLocalRetrieveObservations('黑帆商船', recLedger, {
      topK: 2,
      currentFloor: 100,
      halfLifeFloors: 80,
      recentSpineCount: 0,
    });
    assertAllFinite(recResults);
    assert.equal(recResults[0].obs.id, 'obs_fresh', 'fresher equal-match obs must outrank ancient obs');
    assert.ok(recResults[0].recencyScore > recResults[1].recencyScore);
    assert.ok(recResults[0].score > recResults[1].score);

    // Part B: Recent spine guarantee without displacing #1
    const spineLedger = createEmptyLedger({ ledgerId: 'lg_spine', boundChatId: 'c_spine' });
    spineLedger.observations.push(
      {
        id: 'obs_old_top',
        sourceFloor: 2,
        category: 'secret',
        pinned: true,
        knownBy: ['user'],
        fact: '皇城密档记载了玄铁龙印与御林军暗哨的完整交接秘闻。',
      },
      {
        id: 'obs_old_2',
        sourceFloor: 3,
        category: 'secret',
        pinned: true,
        knownBy: ['user'],
        fact: '玄铁龙印曾在太庙地宫由暗哨首领亲手封印保管。',
      },
      {
        id: 'obs_old_3',
        sourceFloor: 4,
        category: 'secret',
        pinned: true,
        knownBy: ['user'],
        fact: '御林军旧部为争夺玄铁龙印曾在西门爆发血战。',
      },
      {
        id: 'obs_old_4',
        sourceFloor: 5,
        category: 'secret',
        pinned: true,
        knownBy: ['user'],
        fact: '太监总管私藏了关于玄铁龙印下落的手抄密卷。',
      },
      {
        id: 'obs_recent_1',
        sourceFloor: 94,
        category: 'event',
        archived: false,
        knownBy: ['user'],
        fact: '今天街角茶客低声提起玄铁的传言。',
      },
      {
        id: 'obs_recent_2',
        sourceFloor: 97,
        category: 'event',
        archived: false,
        knownBy: ['user'],
        fact: '刚收到的字条上只写着龙印二字。',
      },
    );

    const spineResults = hybridLocalRetrieveObservations('玄铁龙印 密档 暗哨', spineLedger, {
      topK: 4,
      currentFloor: 100,
      recentSpineCount: 2,
      halfLifeFloors: 500, // keep old pinned hits high-scoring so recent spine actively protects recent obs
    });
    assertAllFinite(spineResults);
    assert.equal(spineResults.length, 4);
    assert.equal(spineResults[0].obs.id, 'obs_old_top', 'recent spine must NOT displace the #1 top hit');
    const recentIncluded = spineResults.filter(r => !r.obs.archived && (100 - r.obs.sourceFloor) <= 20);
    assert.equal(recentIncluded.length, 2, 'recent spine must preserve up to recentSpineCount matching recent unarchived obs');
  });

  it('5. Temporal cue protection: 昨晚 and 三日前 boost matching storyTime observations into results', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_temp', boundChatId: 'c_temp' });
    ledger.lastArchivedFloor = 100;

    for (let i = 1; i <= 10; i++) {
      ledger.observations.push({
        id: `obs_fill_${i}`,
        sourceFloor: 40 + i,
        storyTime: `第${i}日午后`,
        category: 'event',
        knownBy: ['user'],
        fact: `普通巡逻记录一切平静第${i}条。`,
      });
    }
    ledger.observations.push(
      {
        id: 'obs_three_days_ago',
        sourceFloor: 12,
        storyTime: '三日前·子时',
        category: 'event',
        knownBy: ['user'],
        fact: '两人立下口头约定不得泄露码头暗号。',
      },
      {
        id: 'obs_last_night',
        sourceFloor: 98,
        storyTime: '昨晚·亥时',
        category: 'event',
        knownBy: ['user'],
        fact: '窗外闪过一道黑影随后留下半片枯叶。',
      },
    );

    assert.equal(detectTemporalCue('三日前').hasTemporalCue, true);
    const earlierRes = hybridLocalRetrieveObservations('三日前到底定了什么约定', ledger, {
      topK: 4,
      currentFloor: 101,
    });
    assertAllFinite(earlierRes);
    const earlierHit = earlierRes.find(r => r.obs.id === 'obs_three_days_ago');
    assert.ok(earlierHit, '三日前 query must boost matching storyTime observation');
    assert.ok(earlierHit.matchedBy.includes('temporal'));

    assert.equal(detectTemporalCue('昨晚').hasTemporalCue, true);
    const recentRes = hybridLocalRetrieveObservations('昨晚发生了什么', ledger, {
      topK: 4,
      currentFloor: 101,
    });
    assertAllFinite(recentRes);
    const lastNightHit = recentRes.find(r => r.obs.id === 'obs_last_night');
    assert.ok(lastNightHit, '昨晚 query must boost matching storyTime observation');
    assert.ok(lastNightHit.matchedBy.includes('temporal'));
  });

  it('6. Degenerate inputs return [] cleanly with zero NaN/Infinity and no throws', () => {
    const populatedLedger = createEmptyLedger({ ledgerId: 'lg_deg', boundChatId: 'c_deg' });
    populatedLedger.observations.push(
      { id: 'obs_1', sourceFloor: 1, fact: '茶馆里有一只白猫。', knownBy: ['user'] },
      { id: 'obs_bad', sourceFloor: Number.NaN, fact: null, knownBy: null, verifiedQuotes: null },
    );

    assert.deepEqual(hybridLocalRetrieveObservations('', populatedLedger), []);
    assert.deepEqual(hybridLocalRetrieveObservations('！？...', populatedLedger), []);
    assert.deepEqual(hybridLocalRetrieveObservations('好', populatedLedger), []);
    assert.deepEqual(hybridLocalRetrieveObservations(null, populatedLedger), []);
    assert.deepEqual(hybridLocalRetrieveObservations(undefined, populatedLedger), []);
    assert.deepEqual(hybridLocalRetrieveObservations('茶馆', { observations: [] }), []);
    assert.deepEqual(hybridLocalRetrieveObservations('茶馆', null), []);
    assert.deepEqual(hybridLocalRetrieveObservations('茶馆', {}), []);

    // Malformed obs & null options still yield valid finite output for a matching query
    const res = hybridLocalRetrieveObservations('白猫', populatedLedger, {
      topK: null,
      currentFloor: null,
      mmrLambda: null,
      halfLifeFloors: null,
      recentSpineCount: null,
      temporalProtectedSlots: null,
      minLexicalOrGraph: null,
    });
    assertAllFinite(res);
    assert.equal(res.length, 1);
    assert.equal(res[0].obs.id, 'obs_1');
  });

  it('preserves all existing local-search exports', () => {
    assert.equal(typeof estimateTokens, 'function');
    assert.equal(typeof extractSearchGrams, 'function');
    assert.equal(typeof scoreQueryOverlap, 'function');
    assert.equal(typeof localRetrieve, 'function');
    assert.equal(typeof buildCompactEventCatalog, 'function');
  });
});

describe('read-tools executeSearchLedger hybrid graph integration', () => {
  it('blends hybridLocalRetrieveObservations into search_ledger and marks hybrid_graph in sources', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_rt_hybrid', boundChatId: 'c_rt' });
    ledger.peers = {
      peer_shen: { id: 'peer_shen', name: '沈墨', aliases: [], status: 'active' },
    };
    ledger.observations.push(
      {
        id: 'obs_rt_bridge',
        sourceFloor: 2,
        category: 'event',
        frame: 'present',
        knownBy: ['user', 'peer_shen'],
        fact: '沈墨把青铜钥匙藏进了石灯笼底座。',
      },
      {
        id: 'obs_rt_2hop',
        sourceFloor: 3,
        category: 'secret',
        frame: 'present',
        knownBy: ['user'],
        fact: '青铜钥匙可以打开后山密道的石门。',
      },
      {
        id: 'obs_rt_archived',
        sourceFloor: 1,
        category: 'event',
        frame: 'present',
        archived: true,
        knownBy: ['user', 'peer_shen'],
        fact: '沈墨早年在石灯笼旁留下过密文。',
      },
    );

    const { executeTool } = createReadTools({ ledger, chat: [] });

    // includeArchived: false must respect filter while still surfacing 2-hop active obs with hybrid_graph
    const activeRes = JSON.parse(await executeTool('search_ledger', { query: '沈墨' }));
    assert.equal(activeRes.query, '沈墨');
    assert.equal(activeRes.includeArchived, false);
    assert.ok(!activeRes.hits.some(h => h.id === 'obs_rt_archived'), 'archived obs must stay excluded when includeArchived is false');

    const graphHit = activeRes.hits.find(h => h.id === 'obs_rt_2hop');
    assert.ok(graphHit, '2-hop observation must be surfaced in search_ledger via hybrid graph retrieval');
    assert.ok(graphHit.sources.includes('hybrid_graph'), 'graph-boosted hit must include hybrid_graph in sources');
    assert.ok(Number.isFinite(graphHit.score) && graphHit.score > 0);
  });
});
