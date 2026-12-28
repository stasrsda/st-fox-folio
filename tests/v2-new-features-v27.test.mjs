import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { detectRecentRepetition } from '../src/anti-slop.js';
import { lintGeneratedReply } from '../src/consistency-linter.js';
import {
  scanMarkupBlocks,
  inferHeuristicBlockRole,
  applyBlockRulesToText,
  mergeBlockRules,
  classifyScannedBlocks,
} from '../src/block-classifier.js';
import { cleanFloorText } from '../src/regex-cleaner.js';
import {
  createEmptyLedger,
  applyObserverDelta,
  compactOldEpochsIntoSaga,
  diagnoseAndRepairLedger,
} from '../src/ledger-store.js';
import { runObserverBatch } from '../src/write-agents.js';
import {
  compileDynamicInjection,
  compileStaticPrefixSnapshot,
  selectPeerVoiceAnchors,
  listPeerVoiceCorpus,
} from '../src/compiler.js';
import { createReadTools } from '../src/read-tools.js';
import { createArcLedgerController } from '../index.js';

test('#1 Anti-Slop: zero-echo positive hint never repeats cliché words or negative prohibitions', () => {
  const recentFloors = [
    { floor: 1, isUser: false, text: '他喉结微动，眼中闪过一丝寒意，冷冷地看着桌上的茶盏，空气仿佛凝固了一般。' },
    { floor: 2, isUser: false, text: '他喉结微动，指节发白，眼中闪过一丝复杂，茶盏里的水已经彻底凉透了。' },
    { floor: 3, isUser: false, text: '他喉结微动，指节发白，嘴角勾起一抹冷笑，转身走向窗前不再多言。' },
    { floor: 4, isUser: false, text: '他喉结微动，眼中闪过一丝决绝，空气仿佛凝固，房间里安静得只剩下呼吸声。' },
  ];
  const res = detectRecentRepetition(recentFloors, { windowFloors: 6, minFloorHits: 3 });
  assert.equal(res.detected, true);
  assert.ok(res.diagnostics.microExprHits.length > 0);
  assert.ok(res.diagnostics.repeatedOpenings.length > 0);
  assert.ok(res.positiveHint.length > 0);

  // Strict Anti-Pink-Elephant check: zero echoed cliché words, zero negative prohibitions
  for (const forbidden of ['喉结', '指节', '眼中闪过', '空气仿佛', '嘴角勾起', '不要', '禁止', '严禁', '请勿']) {
    assert.ok(
      !res.positiveHint.includes(forbidden),
      `positiveHint must not contain "${forbidden}", got: ${res.positiveHint}`,
    );
  }

  // @D1 integration respects enableAntiSlop toggle
  const ledger = createEmptyLedger({ chatId: 'test-slop' });
  const chat = recentFloors.map((r) => ({ is_user: r.isUser, mes: r.text }));
  const d1On = compileDynamicInjection({
    ledger,
    chat,
    currentChatLength: chat.length,
    options: { enableAntiSlop: true },
  });
  const d1Off = compileDynamicInjection({
    ledger,
    chat,
    currentChatLength: chat.length,
    options: { enableAntiSlop: false },
  });
  assert.ok(d1On.text.includes('【叙事节奏参考】'));
  assert.ok(!d1Off.text.includes('【叙事节奏参考】'));
});

test('#2 Post-Generation Drift Alert: flags deceased peer speaking and destroyed item used (UI-only, 0 prompt injection)', () => {
  const ledger = createEmptyLedger({ chatId: 'test-drift' });
  ledger.peers.old_butler = {
    id: 'old_butler',
    name: '老管家周福',
    aliases: ['周福'],
    status: 'deceased',
    tier: 'active',
  };
  ledger.worldState = {
    location: '城南茶楼',
    tables: {
      items: [
        { name: '青铜密令', owner: 'user', status: 'destroyed' },
      ],
    },
  };

  const alerts = lintGeneratedReply({
    ledger,
    replyText: '老管家周福推门走了进来，笑着说道：“少爷，您收好这枚青铜密令。”你顺手取出青铜密令递给掌柜。',
  });
  assert.ok(alerts.length >= 1, `expected drift alerts, got ${JSON.stringify(alerts)}`);
  assert.ok(alerts.some((a) => String(a.message || a.title || '').includes('周福')));
});

