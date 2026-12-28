import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEmptyLedger, applyObserverDelta, upsertCustomTableSchema, upsertCustomTableRow } from '../src/ledger-store.js';
import { createReadTools } from '../src/read-tools.js';
import { runObserverBatch, runStandaloneEpochCompaction } from '../src/write-agents.js';
import { compileStaticPrefixSnapshot, compileDynamicInjection } from '../src/compiler.js';
import { maskInnerOnlyBlocksInChatCopy } from '../src/block-classifier.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

test('#02 Dual-save epistemic isolation: mixed-floor rawFloorSnippet never leaks inner_only/private terms into public observation search', async () => {
  const ledger = createEmptyLedger({ boundChatId: 'epistemic_test' });
  ledger.peers.su_wantang = { id: 'su_wantang', name: '苏晚棠', tier: 'core', status: 'active' };
  ledger.observations.push(
    {
      id: 'obs_pub_10',
      sourceFloor: 10,
      fact: '苏晚棠给主角端来一杯热茶。',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'su_wantang'],
      frame: 'present',
    },
    {
      id: 'obs_inner_10',
      sourceFloor: 10,
      fact: '苏晚棠暗中在茶里下了王室秘毒乌头。',
      category: 'secret',
      visibility: 'inner_only',
      knownBy: ['su_wantang'],
      frame: 'present',
    },
    {
      id: 'obs_pub_11',
      sourceFloor: 11,
      fact: '两人来到城西青石桥散步。',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'su_wantang'],
      frame: 'present',
    },
  );

  const chat = Array.from({ length: 12 }, (_, i) => ({ is_user: i % 2 === 0, name: i % 2 === 0 ? '主角' : '苏晚棠', mes: `普通对话第${i}楼` }));
  chat[10] = {
    is_user: false,
    name: '苏晚棠',
    mes: '她端来一杯热茶。<ta_inner>她在茶里下了王室秘毒乌头。</ta_inner>',
  };
  chat[11] = {
    is_user: false,
    name: '苏晚棠',
    mes: '两人来到城西青石桥，桥边挂着一盏鎏金红灯笼。',
  };

  const tools = createReadTools({ ledger, chat });

  // Searching for the secret term on mixed floor 10 must NOT lexically match obs_pub_10 or return obs_inner_10
  const secretRes = JSON.parse(await tools.executeTool('search_ledger', { query: '王室秘毒乌头', limit: 10 }));
  const hit10 = (secretRes.hits || []).find(h => h.id === 'obs_pub_10');
  const hitInner10 = (secretRes.hits || []).find(h => h.id === 'obs_inner_10');
  assert.ok(!hit10 || !(hit10.sources || []).includes('lexical'), 'Public observation on mixed floor must not be lexically boosted by raw secret text');
  assert.equal(hitInner10, undefined, 'inner_only observation must never be returned by search_ledger');

  // Control: pure public floor 11 STILL gets rawFloorSnippet lexical recall
  const publicRes = JSON.parse(await tools.executeTool('search_ledger', { query: '鎏金红灯笼', limit: 10 }));
  const pubHit11 = (publicRes.hits || []).find(h => h.id === 'obs_pub_11');
  assert.ok(pubHit11 && (pubHit11.sources || []).includes('lexical'), 'Pure public floor should still lexically match via rawFloorSnippet');
});

test('#04 Epoch compaction excludes ALL private_to_subset observations (including category=event)', async () => {
  const ledger = createEmptyLedger({ boundChatId: 'epoch_priv_test' });
  ledger.peers.ailin = { id: 'ailin', name: '艾琳', tier: 'core', status: 'active' };
  const filler = '这是一段足够长的公开剧情记录，用于触发纪元压缩阈值，确保只有公开事件进入纪元摘要。'.repeat(6);
  ledger.observations.push(
    {
      id: 'obs_pub_1',
      sourceFloor: 1,
      fact: `公开事件一：${filler}`,
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'ailin'],
    },
    {
      id: 'obs_priv_2',
      sourceFloor: 2,
      fact: '私密事件：主角独自在密室偷走王冠并藏在床底。',
      category: 'event',
      visibility: 'private_to_subset',
      knownBy: ['user'],
    },
    {
      id: 'obs_pub_3',
      sourceFloor: 3,
      fact: `公开事件三：${filler}`,
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'ailin'],
    },
    {
      id: 'obs_pub_4',
      sourceFloor: 4,
      fact: `公开事件四：${filler}`,
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'ailin'],
    },
  );

  let capturedPrompt = '';
  const apiConfig = {
    customTransport: async ({ userPrompt }) => {
      capturedPrompt = String(userPrompt || '');
      return JSON.stringify({
        title: '测试纪元',
        summary: '公开事件汇总。',
        keyTurns: ['公开推进'],
        consequences: [],
      });
    },
  };

  const res = await runStandaloneEpochCompaction({
    ledger,
    currentFloor: 10,
    apiConfig,
    staticBudgetTokens: 120,
    expectedSessionToken: ledger.sessionToken,
  });

  assert.equal(res.ran, true, 'Epoch should be created from public observations');
  assert.ok(res.createdEpochId, 'createdEpochId should be returned');
  const createdEpoch = ledger.epochs.find(ep => ep.id === res.createdEpochId);
  assert.ok(createdEpoch, 'Created epoch should be stored on ledger.epochs');
  assert.ok(!capturedPrompt.includes('obs_priv_2'), 'private_to_subset event must NOT be sent to Epoch Compactor');
  assert.ok(!capturedPrompt.includes('偷走王冠'), 'private_to_subset fact must NOT leak into Epoch prompt');
  assert.ok(!createdEpoch.foldedObservationIds.includes('obs_priv_2'), 'private_to_subset must NOT be folded into public epoch');
});

