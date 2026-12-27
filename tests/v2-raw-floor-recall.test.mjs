import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  selectRawFloorExcerpts,
  compileDynamicInjection,
  getOrRefreshStaticPrefix,
} from '../src/compiler.js';
import { createEmptyLedger } from '../src/ledger-store.js';
import {
  createArcLedgerController,
  STATIC_PROMPT_KEY,
  DYNAMIC_PROMPT_KEY,
} from '../index.js';

function buildRawRecallFixture() {
  const ledger = createEmptyLedger({ ledgerId: 'lg_raw_recall', boundChatId: 'chat_raw_1' });

  ledger.peers.p_su = {
    id: 'p_su',
    name: '苏清寒',
    aliases: ['清寒'],
    tier: 'core',
    status: 'active',
    mergedInto: null,
    factionIds: [],
    currentLocationId: 'loc_inn',
    sourceFloor: 1,
    lastSeenFloor: 24,
    mentionCount: 10,
    interactionCount: 8,
    summary: '冷面女剑客',
    currentMindset: '警惕戒备',
    epistemicNotes: [],
  };
  ledger.peers.p_lin = {
    id: 'p_lin',
    name: '林无咎',
    aliases: [],
    tier: 'recurring',
    status: 'active',
    mergedInto: null,
    factionIds: [],
    currentLocationId: 'loc_dock',
    sourceFloor: 2,
    lastSeenFloor: 20,
    mentionCount: 6,
    interactionCount: 5,
    summary: '密探情报贩',
    currentMindset: '静观其变',
    epistemicNotes: [],
  };
  ledger.peers.p_shadow = {
    id: 'p_shadow',
    name: '影阁暗桩',
    aliases: [],
    tier: 'recurring',
    status: 'active',
    mergedInto: null,
    factionIds: [],
    currentLocationId: 'loc_cellar',
    sourceFloor: 3,
    lastSeenFloor: 6,
    mentionCount: 3,
    interactionCount: 2,
    summary: '潜伏在地下密室的暗桩',
    currentMindset: '秘密行事',
    epistemicNotes: [],
  };

  ledger.worldState.sceneState = {
    storyTime: '霜降子夜',
    location: '青石镇客栈二楼',
    presentPeers: ['p_su'],
    atmosphere: '雨声沥沥，灯火摇曳',
    ongoingActivity: '围炉对谈',
  };

  // lastArchivedFloor = 24, recentWindow = 12 => cutoff = 12 (floors 0..12 are out-of-window, 13..24 are in-window)
  ledger.lastArchivedFloor = 24;

  ledger.observations = [
    {
      id: 'obs_f2_jade',
      sourceFloor: 2,
      storyTime: '三日前雪夜',
      frame: 'present',
      category: 'pledge',
      visibility: 'spoken',
      knownBy: ['user', 'p_su'],
      fact: '苏清寒在残月古渡交出半块玄冰玉佩并立下护送誓约',
      claims: [],
      verifiedQuotes: [{ speaker: 'p_su', text: '玄冰玉佩为凭，北境相见。', verified: true, floor: 2 }],
      priority: 'high',
      pinned: false,
      archived: true,
    },
    {
      id: 'obs_f4_inner',
      sourceFloor: 4,
      storyTime: '两日前午后',
      frame: 'present',
      category: 'secret',
      visibility: 'inner_only',
      knownBy: ['p_su'],
      fact: '苏清寒暗自盘算若朱砂印暴露便立刻灭口逃往南疆',
      claims: [],
      verifiedQuotes: [],
      priority: 'high',
      pinned: false,
      archived: true,
    },
    {
      id: 'obs_f6_offscreen',
      sourceFloor: 6,
      storyTime: '两日前深夜',
      frame: 'present',
      category: 'secret',
      visibility: 'spoken',
      knownBy: ['p_shadow', 'p_lin'],
      fact: '影阁暗桩与林无咎在地下暗窖秘密交接毒药青莲散',
      claims: [],
      verifiedQuotes: [],
      priority: 'high',
      pinned: false,
      archived: true,
    },
    {
      id: 'obs_f8_user_only',
      sourceFloor: 8,
      storyTime: '昨夜亥时',
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user'],
      fact: '主角独自在城隍庙香炉底取走赤铜密函与青铜钥匙',
      claims: [],
      verifiedQuotes: [],
      beliefOverrides: {
        p_su: {
          content: '城隍庙早已空无一物，密函早被官府焚毁',
          sourceType: 'rumor',
          sourcePeerId: 'p_lin',
          floor: 9,
        },
      },
      priority: 'high',
      pinned: false,
      archived: true,
    },
    {
      id: 'obs_f18_recent',
      sourceFloor: 18,
      storyTime: '方才',
      frame: 'present',
      category: 'event',
      visibility: 'spoken',
      knownBy: ['user', 'p_su'],
      fact: '客栈掌柜端来温热的桂花酿并提及银霜剑鞘的传闻',
      claims: [],
      verifiedQuotes: [],
      priority: 'high',
      pinned: false,
      archived: false,
    },
  ];

  // Build 26-floor chat array (0..25)
  const chat = Array.from({ length: 26 }, (_, idx) => ({
    name: idx % 2 === 0 ? '苏清寒' : 'User',
    is_user: idx % 2 === 1,
    mes: `第${idx}楼常规过场对话内容。`,
  }));

  chat[2] = {
    name: '苏清寒',
    is_user: false,
    mes: [
      '<think>此处为模型内部思考草稿，绝不应泄露进原文回捞。</think>',
      '<thought>另一段不可见思维链。</thought>',
      '<style>.status-card { color: red; }</style>',
      '<script>window.__evil = 1;</script>',
      '残月古渡的风雪刮得灯笼剧烈摇晃。苏清寒站在渡口石阶尽头，指尖微颤却依旧稳稳按在剑柄上。',
      '',
      '她自袖中取出半块刻满霜纹的玄冰玉佩，郑重放进你的掌心，低声道：「玄冰玉佩为凭，北境相见。若我先一步折在关外，便凭此物去寒山阁找我师兄。」',
      '<UpdateVariable>{"affection": 72}</UpdateVariable>',
      '<JSONPatch>[{"op":"replace","path":"/items/jade","value":true}]</JSONPatch>',
      '<VariableUpdate>jade_received=1</VariableUpdate>',
    ].join('\n'),
  };

  chat[4] = {
    name: '苏清寒',
    is_user: false,
    mes: '（苏清寒垂眸心想：若朱砂印暴露，便立刻灭口逃往南疆，绝不能留活口。）',
  };

  chat[6] = {
    name: '影阁暗桩',
    is_user: false,
    mes: '地下暗窖潮湿阴冷，影阁暗桩把瓷瓶推给林无咎：「这瓶青莲散无色无味，三日后动手。」',
  };

  chat[8] = {
    name: '旁白',
    is_user: false,
    mes: '夜深人静时，你独自潜入城隍庙大殿，掀开供桌前的旧香炉底座，摸出了用油纸封好的赤铜密函与一枚锈迹斑斑的青铜钥匙。',
  };

  chat[18] = {
    name: '客栈掌柜',
    is_user: false,
    mes: '掌柜笑眯眯地把两坛温热桂花酿摆上桌，压低声音说起了银霜剑鞘的传闻。',
  };

  return { ledger, chat };
}