test('#4 Peer Core Goals & Red Lines render in @D1 spotlight dossier', () => {
  const ledger = createEmptyLedger({ chatId: 'test-goals' });
  ledger.peers.su_wantang = {
    id: 'su_wantang',
    name: '苏晚棠',
    tier: 'core',
    status: 'active',
    location: '书房',
    goals: ['查清苏家灭门真相', '保住药铺基业'],
    redLines: ['背叛同门', '伤及无辜孩童'],
    currentMindset: '表面克制，实则试探',
    mindsetFloor: 10,
  };
  ledger.worldState = { location: '书房', presentPeers: ['su_wantang'] };
  const d1 = compileDynamicInjection({
    ledger,
    latestUserText: '我看向苏晚棠，问她药铺近况如何。',
    currentChatLength: 12,
  });
  assert.ok(d1.text.includes('核心诉求:查清苏家灭门真相；保住药铺基业'));
  assert.ok(d1.text.includes('底线忌讳:背叛同门；伤及无辜孩童'));
});

test('#3 Causal Multi-Hop + Floor-Range Timeline Search + World Evolution inspection', async () => {
  const ledger = createEmptyLedger({ chatId: 'test-causal' });
  ledger.observations.push(
    {
      id: 'obs_10',
      fact: '主角在城西破庙发现刻有家徽的残片',
      sourceFloor: 10,
      category: 'clue',
      salience: 0.9,
      causedBy: [],
      entities: ['破庙', '家徽'],
      knownBy: ['user'],
    },
    {
      id: 'obs_25',
      fact: '主角凭家徽残片质问账房先生，逼出密道地图',
      sourceFloor: 25,
      category: 'event',
      salience: 0.9,
      causedBy: ['obs_10'],
      entities: ['家徽', '账房先生', '密道'],
      knownBy: ['user'],
    },
    {
      id: 'obs_40',
      fact: '主角潜入密道夺回地契',
      sourceFloor: 40,
      category: 'event',
      salience: 0.9,
      causedBy: ['obs_25'],
      entities: ['密道', '地契'],
      knownBy: ['user'],
    },
  );
  ledger.worldState = {
    location: '城南',
    canonicalOverrides: [{ id: 'co_1', subject: '城西破庙', summary: '已被官府查封', floor: 30, active: true }],
    progressClocks: [{ id: 'clk_1', name: '官府追查进度', filled: 3, total: 6 }],
  };

  const tools = createReadTools({ ledger });

  // Floor range search
  const rangedRaw = await tools.executeTool('search_ledger', { query: '密道', floorRange: [20, 30], limit: 5 });
  const ranged = JSON.parse(rangedRaw);
  const hits = ranged.hits || ranged.results || ranged.matches || [];
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'obs_25');
  assert.ok(hits[0].causalLinks, 'expected causalLinks on matched observation');
  assert.ok(hits[0].causalLinks.causedBy.some((c) => c.id === 'obs_10'));
  assert.ok(hits[0].causalLinks.ledTo.some((c) => c.id === 'obs_40'));

  // World evolution inspection
  const inspectedRaw = await tools.executeTool('inspect_entities_and_tables', { includeWorldEvolution: true });
  const inspected = JSON.parse(inspectedRaw);
  assert.ok(inspected.worldEvolution);
  assert.equal(inspected.worldEvolution.canonicalOverrides.length, 1);
  assert.equal(inspected.worldEvolution.progressClocks.length, 1);
});

test('#7 Hierarchical Epoch-of-Epochs (sagas) compacts oldest 6 epochs when > 12 active epochs', () => {
  const ledger = createEmptyLedger({ chatId: 'test-saga' });
  for (let i = 1; i <= 14; i++) {
    ledger.epochs.push({
      id: `epoch_${i}`,
      title: `第${i}幕风波`,
      summary: `第${i}幕剧情总结，涉及城中势力变动。`,
      startFloor: (i - 1) * 10 + 1,
      endFloor: i * 10,
      obsIds: [`obs_${i}`],
    });
  }

  const res = compactOldEpochsIntoSaga(ledger, { minActiveEpochs: 12, foldCount: 6 });
  assert.ok(res.createdSagaId);
  assert.equal(res.foldedEpochIds.length, 6);
  assert.equal(ledger.sagas.length, 1);
  assert.equal(ledger.sagas[0].startFloor, 1);
  assert.equal(ledger.sagas[0].endFloor, 60);

  // Original epochs preserved with foldedIntoSagaId
  const foldedCount = ledger.epochs.filter((e) => e.foldedIntoSagaId === res.createdSagaId).length;
  assert.equal(foldedCount, 6);

  // @D0 renders saga + only unfolded epochs
  const snap = compileStaticPrefixSnapshot(ledger, { currentFloor: 150 });
  assert.ok(snap.text.includes('第1幕风波'));
  assert.ok(snap.text.includes('第14幕风波'));
});