test('#07 supersededBy auto-preserves outdated prior belief in replacer.beliefOverrides for uninformed peers and resolves cleanly', () => {
  const ledger = createEmptyLedger({ boundChatId: 'supersede_belief_test' });
  ledger.peers.ailin = { id: 'ailin', name: '艾琳', tier: 'core', status: 'active' };
  ledger.worldState.sceneState.presentPeers = ['user', 'ailin'];

  applyObserverDelta(
    ledger,
    100,
    {
      frame: 'present',
      observations: [
        {
          id: 'obs_100',
          fact: '皇帝在北境遇刺身亡。',
          category: 'event',
          visibility: 'spoken',
          knownBy: ['user', 'ailin'],
        },
      ],
    },
    { swipeId: 0 },
  );

  applyObserverDelta(
    ledger,
    150,
    {
      frame: 'present',
      observations: [
        {
          id: 'obs_150',
          fact: '皇帝其实假死脱身，暗中潜伏在南城。',
          category: 'secret',
          visibility: 'private_to_subset',
          knownBy: ['user'],
          supersedes: ['obs_100'],
        },
      ],
    },
    { swipeId: 0 },
  );

  const oldObs = ledger.observations.find(o => o.id === 'obs_100');
  const newObs = ledger.observations.find(o => o.id === 'obs_150');
  assert.equal(oldObs.supersededBy, 'obs_150');
  assert.ok(newObs.beliefOverrides?.ailin, 'Uninformed peer ailin must inherit outdated prior belief');
  assert.equal(newObs.beliefOverrides.ailin.content, '皇帝在北境遇刺身亡。');
  assert.equal(newObs.beliefOverrides.ailin.sourceType, 'outdated_prior_belief');

  const dyn = compileDynamicInjection({
    ledger,
    latestUserText: '艾琳，你觉得北境局势如何？',
    currentChatLength: 151,
    mode: 'pure_wide_prefix',
    options: { recentWindow: 12 },
  });
  assert.ok(
    dyn.text.includes('艾琳') && dyn.text.includes('皇帝在北境遇刺身亡'),
    '@D1 should render positive character perspective for ailin outdated prior belief',
  );

  // Now ailin learns the truth
  applyObserverDelta(
    ledger,
    160,
    {
      frame: 'present',
      observations: [],
      resolvesBeliefs: [{ obsId: 'obs_150', peerIds: ['ailin'] }],
    },
    { swipeId: 0 },
  );

  assert.equal(newObs.beliefOverrides?.ailin, undefined, 'resolvesBeliefs should clear ailin beliefOverride');
  assert.ok(newObs.knownBy.includes('ailin'), 'resolvesBeliefs should add ailin to knownBy');
});

test('#03 Stale swipe race: Observer skips committing if chat[floor].swipe_id changed mid-flight', async () => {
  const ledger = createEmptyLedger({ boundChatId: 'swipe_race_test' });
  const chat = [
    { is_user: true, name: '主角', mes: '你好', swipe_id: 0 },
    { is_user: false, name: '艾琳', mes: '初版回复：我答应你。', swipe_id: 0 },
  ];

  const apiConfig = {
    customTransport: async () => {
      // Simulate user swiping floor 1 while Observer LLM request is in-flight
      chat[1].swipe_id = 1;
      chat[1].mes = '第二版回复：我拒绝你。';
      return JSON.stringify({
        frame: 'present',
        observations: [
          { fact: '艾琳答应了主角的请求。', category: 'event', visibility: 'spoken', knownBy: ['user', 'ailin'] },
        ],
      });
    },
  };

  const res = await runObserverBatch({
    ledger,
    chat,
    floors: [1],
    apiConfig,
    expectedSessionToken: ledger.sessionToken,
  });

  assert.deepEqual(res.processedFloors, [], 'Stale swipe floor must not be committed');
  assert.equal(ledger.observations.length, 0, 'No observation from stale swipe should enter ledger');
});

