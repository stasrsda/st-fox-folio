import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  truncateFromFloor,
} from '../src/ledger-store.js';
import { compileStaticPrefixSnapshot } from '../src/compiler.js';
import { buildObserverSystemPrompt } from '../src/write-agents.js';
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

    // Enabled -> injected into static prefix
    const snapEnabled = compileStaticPrefixSnapshot(ledger, { budgetTokens: 4000, progressClocksEnabled: true });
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
});