test('Unified Semantic Block Classifier: scans 5 markup types, classifies via heuristics + LLM, respects userLocked, and separates channels in cleanFloorText', async () => {
  const rawFloor = [
    '<style>.card{color:red}</style>',
    '<div class="preset-timestamp">光绪十三年 · 霜降 · 酉时 · 城南茶楼</div>',
    '<img>苏晚棠:冷笑</img>',
    '<details><summary>思考简报</summary>这里是AI的内部思考规划，不能进正文。</details>',
    '<details><summary>苏晚棠的内心独白</summary>她其实早已看穿主角袖中藏着的银票，却故意装作不知。</details>',
    '<ta_zh>苏晚棠端起青瓷盏轻啜一口，眉眼不动声色：“公子今日来得倒是巧。”</ta_zh>',
    '```yaml\n角色状态:\n  苏晚棠好感: 42\n  主角银两: 180两\n```',
    '<mystery_box>某个卡片自定义的不明区块内容</mystery_box>',
  ].join('\n');

  const scanned = scanMarkupBlocks([rawFloor]);
  const keys = scanned.map((b) => b.key);
  assert.ok(keys.includes('html:style'));
  assert.ok(keys.includes('html:div.preset-timestamp'));
  assert.ok(keys.includes('img:img_inline'));
  assert.ok(keys.includes('details:思考简报'));
  assert.ok(keys.includes('details:苏晚棠的内心独白'));
  assert.ok(keys.includes('tag:ta_zh'));
  assert.ok(keys.includes('fence:yaml'));
  assert.ok(keys.includes('tag:mystery_box'));

  // Heuristic accuracy
  const byKey = Object.fromEntries(scanned.map((b) => [b.key, b]));
  assert.equal(inferHeuristicBlockRole(byKey['html:style']), 'drop');
  assert.equal(inferHeuristicBlockRole(byKey['html:div.preset-timestamp']), 'meta');
  assert.equal(inferHeuristicBlockRole(byKey['img:img_inline']), 'drop');
  assert.equal(inferHeuristicBlockRole(byKey['details:思考简报']), 'drop');
  assert.equal(inferHeuristicBlockRole(byKey['details:苏晚棠的内心独白']), 'inner_only');
  assert.equal(inferHeuristicBlockRole(byKey['tag:ta_zh']), 'unwrap');
  assert.equal(inferHeuristicBlockRole(byKey['fence:yaml']), 'state_panel');
  assert.equal(inferHeuristicBlockRole(byKey['tag:mystery_box']), null);

  // LLM classifies unknown tag + respects userLocked override
  const existingLocked = [
    { key: 'details:苏晚棠的内心独白', kind: 'details', match: '苏晚棠的内心独白', role: 'drop', userLocked: true },
  ];
  const mergedRules = await classifyScannedBlocks({
    scannedBlocks: scanned,
    existingRules: existingLocked,
    apiConfig: {
      customTransport: async () => JSON.stringify({
        classifications: [{ key: 'tag:mystery_box', role: 'state_panel' }],
      }),
    },
  });
  const ruleMap = Object.fromEntries(mergedRules.map((r) => [r.key, r]));
  assert.equal(ruleMap['tag:mystery_box']?.role, 'state_panel');
  // User lock preserved!
  assert.equal(ruleMap['details:苏晚棠的内心独白']?.role, 'drop');
  assert.equal(ruleMap['details:苏晚棠的内心独白']?.userLocked, true);

  // Now unlock inner_only and run full cleanFloorText
  const activeRules = mergeBlockRules(mergedRules, [
    { key: 'details:苏晚棠的内心独白', kind: 'details', match: '苏晚棠的内心独白', role: 'inner_only', fromUser: true },
  ]);
  const cleaned = cleanFloorText(rawFloor, { blockRules: activeRules });
  assert.ok(cleaned.text.includes('苏晚棠端起青瓷盏轻啜一口'));
  assert.ok(!cleaned.text.includes('内部思考规划'));
  assert.ok(!cleaned.text.includes('苏晚棠:冷笑'));
  assert.ok(!cleaned.text.includes('color:red'));
  assert.ok(!cleaned.text.includes('看穿主角袖中藏着的银票'));
  assert.equal(cleaned.extractedBlocks.meta.length, 1);
  assert.ok(cleaned.extractedBlocks.meta[0].includes('光绪十三年'));
  assert.equal(cleaned.extractedBlocks.statePanels.length, 2);
  assert.equal(cleaned.extractedBlocks.innerBlocks.length, 1);
  assert.ok(cleaned.extractedBlocks.innerBlocks[0].includes('袖中藏着的银票'));

  // Direct applyBlockRulesToText smoke
  const direct = applyBlockRulesToText(rawFloor, activeRules);
  assert.ok(direct.appliedRules.length >= 6);
});