describe('Selective knownBy-Gated Raw-Floor Story Injection (@D1)', () => {
  it('1. High-confidence match on an out-of-window archived floor injects complete multi-paragraph prose while stripping non-story tags', () => {
    const { ledger, chat } = buildRawRecallFixture();

    const dyn = compileDynamicInjection({
      ledger,
      chat,
      latestUserText: '我摸了摸怀里的玄冰玉佩，问苏清寒还记不记得残月古渡那夜的誓约？',
      currentChatLength: chat.length,
      mode: 'pure_wide_prefix',
      options: {
        recentWindow: 12,
        rawRecallMaxFloors: 2,
        rawRecallMaxChars: 18000,
      },
    });

    assert.equal(dyn.rawExcerptCount, 1);
    assert.deepEqual(dyn.rawExcerptFloors, [2]);
    assert.ok(dyn.text.includes('【精准回捞旧楼原文】'), 'must include raw excerpt section heading');
    assert.ok(dyn.text.includes('<recalled_raw_excerpts>'), 'must open <recalled_raw_excerpts>');
    assert.ok(dyn.text.includes('</recalled_raw_excerpts>'), 'must close </recalled_raw_excerpts>');
    assert.ok(dyn.text.includes('[第2楼 · 苏清寒]'), 'must include floor and speaker header');

    // Complete multi-paragraph prose preserved verbatim
    assert.ok(
      dyn.text.includes('残月古渡的风雪刮得灯笼剧烈摇晃。苏清寒站在渡口石阶尽头，指尖微颤却依旧稳稳按在剑柄上。'),
      'first paragraph must remain intact',
    );
    assert.ok(
      dyn.text.includes('她自袖中取出半块刻满霜纹的玄冰玉佩，郑重放进你的掌心，低声道：「玄冰玉佩为凭，北境相见。若我先一步折在关外，便凭此物去寒山阁找我师兄。」'),
      'second paragraph must remain intact',
    );

    // Non-story tags strictly stripped
    for (const forbidden of [
      '<think>',
      '模型内部思考草稿',
      '<thought>',
      '另一段不可见思维链',
      '<UpdateVariable>',
      '"affection": 72',
      '<JSONPatch>',
      '/items/jade',
      '<VariableUpdate>',
      'jade_received=1',
      '<style>',
      '.status-card',
      '<script>',
      'window.__evil',
    ]) {
      assert.ok(!dyn.text.includes(forbidden), `must strip non-story content: ${forbidden}`);
    }
  });

  it('2. Floors inside the recent live window (floor > lastArchivedFloor - recentWindow) are NEVER duplicated', () => {
    const { ledger, chat } = buildRawRecallFixture();
    // Floor 18 is > cutoff (24 - 12 = 12), so querying directly for floor 18 must return 0 raw excerpts
    const excerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '掌柜刚才端来的桂花酿和银霜剑鞘的传闻是怎么回事？',
      presentPeers: ['p_su'],
      recentWindow: 12,
      maxFloors: 2,
      maxChars: 18000,
    });

    assert.equal(excerpts.length, 0, 'in-window floor 18 must never be recalled as raw excerpt');

    const dyn = compileDynamicInjection({
      ledger,
      chat,
      latestUserText: '掌柜刚才端来的桂花酿和银霜剑鞘的传闻是怎么回事？',
      currentChatLength: chat.length,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });

    assert.equal(dyn.rawExcerptCount, 0);
    assert.deepEqual(dyn.rawExcerptFloors, []);
    assert.ok(!dyn.text.includes('<recalled_raw_excerpts>'));
  });

  it('3. Epistemic gate excludes inner_only & off-screen NPC secret floors, and attaches explicit warning + misbelief for user-only floor when uninformed NPC is present', () => {
    const { ledger, chat } = buildRawRecallFixture();

    // 3a. inner_only floor (floor 4) MUST be excluded even when p_su is present
    const innerExcerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '朱砂印如果暴露了，是不是打算灭口逃往南疆？',
      presentPeers: ['p_su'],
      recentWindow: 12,
    });
    assert.equal(innerExcerpts.length, 0, 'inner_only floor must be strictly excluded');

    // 3b. off-screen NPC secret floor (floor 6, knownBy: [p_shadow, p_lin]) MUST be excluded when presentPeers = [p_su]
    const offscreenExcerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '地下暗窖里影阁暗桩和林无咎交接的毒药青莲散在哪里？',
      presentPeers: ['p_su'],
      recentWindow: 12,
    });
    assert.equal(offscreenExcerpts.length, 0, 'off-screen NPC secret floor with zero overlap with presentPeers U {user} must be excluded');

    // 3c. user-only floor (floor 8, knownBy: ['user']) when p_su is present -> INCLUDED with explicit warning + beliefOverride
    const userSecretExcerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '我低头确认怀里从城隍庙香炉底取走的赤铜密函和青铜钥匙还在。',
      presentPeers: ['p_su'],
      recentWindow: 12,
    });
    assert.equal(userSecretExcerpts.length, 1, 'user-known floor must be eligible');
    assert.equal(userSecretExcerpts[0].floor, 8);
    assert.ok(
      userSecretExcerpts[0].epistemicWarning.includes('⚠️ 仅[user]知晓，[苏清寒]处于该信息之外，请依其已知视角互动'),
      `expected explicit epistemic warning, got: ${userSecretExcerpts[0].epistemicWarning}`,
    );
    assert.ok(
      userSecretExcerpts[0].epistemicWarning.includes('其中[苏清寒]误信「城隍庙早已空无一物，密函早被官府焚毁」'),
      `expected beliefOverride mention in warning, got: ${userSecretExcerpts[0].epistemicWarning}`,
    );

    const dyn = compileDynamicInjection({
      ledger,
      chat,
      latestUserText: '我低头确认怀里从城隍庙香炉底取走的赤铜密函和青铜钥匙还在。',
      currentChatLength: chat.length,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });
    assert.equal(dyn.rawExcerptCount, 1);
    assert.deepEqual(dyn.rawExcerptFloors, [8]);
    assert.ok(dyn.text.includes('⚠️ 仅[user]知晓，[苏清寒]处于该信息之外，请依其已知视角互动'));
    assert.ok(dyn.text.includes('赤铜密函与一枚锈迹斑斑的青铜钥匙'));
  });

  it('4. getOrRefreshStaticPrefix remains 100% byte-identical when raw-floor recall fires in @D1', () => {
    const { ledger, chat } = buildRawRecallFixture();

    const firstStatic = getOrRefreshStaticPrefix(ledger, { budgetPreset: 'standard', recentWindow: 12 });
    const frozenTextBefore = firstStatic.snapshot.text;
    assert.ok(frozenTextBefore.includes('<arc_ledger_static>'));
    assert.ok(!frozenTextBefore.includes('<recalled_raw_excerpts>'));

    // Fire raw-floor recall in @D1
    const dyn = compileDynamicInjection({
      ledger,
      chat,
      latestUserText: '玄冰玉佩与残月古渡的护送誓约',
      currentChatLength: chat.length,
      mode: 'pure_wide_prefix',
      options: { recentWindow: 12 },
    });
    assert.equal(dyn.rawExcerptCount, 1);
    assert.ok(dyn.text.includes('<recalled_raw_excerpts>'));

    // Static prefix on subsequent turn must be 100% byte-identical and NOT rebuilt
    const secondStatic = getOrRefreshStaticPrefix(ledger, { budgetPreset: 'standard', recentWindow: 12 });
    assert.equal(secondStatic.rebuilt, false);
    assert.strictEqual(secondStatic.snapshot.text, frozenTextBefore, 'static prefix MUST remain byte-identical');
    assert.ok(!secondStatic.snapshot.text.includes('<recalled_raw_excerpts>'));
  });

  it('5. enableRawFloorRecall: false injects zero raw excerpts', () => {
    const { ledger, chat } = buildRawRecallFixture();

    const dyn = compileDynamicInjection({
      ledger,
      chat,
      latestUserText: '我摸了摸怀里的玄冰玉佩，问苏清寒还记不记得残月古渡那夜的誓约？',
      currentChatLength: chat.length,
      mode: 'pure_wide_prefix',
      options: {
        recentWindow: 12,
        enableRawFloorRecall: false,
      },
    });

    assert.equal(dyn.rawExcerptCount, 0);
    assert.deepEqual(dyn.rawExcerptFloors, []);
    assert.ok(!dyn.text.includes('【精准回捞旧楼原文】'));
    assert.ok(!dyn.text.includes('<recalled_raw_excerpts>'));
  });

  it('6. Respects maxChars truncation with clean marker and wires defaults into index.js controller', async () => {
    const { ledger, chat } = buildRawRecallFixture();

    const truncated = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '玄冰玉佩与残月古渡的护送誓约',
      presentPeers: ['p_su'],
      recentWindow: 12,
      maxFloors: 2,
      maxChars: 45,
    });
    assert.equal(truncated.length, 1);
    assert.ok(truncated[0].text.length <= 45, `expected length <= 45, got ${truncated[0].text.length}`);
    assert.ok(truncated[0].text.endsWith('…(已达单次原文上限截断)'));

    // Verify host controller default settings & @D1 injection via onGenerateInterceptor
    const injectedPrompts = {};
    const mockCtx = {
      chatId: 'chat_raw_1',
      chatMetadata: {
        arc_ledger_ref: {
          ledgerId: ledger.ledgerId,
          boundChatId: 'chat_raw_1',
        },
      },
      chat: [...chat, { name: 'User', is_user: true, mes: '我摸了摸怀里的玄冰玉佩，提起残月古渡那夜的誓约。' }],
      extensionSettings: {},
      saveSettingsDebounced() {},
      setExtensionPrompt(key, value) {
        injectedPrompts[key] = value;
      },
      eventSource: { on() {}, off() {} },
    };

    const controller = createArcLedgerController({
      getContext: () => mockCtx,
      storageAdapter: {
        resolveBranchCopyOnWrite() {
          return { branched: false, ledgerId: ledger.ledgerId };
        },
        async loadLedger() {
          return { status: 'ok', ledger };
        },
        async saveLedger() {},
      },
    });

    const settings = controller.getSettings();
    assert.equal(settings.rawFloorRecallEnabled, true);
    assert.equal(settings.rawFloorRecallMaxFloors, 2);
    assert.equal(settings.rawFloorRecallMaxChars, 18000);

    controller.updateSettings({ readMode: 'pure_wide_prefix', autoArchiveEnabled: false });
    await controller.onGenerateInterceptor(mockCtx.chat, 32000, () => {}, 'normal');

    const dynamicInjected = injectedPrompts[DYNAMIC_PROMPT_KEY] || '';
    const staticInjected = injectedPrompts[STATIC_PROMPT_KEY] || '';
    assert.ok(dynamicInjected.includes('<recalled_raw_excerpts>'), 'onGenerateInterceptor must inject raw excerpts into @D1');
    assert.ok(dynamicInjected.includes('残月古渡的风雪刮得灯笼剧烈摇晃'), 'raw prose must be present in @D1');
    assert.ok(!staticInjected.includes('<recalled_raw_excerpts>'), 'static prefix must never contain raw excerpts');

    // Toggling rawFloorRecallEnabled off must stop @D1 raw excerpt injection without altering static prefix
    controller.updateSettings({ rawFloorRecallEnabled: false });
    await controller.onGenerateInterceptor(mockCtx.chat, 32000, () => {}, 'normal');
    assert.ok(!(injectedPrompts[DYNAMIC_PROMPT_KEY] || '').includes('<recalled_raw_excerpts>'), 'disabling rawFloorRecallEnabled must suppress raw excerpts');
    assert.strictEqual(injectedPrompts[STATIC_PROMPT_KEY], staticInjected, 'toggling rawFloorRecallEnabled must keep static prefix byte-identical');
  });

  it('7. Out-of-window floor is NOT starved when >= 10 in-window observations share the query keyword', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_starvation', boundChatId: 'chat_starvation' });
    ledger.peers.p_su = {
      id: 'p_su',
      name: '苏清寒',
      aliases: [],
      tier: 'core',
      status: 'active',
      mergedInto: null,
      factionIds: [],
      sourceFloor: 1,
      lastSeenFloor: 80,
      mentionCount: 10,
      interactionCount: 10,
      summary: '冷面女剑客',
      currentMindset: '警惕',
      epistemicNotes: [],
    };
    ledger.worldState.sceneState = {
      storyTime: '冬夜',
      location: '北境驿站',
      presentPeers: ['p_su'],
      atmosphere: '风雪交加',
      ongoingActivity: '查验线索',
    };
    // lastArchivedFloor = 80, recentWindow = 12 => cutoff = 68 (floors 69..80 are in-window)
    ledger.lastArchivedFloor = 80;

    const chat = Array.from({ length: 82 }, (_, idx) => ({
      name: idx % 2 === 0 ? '苏清寒' : 'User',
      is_user: idx % 2 === 1,
      mes: `第${idx}楼常规过场对话。`,
    }));
    chat[2] = {
      name: '苏清寒',
      is_user: false,
      mes: '残月渡口那夜，苏清寒将玄冰密令折成三叠交给你，低声嘱咐务必在立春前送达寒山阁。',
    };

    const observations = [
      {
        id: 'obs_old_f2',
        sourceFloor: 2,
        storyTime: '昔日雪夜',
        frame: 'present',
        category: 'pledge',
        visibility: 'spoken',
        knownBy: ['user', 'p_su'],
        fact: '昔日渡口交付玄冰密令嘱咐送达寒山阁',
        claims: [],
        verifiedQuotes: [],
        priority: 'high',
        pinned: false,
        archived: true,
      },
    ];

    // Add 30 unrelated filler observations so BM25 IDF for 玄冰密令 & 寒山阁 remains high
    for (let i = 0; i < 30; i++) {
      observations.push({
        id: `obs_filler_${i}`,
        sourceFloor: 10 + i,
        storyTime: '途中',
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'p_su'],
        fact: `沿途集市采买草料修补马车添置干粮茶盐账目编号${i}`,
        claims: [],
        verifiedQuotes: [],
        priority: 'low',
        pinned: false,
        archived: true,
      });
    }

    // Add 11 diverse in-window observations (floors 69..79) sharing the query keywords with higher recency
    const inWindowScenes = [
      '马厩清点鞍具时验看玄冰密令与寒山阁路引',
      '城门校尉盘查商队出示玄冰密令及寒山阁印信',
      '酒肆账房核算军饷抄录玄冰密令报备寒山阁',
      '铁匠铺淬火锻刀谈及玄冰密令刻有寒山阁纹',
      '渡口老艄公停船辨认玄冰密令所属寒山阁号',
      '药铺大夫煎药时封存玄冰密令连同寒山阁札',
      '书局雕版装订舆图标注玄冰密令赴寒山阁道',
      '烽燧戍卒换防传信护送玄冰密令驰援寒山阁',
      '茶寮说书散场密谈交接玄冰密令回执寒山阁',
      '粮仓督办封存军米加印玄冰密令专呈寒山阁',
      '城楼夜巡提灯复查核验玄冰密令启程寒山阁',
    ];
    for (let i = 0; i < inWindowScenes.length; i++) {
      const f = 69 + i;
      observations.push({
        id: `obs_inwindow_f${f}`,
        sourceFloor: f,
        storyTime: '方才',
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'p_su'],
        fact: inWindowScenes[i],
        claims: [],
        verifiedQuotes: [],
        priority: 'high',
        pinned: false,
        archived: false,
      });
    }

    ledger.observations = observations;

    const excerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '玄冰密令与寒山阁的去向如何？',
      presentPeers: ['p_su'],
      recentWindow: 12,
      maxFloors: 2,
      maxChars: 18000,
    });

    assert.equal(excerpts.length, 1, 'out-of-window floor 2 must not be starved by >=10 in-window hits');
    assert.equal(excerpts[0].floor, 2);
    assert.ok(excerpts[0].text.includes('将玄冰密令折成三叠交给你'));
  });

  it('8. Multi-observation floor epistemic gate: excludes mixed floor containing ANY non-matching inner_only observation', () => {
    const { ledger, chat } = buildRawRecallFixture();
    // Floor 10 has BOTH a public spoken observation (matches query) AND an inner_only observation (unrelated keywords, does NOT match query)
    chat[10] = {
      name: '苏清寒',
      is_user: false,
      mes: '苏清寒笑着递过一盏青瓷莲花茶，心底却暗自算计着今夜子时如何调包你怀里的密信。',
    };
    ledger.observations.push(
      {
        id: 'obs_f10_pub',
        sourceFloor: 10,
        storyTime: '两日前傍晚',
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: ['user', 'p_su'],
        fact: '苏清寒在听雨轩亲手沏了一盏青瓷莲花茶递给主角',
        claims: [],
        verifiedQuotes: [],
        priority: 'high',
        pinned: false,
        archived: true,
      },
      {
        id: 'obs_f10_inner',
        sourceFloor: 10,
        storyTime: '两日前傍晚',
        frame: 'present',
        category: 'secret',
        visibility: 'inner_only',
        knownBy: ['p_su'],
        fact: '苏清寒暗中计划趁夜调包对方怀中密信',
        claims: [],
        verifiedQuotes: [],
        priority: 'high',
        pinned: false,
        archived: true,
      },
    );

    const excerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '那日在听雨轩喝过的青瓷莲花茶味道真是清雅。',
      presentPeers: ['p_su'],
      recentWindow: 12,
    });

    assert.equal(
      excerpts.some(e => e.floor === 10),
      false,
      'mixed floor with ANY inner_only observation must be strictly excluded even when only the public observation matched the query',
    );
  });

  it('9. Multi-observation floor epistemic gate: intersects knownBy and merges beliefOverrides across ALL observations on the same floor', () => {
    const { ledger, chat } = buildRawRecallFixture();
    // Floor 11 has obs_pub (knownBy: [' user ', 'p_su'], matches query) AND obs_sec (knownBy: ['user'], beliefOverrides for p_su, does NOT match query)
    chat[11] = {
      name: '旁白',
      is_user: false,
      mes: '细雨中你在廊檐下向苏清寒借了一把油纸伞；转身拐入暗巷后，你趁无人注意将银针暗号藏进了伞骨夹层。',
    };
    ledger.observations.push(
      {
        id: 'obs_f11_pub',
        sourceFloor: 11,
        storyTime: '昨夜申时',
        frame: 'present',
        category: 'event',
        visibility: 'spoken',
        knownBy: [' user ', 'p_su'],
        fact: '主角在廊檐细雨中向苏清寒借走一把青竹油纸伞',
        claims: [],
        verifiedQuotes: [],
        priority: 'high',
        pinned: false,
        archived: true,
      },
      {
        id: 'obs_f11_sec',
        sourceFloor: 11,
        storyTime: '昨夜申时',
        frame: 'present',
        category: 'secret',
        visibility: 'spoken',
        knownBy: ['user'],
        fact: '主角独自在暗巷把银针暗号藏进伞骨夹层',
        claims: [],
        verifiedQuotes: [],
        beliefOverrides: {
          p_su: {
            content: '以为只是借伞',
            sourceType: 'rumor_false',
            floor: 11,
          },
        },
        priority: 'high',
        pinned: false,
        archived: true,
      },
    );

    const excerpts = selectRawFloorExcerpts({
      ledger,
      chat,
      latestUserText: '廊檐细雨中借走的那把青竹油纸伞还放在门边。',
      presentPeers: ['p_su'],
      recentWindow: 12,
    });

    const f11 = excerpts.find(e => e.floor === 11);
    assert.ok(f11, 'floor 11 should still be eligible because intersection includes user');
    assert.ok(
      f11.epistemicWarning.includes('⚠️ 仅[user]知晓，[苏清寒]处于该信息之外，请依其已知视角互动'),
      `expected intersection warning for p_su, got: ${f11.epistemicWarning}`,
    );
    assert.ok(
      f11.epistemicWarning.includes('其中[苏清寒]误信「以为只是借伞」'),
      `expected merged beliefOverride warning for p_su, got: ${f11.epistemicWarning}`,
    );
  });
});
