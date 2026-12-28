import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
} from '../src/ledger-store.js';
import { compileStaticPrefixSnapshot, compileDynamicInjection } from '../src/compiler.js';
import { buildObserverSystemPrompt, runKnotCleanupBatch } from '../src/write-agents.js';
import { stripLeakedMarkupTags } from '../src/regex-cleaner.js';
import { createArcLedgerController } from '../index.js';

function createMemoryStorageAdapter() {
  const store = new Map();
  return {
    async loadLedger(chatId) { return store.get(chatId) || null; },
    async saveLedger(chatId, ledger) { store.set(chatId, structuredClone(ledger)); return { saved: true }; },
    async deleteLedger(chatId) { store.delete(chatId); },
  };
}

describe('World Evolution (History, Canonical Overrides, Progress Clocks) & Recall Cache', () => {
  it('1. Records bi-temporal history on worldState entities and rolls back losslessly on truncateFromFloor', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_world_1' });
    applyObserverDelta(ledger, 2, {
      frame: 'present',
      worldUpdates: {
        locations: [{ id: 'loc_yangzhou', name: '扬州城', status: '太平', description: '商贾云集' }],
        factions: [{ id: 'fac_caobang', name: '漕帮', status: '兴盛', stance: '中立' }],
        items: [{ id: 'itm_seal', name: '官印', status: '完好', owner: 'user' }],
      },
    });

    applyObserverDelta(ledger, 8, {
      frame: 'present',
      worldUpdates: {
        locations: [{ id: 'loc_yangzhou', status: '戒严', description: '城门紧闭' }],
        factions: [{ id: 'fac_caobang', status: '受损', stance: '敌对' }],
        items: [{ id: 'itm_seal', status: '遗失', owner: 'npc_1' }],
      },
    });

    const loc = ledger.worldState.locations[0];
    assert.equal(loc.status, '戒严');
    assert.equal(loc.history.length, 1);
    assert.equal(loc.history[0].floor, 8);
    assert.equal(loc.history[0].changes.status.from, '太平');
    assert.equal(loc.history[0].changes.status.to, '戒严');

    truncateFromFloor(ledger, 6, { mode: 'delete' });
    assert.equal(ledger.worldState.locations[0].status, '太平');
    assert.equal(ledger.worldState.locations[0].description, '商贾云集');
    assert.equal(ledger.worldState.locations[0].history.length, 0);
    assert.equal(ledger.worldState.factions[0].status, '兴盛');
    assert.equal(ledger.worldState.items[0].owner, 'user');
  });

  it('2. Stores canonicalOverrides, injects them at Priority 0 above epochs in static prefix, and rolls back on truncate', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_world_2' });
    applyObserverDelta(ledger, 10, {
      frame: 'present',
      worldUpdates: {
        canonicalOverrides: [
          { subject: '扬州城', category: 'location', summary: '扬州城已于崇祯十七年春陷落' },
        ],
      },
    });

    assert.equal(ledger.worldState.canonicalOverrides.length, 1);
    const snap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000 });
    assert.ok(snap.text.includes('【⚠️ 已发生不可逆世界变更（优先级严格高于开局角色卡与原世界书设定）】'));
    assert.ok(snap.text.includes('扬州城已于崇祯十七年春陷落'));

    truncateFromFloor(ledger, 10, { mode: 'delete' });
    assert.equal(ledger.worldState.canonicalOverrides.length, 0);
  });

  it('3. Progress Clocks create, advance, trigger world observation at max, inject ONLY when enabled, and roll back cleanly', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_world_3' });
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      worldUpdates: {
        clockUpdates: [
          { id: 'clk_rebel', name: '叛军合围', owner: '流寇', current: 2, max: 4, triggerEffect: '城外粮道断绝' },
        ],
      },
    });

    assert.equal(ledger.worldState.clocks.length, 1);
    assert.equal(ledger.worldState.clocks[0].current, 2);
    assert.equal(ledger.worldState.clocks[0].status, 'active');

    // Off by default -> not injected into static prefix
    const snapDisabled = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000, progressClocksEnabled: false });
    assert.ok(!snapDisabled.text.includes('世界暗线进度钟'));

    // Enabled (default anti-spoiler): active clock hidden until triggered
    const snapEnabledHidden = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000, progressClocksEnabled: true });
    assert.ok(!snapEnabledHidden.text.includes('叛军合围'));

    // Enabled + revealActive: active clock name & progress injected for director foreshadowing (without triggerEffect spoiler)
    const snapEnabled = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000, progressClocksEnabled: true, progressClocksRevealActive: true });
    assert.ok(snapEnabled.text.includes('世界暗线进度钟'));
    assert.ok(snapEnabled.text.includes('叛军合围'));

    // Advance by +2 -> hits max 4 -> triggers status & observation
    applyObserverDelta(ledger, 12, {
      frame: 'present',
      worldUpdates: {
        clockUpdates: [{ id: 'clk_rebel', delta: 2, note: '五日后合围完成' }],
      },
    });

    assert.equal(ledger.worldState.clocks[0].current, 4);
    assert.equal(ledger.worldState.clocks[0].status, 'triggered');
    assert.ok(ledger.observations.some(o => o.id === 'obs_clock_clk_rebel_12'));

    // Observer prompt includes clocks rule only when enabled
    assert.ok(!buildObserverSystemPrompt(true, { progressClocksEnabled: false }).includes('离线势力进度钟'));
    assert.ok(buildObserverSystemPrompt(true, { progressClocksEnabled: true }).includes('离线势力进度钟'));

    // Truncate floor 10 -> rolls back clock to 2/4 active and removes triggered observation
    truncateFromFloor(ledger, 10, { mode: 'delete' });
    assert.equal(ledger.worldState.clocks[0].current, 2);
    assert.equal(ledger.worldState.clocks[0].status, 'active');
    assert.ok(!ledger.observations.some(o => o.id === 'obs_clock_clk_rebel_12'));
  });

  it('4. Subagent recall cache reuses briefing on 503 retry (normal) AND preserves briefing on swipe/regenerate', async () => {
    const prompts = new Map();
    const chat = [
      { is_user: false, mes: '开场白：米铺风波起。', name: 'Narrator' },
      { is_user: true, mes: '我问苏知夏昨晚密信里的暗号是什么意思？', name: '主角' },
    ];
    const ctx = {
      chatId: 'chat_cache_test',
      chat,
      extensionSettings: {},
      setExtensionPrompt: (key, val) => prompts.set(key, val),
      saveSettingsDebounced: () => {},
    };

    let llmCalls = 0;
    const mockFetch = async () => {
      llmCalls++;
      const payload = {
        choices: [{
          finish_reason: 'stop',
          message: {
            content: '<FoxFolio_JSON>\n{"items":[{"sourceObsIds":["obs_0_1"],"summary":"密信暗号指三日后西门粮仓交接"}]}\n</FoxFolio_JSON>',
          },
        }],
      };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() { return JSON.stringify(payload); },
        async json() { return payload; },
      };
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const controller = createArcLedgerController({
        getContext: () => ctx,
        storageAdapter: createMemoryStorageAdapter(),
        fetchImpl: mockFetch,
      });
      controller.updateSettings({
        enabled: true,
        readMode: 'hybrid_subagent',
        subagentGateMode: 'always',
        autoArchiveEnabled: false,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'mock-model' },
      });
      await controller.onChatChanged();
      const active = controller.getActiveLedger();
      applyObserverDelta(active, 0, {
        frame: 'present',
        observations: [
          { id: 'obs_0_1', category: 'secret', frame: 'present', visibility: 'spoken', knownBy: ['user'], fact: '密信暗号指三日后西门粮仓交接' },
        ],
      });

      // 1st call: runs subagent (1 LLM call)
      await controller.onGenerateInterceptor(chat, {}, () => {}, 'normal');
      assert.equal(llmCalls, 1);
      const dyn1 = prompts.get('arc_ledger_dynamic') || '';
      assert.ok(dyn1.includes('西门粮仓'), 'First call should inject subagent briefing');

      // 2nd call: simulated retry after main model 503 (same user turn, type='normal') -> 0 LLM calls!
      prompts.clear();
      await controller.onGenerateInterceptor(chat, {}, () => {}, 'normal');
      assert.equal(llmCalls, 1, 'Retry on identical turn must reuse cached subagent briefing without calling LLM');
      const dyn2 = prompts.get('arc_ledger_dynamic') || '';
      assert.ok(dyn2.includes('西门粮仓'), 'Retry must still inject cached subagent briefing');

      // 3rd call: regenerate / swipe -> still preserves cached subagent briefing!
      chat.push({ is_user: false, mes: '苏知夏压低声音回答……', name: 'Narrator' });
      prompts.clear();
      await controller.onGenerateInterceptor(chat, {}, () => {}, 'swipe');
      assert.equal(llmCalls, 1);
      const dyn3 = prompts.get('arc_ledger_dynamic') || '';
      assert.ok(dyn3.includes('西门粮仓'), 'Swipe/regenerate must preserve cached subagent briefing');

      // 4th call: brand new user message -> cache misses and runs subagent again
      chat.push({ is_user: true, mes: '那沈青砚现在在哪里？', name: '主角' });
      await controller.onGenerateInterceptor(chat, {}, () => {}, 'normal');
      assert.equal(llmCalls, 2, 'New user message must bust recall cache and run fresh subagent');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('5. stripLeakedMarkupTags strips <img>, <ta_plan>, <ta_zh>, <ta_time> shells while keeping prose & timestamp', () => {
    const raw = '</ta_plan> <ta_zh><ta_time>崇祯七年七月初五日 14:30</ta_time> <img>苏晚棠:日常</img> “周家妹子，进屋坐。”</ta_zh>';
    const cleaned = stripLeakedMarkupTags(raw);
    assert.equal(cleaned, '崇祯七年七月初五日 14:30 “周家妹子，进屋坐。”');
  });

  it('6. mergeKnotsWithInertia fuzzily deduplicates near-identical knots and auto-resolves explicit settled wording', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_knot_1' });
    applyObserverDelta(ledger, 10, {
      frame: 'present',
      relations: [{
        fromId: 'peer_qin',
        toId: 'user',
        label: '竞争对手',
        openKnots: [
          { desc: '陈老五改道枯柳洼，和济堂接货路径仍未查实', intensity: 'medium', status: 'open' },
          { desc: '十里铺净片已交割，原悬心已解', intensity: 'low', status: 'open' },
        ],
      }],
    });
    applyObserverDelta(ledger, 20, {
      frame: 'present',
      relations: [{
        fromId: 'peer_qin',
        toId: 'user',
        openKnots: [
          { desc: '陈老五已改道枯柳洼交货，和济堂接货路径仍未查实', intensity: 'medium', status: 'open' },
        ],
      }],
    });

    const rel = ledger.relations[0];
    assert.equal(rel.openKnots.length, 2, 'Near-duplicate knot must merge instead of appending');
    const settled = rel.openKnots.find(k => k.desc.includes('原悬心已解'));
    assert.equal(settled.status, 'resolved', 'Explicitly settled wording must auto-resolve');
  });

  it('7. runKnotCleanupBatch resolves, merges, and drops knots without deleting history', async () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_knot_2' });
    applyObserverDelta(ledger, 10, {
      frame: 'present',
      relations: [{
        id: 'rel_1',
        fromId: 'peer_su',
        toId: 'user',
        openKnots: [
          { id: 'k_debt', desc: '周记四十三两秋契未清', status: 'open', intensity: 'high' },
          { id: 'k_soap', desc: '艾汁皂五文一块预订十二块', status: 'open', intensity: 'low' },
          { id: 'k_dup1', desc: '西门防务之争未了', status: 'open', intensity: 'medium' },
          { id: 'k_dup2', desc: '西门防务之争仍未了结', status: 'open', intensity: 'medium' },
        ],
      }],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      const payload = {
        choices: [{
          finish_reason: 'stop',
          message: {
            content: '<FoxFolio_JSON>\n{"actions":[{"knotId":"k_debt","action":"resolve"},{"knotId":"k_soap","action":"drop"},{"knotId":"k_dup2","action":"merge","targetId":"k_dup1","updatedDesc":"西门防务之争未了（已合并）"}]}\n</FoxFolio_JSON>',
          },
        }],
      };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() { return JSON.stringify(payload); },
        async json() { return payload; },
      };
    };
    try {
      const res = await runKnotCleanupBatch({
        ledger,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'mock-model' },
      });
      assert.equal(res.ok, true);
      assert.equal(res.resolved, 1);
      assert.equal(res.dropped, 1);
      assert.equal(res.merged, 1);
      assert.equal(res.kept, 1);
      const knots = ledger.relations[0].openKnots;
      assert.equal(knots.find(k => k.id === 'k_debt').status, 'resolved');
      assert.equal(knots.find(k => k.id === 'k_soap').status, 'dropped');
      assert.equal(knots.find(k => k.id === 'k_dup2').status, 'dropped');
      assert.equal(knots.find(k => k.id === 'k_dup1').desc, '西门防务之争未了（已合并）');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('8. Scheme B+D: static prefix stays compact (filters non-blind-spot epistemicNotes), @D1 expands spotlight peers & projects single-source-of-truth blind spots', () => {
    const ledger = createEmptyLedger({ boundChatId: 'chat_bd_1' });
    ledger.worldState.sceneState = { storyTime: '初三午后', location: '和济堂', presentPeers: ['peer_lin'], atmosphere: '平静' };
    applyObserverDelta(ledger, 5, {
      frame: 'present',
      peerSignals: [
        {
          id: 'peer_lin',
          name: '林知夏',
          tier: 'core',
          appearance: '身着素青棉裙，发插木簪',
          summary: '来和济堂喝茶，对主角观感良好。',
          epistemicNotes: ['已知今日天气晴朗', '亲眼见伙计扫地', '尚不知主角在西门私铸暗甲'],
        },
        {
          id: 'peer_offstage',
          name: '远方路人',
          tier: 'core',
          appearance: '穿着极长的紫金蟒袍，腰佩玉带',
          summary: '一直在京城皇宫里，本轮根本不在场。'.repeat(10),
          epistemicNotes: ['已知京城下雪了'],
        },
      ],
      relations: [
        { fromId: 'peer_lin', toId: 'user', label: '未婚妻', surfaceAttitude: '温和', innerAttitude: '信赖' },
      ],
      observations: [
        {
          id: 'obs_secret_1',
          category: 'secret',
          frame: 'present',
          visibility: 'private_to_subset',
          knownBy: ['user', 'peer_su'],
          fact: '主角在西门作坊地窖藏了三十副熟铁暗甲',
          salience: 0.9,
          beliefOverrides: {},
        },
        {
          id: 'obs_false_1',
          category: 'state',
          frame: 'present',
          visibility: 'spoken',
          knownBy: ['user'],
          fact: '和济堂已还清周记四十三两债',
          beliefOverrides: { peer_lin: { content: '以为和济堂仍在亏本欠债', sourceType: 'hearsay' } },
        },
      ],
    });

    const staticSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000 });
    assert.ok(staticSnap.text.includes('林知夏(peer_lin)|core|与主角:未婚妻'));
    assert.ok(!staticSnap.text.includes('已知今日天气晴朗'), 'Static prefix must drop non-blind-spot epistemicNotes');
    assert.ok(!staticSnap.text.includes('已知京城下雪了'), 'Static prefix must drop non-blind-spot epistemicNotes');
    assert.ok(!staticSnap.text.includes('紫金蟒袍'), 'Static prefix must not dump full appearance of off-stage peer');

    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '我今天有点累，坐下喝杯茶。',
      mode: 'hybrid_subagent',
    });
    assert.ok(dyn.text.includes('【在场与本轮焦点人物完整档案（展开）】'));
    assert.ok(dyn.text.includes('素青棉裙'), '@D1 must expand on-stage peer appearance');
    assert.ok(!dyn.text.includes('紫金蟒袍'), '@D1 must not expand off-stage peer');
    assert.ok(!dyn.text.includes('【防读心：当前在场人物盲区与误信'), '@D1 must not emit standalone pink-elephant blind-spot blacklist');
    assert.ok(!dyn.text.includes('熟铁暗甲'), '@D1 must not excavate unmentioned secret blind spot into prompt');
    assert.ok(dyn.text.includes('当前主观认知：') && dyn.text.includes('以为和济堂仍在亏本欠债'), '@D1 must project positive subjective belief under spotlight peer');
  });
});