test('#5 Ledger Health Diagnostics & Auto-Repair + Controller Import/Repair', async () => {
  const broken = createEmptyLedger({ chatId: 'test-repair' });
  broken.lastArchivedFloor = 5;
  broken.lastReflectorFloor = 99;
  broken.peers.ghost_merge = { id: 'ghost_merge', name: '阿福', status: 'merged', mergedInto: 'missing_peer' };
  broken.observations = [
    { id: 'obs_1', summary: '事件A', sourceFloor: 1, supersededBy: 'obs_missing_999' },
    { id: 'obs_2', summary: '事件B', sourceFloor: 2 },
  ];
  broken.relations = [
    { fromPeerId: 'ghost_merge', toPeerId: 'user', trust: 0.5 },
  ];
  broken.embeddingIndex = { obs_1: [0.1, 0.2], orphan_obs_999: [0.3, 0.4] };
  delete broken.sagas;

  const report = diagnoseAndRepairLedger(broken);
  assert.equal(report.ok, true);
  assert.ok(report.repairedCount >= 4, `expected >=4 repairs, got ${JSON.stringify(report)}`);
  assert.ok(Array.isArray(broken.sagas));
  assert.equal(broken.lastReflectorFloor, 5);
  assert.equal(broken.peers.ghost_merge.status, 'active');
  assert.equal(broken.observations[0].supersededBy, undefined);
  assert.ok(broken.relations[0].id);
  assert.equal(broken.embeddingIndex.orphan_obs_999, undefined);

  // Controller importFullLedger + runLedgerHealthRepair
  const ctrl = createArcLedgerController({ storage: null });
  const exportPayload = {
    schema: 'foxfolio-ledger-export-v1',
    ledger: broken,
  };
  const imp = await ctrl.importFullLedger(exportPayload);
  assert.equal(imp.ok, true);
  assert.equal(imp.obsCount, 2);
  const health = await ctrl.runLedgerHealthRepair();
  assert.equal(health.ok, true);
  assert.equal(health.report.repairedCount, 0);
});

test('#5 Real 203-floor save health check & @D0/@D1 compile sanity (if present on disk)', () => {
  const realSavePath = 'd:\\微信聊天记录\\xwechat_files\\wxid_xalg7jvcog9n22_8d4e\\msg\\file\\2026-12\\foxfolio-ledger-20261218-112959.json';
  if (!fs.existsSync(realSavePath)) return;
  const raw = JSON.parse(fs.readFileSync(realSavePath, 'utf8'));
  const ledger = raw.ledger || raw;
  const report = diagnoseAndRepairLedger(ledger);
  assert.equal(report.ok, true);
  const d0 = compileStaticPrefixSnapshot(ledger, { currentFloor: 205 });
  const d1 = compileDynamicInjection({ ledger, currentChatLength: 205 });
  assert.ok(d0.text.length > 100);
  assert.ok(d1.text.length > 50);
  assert.ok(!d1.text.includes('严禁读心'), '@D1 must not contain pink-elephant prohibition');
});

test('#6 Tab 2 Chronicle & Epistemic Perspective Switcher static verification', () => {
  const tabMemoryPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../src/ui/tab-memory.js');
  const tabMemorySrc = fs.readFileSync(tabMemoryPath, 'utf8');
  assert.ok(tabMemorySrc.includes('chronicle'));
  assert.ok(tabMemorySrc.includes('编年史'));
  assert.ok(tabMemorySrc.includes('误信视角'));
  assert.ok(tabMemorySrc.includes('盲区'));
});