test('#06 maskInnerOnlyBlocksInChatCopy strips inner_only blocks non-destructively with zero placeholder markers', () => {
  const ledger = createEmptyLedger({ boundChatId: 'mask_inner_test' });
  ledger.blockRules = [
    {
      key: 'details:角色心声',
      kind: 'details',
      match: '角色心声',
      role: 'inner_only',
      userLocked: true,
    },
  ];

  const originalMes = '苏晚棠微笑着递过茶盏。\n<ta_inner>她暗想：只要喝下这杯就大功告成了。</ta_inner>\n<details><summary>角色心声</summary>绝对不能让他发现袖中匕首。</details>\n“请用茶。”';
  const chat = [
    { is_user: true, name: '主角', mes: '多谢姑娘。' },
    { is_user: false, name: '苏晚棠', mes: originalMes },
  ];

  const { maskedChat, maskedCount } = maskInnerOnlyBlocksInChatCopy(chat, ledger, { keepRecentFloors: 16 });

  assert.equal(maskedCount, 1);
  assert.equal(chat[1].mes, originalMes, 'Original ctx.chat message must NEVER be mutated');
  assert.notEqual(maskedChat[1], chat[1], 'Modified entry must be cloned');
  assert.ok(maskedChat[1].mes.includes('苏晚棠微笑着递过茶盏'), 'Public prose must be preserved');
  assert.ok(maskedChat[1].mes.includes('请用茶'), 'Public dialogue must be preserved');
  assert.ok(!maskedChat[1].mes.includes('大功告成'), 'Built-in <ta_inner> must be stripped');
  assert.ok(!maskedChat[1].mes.includes('袖中匕首'), 'blockRules inner_only <details> must be stripped');
  assert.ok(!/秘密|隐藏|不可见|遮罩/.test(maskedChat[1].mes), 'Must leave ZERO pink-elephant placeholder markers');
});

test('#09 @D0 static prefix preserves Priority-1 sagas and epochs under heavy 500-floor / 30-peer / 5-table load', () => {
  const ledger = createEmptyLedger({ boundChatId: 'budget_stress_test' });
  ledger.sagas = [
    { id: 'saga_1', title: '北境烽烟卷', startFloor: 0, endFloor: 200, summary: '北境军变与皇室分裂的开端。' },
    { id: 'saga_2', title: '南城暗涌卷', startFloor: 201, endFloor: 400, summary: '各方势力齐聚南城争夺玉玺。' },
  ];
  ledger.epochs = [
    { id: 'ep_1', title: '密室盟约', startFloor: 401, endFloor: 450, summary: '主角与艾琳在密室结盟。' },
    { id: 'ep_2', title: '港口突围', startFloor: 451, endFloor: 500, summary: '众人乘夜船撤离南城港口。' },
  ];

  for (let i = 0; i < 30; i++) {
    const pid = `peer_${i}`;
    ledger.peers[pid] = {
      id: pid,
      name: `角色${i}`,
      tier: i < 5 ? 'core' : 'recurring',
      status: 'active',
      summary: `这是角色${i}的详细背景档案与性格特点描述。`.repeat(4),
    };
  }
  for (let t = 0; t < 5; t++) {
    const tid = `tbl_${t}`;
    upsertCustomTableSchema(ledger, {
      tableId: tid,
      name: `自定义表${t}`,
      primaryKey: 'name',
      columns: ['name', 'detail'],
      injectToStatic: true,
    });
    for (let r = 0; r < 20; r++) {
      upsertCustomTableRow(ledger, tid, {
        name: `条目${t}_${r}`,
        detail: `详细属性与历史沿革记录${t}_${r}`.repeat(4),
      });
    }
  }
  for (let o = 0; o < 60; o++) {
    ledger.observations.push({
      id: `obs_${o}`,
      sourceFloor: 501 + o,
      fact: `近期事件第${o}条：城中发生重要动向与人物交锋记录。`.repeat(3),
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user'],
    });
  }

  const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 6000, currentChatLength: 570 });
  assert.ok(snap.text.includes('北境烽烟卷'), 'Saga 1 must be preserved under tight 6000t budget');
  assert.ok(snap.text.includes('南城暗涌卷'), 'Saga 2 must be preserved under tight 6000t budget');
  assert.ok(snap.text.includes('密室盟约'), 'Epoch 1 must be preserved under tight 6000t budget');
  assert.ok(snap.text.includes('港口突围'), 'Epoch 2 must be preserved under tight 6000t budget');
});

test('#01 & #06 structural verification: recall cache key includes presentPeers/latestSwipe and UI switch warns about KV Cache', () => {
  const indexSrc = fs.readFileSync(path.join(rootDir, 'index.js'), 'utf8');
  const modalsSrc = fs.readFileSync(path.join(rootDir, 'src', 'ui', 'modals-tools.js'), 'utf8');

  assert.ok(indexSrc.includes('pp:${presentPeersKey}|f:${anchorFloor}|sw:${anchorSwipeId}'), 'buildRecallCacheKey must include presentPeers and anchor swipe_id');
  assert.ok(indexSrc.includes('maskRecentInnerBlocks: false'), 'maskRecentInnerBlocks must default to false');
  assert.ok(modalsSrc.includes('arc-cfg-mask-inner'), 'modals-tools.js must render #arc-cfg-mask-inner switch');
  assert.ok(modalsSrc.includes('KV Cache'), 'UI switch must clearly warn that enabling it invalidates KV Cache savings');
});