test('Thread state machine: Observer receives activeThreads, upsert deduplicates by title, and diagnoseAndRepairLedger merges duplicate threads', async () => {
  const ledger = createEmptyLedger({ chatId: 'test-threads' });
  applyObserverDelta(ledger, 12, {
    frame: 'present',
    threads: [{ id: 'th_orig_1', title: '白桦林麻布与鹿毛盘问', status: 'open', knownBy: ['user'] }],
  });
  // Floor 14: AI emits same title with a different/omitted ID and status='resolved'
  applyObserverDelta(ledger, 14, {
    frame: 'present',
    threads: [{ id: 'th_new_2', title: '白桦林麻布与鹿毛盘问', status: 'resolved', knownBy: ['user'] }],
  });
  assert.equal(ledger.threads.length, 1, 'duplicate title should merge into existing thread');
  assert.equal(ledger.threads[0].id, 'th_orig_1');
  assert.equal(ledger.threads[0].status, 'resolved');
  assert.equal(ledger.threads[0].resolvedFloor, 14);

  // Add another active thread and verify Observer prompt receives activeThreads
  applyObserverDelta(ledger, 16, {
    frame: 'present',
    threads: [{ id: 'thr_hunt', title: '十日后大秋猎备战', status: 'open', knownBy: ['user'] }],
  });
  let capturedUserPrompt = '';
  const chat = Array.from({ length: 19 }, (_, i) => ({
    is_user: i % 2 === 1,
    mes: i === 18 ? '族长宣布十日后大秋猎正式开始。' : `第${i}楼正文内容。`,
  }));
  await runObserverBatch({
    ledger,
    chat,
    floors: [18],
    apiConfig: {
      customTransport: async ({ userPrompt }) => {
        capturedUserPrompt = userPrompt;
        return JSON.stringify({
          frame: 'present',
          observations: [{ id: 'obs_18_1', fact: '族长宣布大秋猎开始', visibility: 'spoken', knownBy: ['user'] }],
          threads: [{ id: 'thr_hunt', title: '十日后大秋猎备战', status: 'resolved' }],
        });
      },
    },
  });
  const parsedPrompt = JSON.parse(capturedUserPrompt);
  assert.ok(Array.isArray(parsedPrompt.activeThreads));
  assert.ok(parsedPrompt.activeThreads.some((t) => t.id === 'thr_hunt'));

  // Real user save deduplication check (if present on disk)
  const newSavePath = 'd:\\微信聊天记录\\xwechat_files\\wxid_xalg7jvcog9n22_8d4e\\msg\\file\\2026-12\\foxfolio-ledger-1798376345356.json';
  if (fs.existsSync(newSavePath)) {
    const raw = JSON.parse(fs.readFileSync(newSavePath, 'utf8'));
    const saveLedger = raw.ledger || raw;
    const beforeCount = saveLedger.threads.length;
    const rep = diagnoseAndRepairLedger(saveLedger);
    assert.equal(rep.ok, true);
    assert.ok(saveLedger.threads.length < beforeCount, 'expected duplicate threads to be merged');
    const linenThread = saveLedger.threads.find((t) => t.title === '白桦林麻布与鹿毛盘问');
    assert.equal(linenThread?.status, 'resolved', 'merged duplicate should preserve resolved status');
  }
});

test('Voice Corpus & Anchors: strictly extract quoted speech for user, stripping OOC instructions and action narration', () => {
  const ledger = createEmptyLedger({ chatId: 'test-user-quotes' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    observations: [
      {
        id: 'obs_u_ooc',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: '主角交代背景并推进剧情',
        verifiedQuotes: [
          { speaker: '白泽', text: '白泽是一只白毛雄性狐族战士，正在进行成年礼试炼', floor: 1, verified: true },
          { speaker: '白泽', text: '“我顺手救了一只母鹿，布条从他们那拿的”接下来继续成年礼剧情', floor: 13, verified: true },
          { speaker: '白泽', text: '“这才下午，时间还早”我把手抚上了她的肩头', floor: 31, verified: true },
          { speaker: '白泽', text: '我带着猎物回部落继续成年礼', floor: 11, verified: true },
        ],
      },
    ],
  });

  const corpus = listPeerVoiceCorpus(ledger, 'user', { userName: '白泽' });
  assert.equal(corpus.length, 2, `expected only 2 quoted spoken lines, got ${JSON.stringify(corpus)}`);
  const texts = corpus.map((c) => c.fullText);
  assert.ok(texts.includes('我顺手救了一只母鹿，布条从他们那拿的'));
  assert.ok(texts.includes('这才下午，时间还早'));
  for (const item of corpus) {
    assert.ok(!item.fullText.includes('接下来继续'), 'OOC instruction must be stripped');
    assert.ok(!item.fullText.includes('抚上了'), 'action narration must be stripped');
  }

  const anchors = selectPeerVoiceAnchors(ledger, 'user', { userName: '白泽' });
  assert.equal(anchors.length, 2);

  // Verify against user's real exported save if present
  const newSavePath = 'd:\\微信聊天记录\\xwechat_files\\wxid_xalg7jvcog9n22_8d4e\\msg\\file\\2026-12\\foxfolio-ledger-1798376345356.json';
  if (fs.existsSync(newSavePath)) {
    const raw = JSON.parse(fs.readFileSync(newSavePath, 'utf8'));
    const saveLedger = raw.ledger || raw;
    const realCorpus = listPeerVoiceCorpus(saveLedger, 'user', { userName: '白泽' });
    assert.ok(realCorpus.length >= 10, `expected protagonist quotes from both AI prose and user input, got ${realCorpus.length}`);
    assert.ok(realCorpus.some((item) => item.floor % 2 === 0), 'expected protagonist spoken lines extracted from AI prose floors');
    assert.ok(realCorpus.some((item) => item.fullText.includes('劈断过一根肋骨')), '#28 protagonist speech to 狐苍 should belong to user');
    assert.ok(realCorpus.some((item) => item.fullText.includes('现在认账了没')), '#20 protagonist speech to 狐霜 should belong to user');
    for (const item of realCorpus) {
      assert.ok(!item.fullText.includes('接下来'), `OOC leaked into user voice corpus: ${item.fullText}`);
      assert.ok(!item.fullText.includes('白泽是一只'), `setup OOC leaked into user voice corpus: ${item.fullText}`);
      assert.ok(!item.fullText.includes('我带着猎物'), `unquoted action leaked into user voice corpus: ${item.fullText}`);
      assert.ok(!item.fullText.includes('尖哨'), `inline term quote leaked into user voice corpus: ${item.fullText}`);
    }
    const huCangCorpus = listPeerVoiceCorpus(saveLedger, 'hu_cang', { userName: '白泽' });
    assert.ok(huCangCorpus.every((item) => !item.fullText.includes('劈断过一根肋骨')), 'protagonist line must not be attributed to 狐苍');
    const huShuangCorpus = listPeerVoiceCorpus(saveLedger, 'hu_shuang', { userName: '白泽' });
    assert.ok(huShuangCorpus.every((item) => !item.fullText.includes('现在认账了没')), 'protagonist line must not be attributed to 狐霜');
  }
});

test('Voice Corpus Attribution: subject-first beats object/attributive mentions and excludes vocative addressees', () => {
  const ledger = createEmptyLedger({ chatId: 'test-speaker-subject' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [
      { id: 'hu_lie', name: '狐烈', tier: 'core' },
      { id: 'hu_cang', name: '狐苍', tier: 'core' },
    ],
    observations: [
      {
        id: 'obs_subj_1',
        visibility: 'spoken',
        knownBy: ['user', 'hu_lie', 'hu_cang'],
        fact: '主角把面包递给狐烈并向狐苍禀报',
        verifiedQuotes: [
          { speaker: '大世界卡', text: '我把面包递给狐烈说：“吃这个，别饿着。”', floor: 1, verified: true },
          { speaker: '大世界卡', text: '你转过身，正色面向青石阶上的狐苍，高声请命，“父亲，东坡残豺刚被劈断肋骨。”', floor: 2, verified: true },
          { speaker: '大世界卡', text: '她凑近你耳边低声笑道：“白泽，你这人真怪。”', floor: 3, verified: true },
        ],
      },
    ],
  });

  const userCorpus = listPeerVoiceCorpus(ledger, 'user', { userName: '白泽' });
  const huLieCorpus = listPeerVoiceCorpus(ledger, 'hu_lie', { userName: '白泽' });
  const huCangCorpus = listPeerVoiceCorpus(ledger, 'hu_cang', { userName: '白泽' });

  assert.equal(userCorpus.length, 2, `expected 2 user quotes, got ${JSON.stringify(userCorpus)}`);
  assert.ok(userCorpus.some((q) => q.fullText.includes('吃这个')));
  assert.ok(userCorpus.some((q) => q.fullText.includes('东坡残豺')));
  assert.ok(userCorpus.every((q) => !q.fullText.includes('你这人真怪')), 'vocative addressee 白泽 must not be attributed as speaker');
  assert.equal(huLieCorpus.length, 0, 'object 狐烈 in 递给狐烈 must not steal user quote');
  assert.equal(huCangCorpus.length, 0, 'attributive 青石阶上的狐苍 must not steal user quote');
});
