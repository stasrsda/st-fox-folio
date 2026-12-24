import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDiagnosticLogger, redactSensitiveData } from '../src/diag-logger.js';
import { cleanChatRange } from '../src/regex-cleaner.js';
import { createReadTools } from '../src/read-tools.js';
import { callSecondaryLLM } from '../src/llm-agents.js';
import { createArcLedgerController } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function createMockLocalStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

describe('Diagnostic Flight Recorder (Mobile Alpha Testing)', () => {
  it('1. redactSensitiveData masks API keys, tokens, and Bearer headers recursively', () => {
    const redacted = redactSensitiveData({
      apiConfig: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-1234567890abcdef', model: 'gpt-4o-mini' },
      nested: { authToken: 'tok_secret_999', note: 'Header Bearer sk-secret-token-xyz failed' },
    });
    assert.equal(redacted.apiConfig.baseUrl, 'https://api.example.com/v1');
    assert.equal(redacted.apiConfig.model, 'gpt-4o-mini');
    assert.ok(!redacted.apiConfig.apiKey.includes('1234567890'));
    assert.match(redacted.apiConfig.apiKey, /\*\*\*/);
    assert.match(redacted.nested.authToken, /\*\*\*/);
    assert.ok(!redacted.nested.note.includes('sk-secret-token-xyz'));
    assert.match(redacted.nested.note, /Bearer \*\*\*REDACTED\*\*\*/);
  });

  it('2. Persists bounded ring buffer across reloads and clears cleanly', () => {
    const storage = createMockLocalStorage();
    const loggerA = createDiagnosticLogger({ storage, maxEvents: 5 });
    for (let i = 0; i < 8; i++) {
      loggerA.log('turn', `ev_${i}`, { idx: i, apiKey: 'sk-should-redact-1234' });
    }
    assert.equal(loggerA.getEvents().length, 5);
    assert.equal(loggerA.getEvents()[0].ev, 'ev_3');
    assert.ok(!JSON.stringify(loggerA.getEvents()).includes('should-redact'));

    // Simulate reload with a fresh logger reading the same storage
    const loggerB = createDiagnosticLogger({ storage, maxEvents: 5 });
    assert.equal(loggerB.getEvents().length, 5);
    assert.equal(loggerB.getEvents()[4].ev, 'ev_7');

    loggerB.clear();
    assert.equal(loggerB.getEvents().length, 0);
  });

  it('3. Controller exportDiagnosticBundle produces redacted bundle with health metrics and UI controls exist', () => {
    const ctx = {
      chatId: 'chat_diag_1',
      groupId: null,
      characterId: 0,
      name1: '主角',
      name2: '苏知夏',
      characters: [{ name: '苏知夏' }],
      chat: [{ is_user: false, mes: '开场白' }],
      chatMetadata: {},
      extensionSettings: {},
      saveSettingsDebounced() {},
      setExtensionPrompt() {},
    };
    const controller = createArcLedgerController({ getContext: () => ctx });
    controller.updateSettings({
      apiConfig: { channel: 'direct', baseUrl: 'https://proxy.example/v1', apiKey: 'sk-super-secret-key-999', model: 'gemini-2.5-flash' },
    });
    controller.logDiagnostic('sys', 'test_event', { ok: true });

    const bundle = controller.exportDiagnosticBundle({ buildId: '20261215-6' });
    assert.equal(bundle.schema, 'foxfolio-diagnostic-bundle-v1');
    assert.equal(bundle.plugin.buildId, '20261215-6');
    assert.ok(!JSON.stringify(bundle).includes('super-secret-key-999'));
    assert.ok(bundle.flightEventsCount >= 1);

    const uiDir = path.join(repoRoot, 'src', 'ui');
    const uiSrc = [
      fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8'),
      ...fs.readdirSync(uiDir).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(uiDir, f), 'utf8')),
    ].join('\n');
    assert.ok(uiSrc.includes('id="arc-diag-download"'));
    assert.ok(uiSrc.includes('id="arc-diag-copy"'));
    assert.ok(uiSrc.includes('id="arc-qm-export-diag"'));
  });

  it('4. Does NOT redact numeric token counters (staticTokens/dynamicTokens/customBudgetTokens)', () => {
    const redacted = redactSensitiveData({
      staticTokens: 31877,
      dynamicTokens: 499,
      customBudgetTokens: 18000,
      apiKey: 'sk-real-secret-key-12345',
    });
    assert.equal(redacted.staticTokens, 31877);
    assert.equal(redacted.dynamicTokens, 499);
    assert.equal(redacted.customBudgetTokens, 18000);
    assert.match(redacted.apiKey, /\*\*\*/);
  });

  it('5. Halts main generation (calls abort(true)) when Mode 2 subagent fails and haltOnSubagentError is enabled', async () => {
    const ctx = {
      chatId: 'chat_halt_1',
      groupId: null,
      characterId: 0,
      name1: '主角',
      name2: '苏知夏',
      characters: [{ name: '苏知夏' }],
      chat: [
        { is_user: false, mes: '开场白' },
        { is_user: true, mes: '你记得上次那个约定吗？' },
      ],
      chatMetadata: {},
      extensionSettings: {},
      saveSettingsDebounced() {},
      setExtensionPrompt() {},
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: false,
      status: 502,
      headers: new Headers({ 'content-type': 'application/json' }),
      async text() { return 'HTTP 502 Upstream Reset'; },
    });
    try {
      const controller = createArcLedgerController({ getContext: () => ctx });
      controller.updateSettings({
        enabled: true,
        readMode: 'hybrid_subagent',
        subagentGateMode: 'always',
        haltOnSubagentError: true,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'mock-model' },
      });
      await controller.onChatChanged();
      let aborted = false;
      await controller.onGenerateInterceptor(ctx.chat, 8192, v => { aborted = Boolean(v); }, 'normal');
      assert.equal(aborted, true, 'abort(true) must be called when subagent fails');
      assert.equal(controller.getRuntimeStatus().label, '查档失败已阻断正文');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('6. Distinguishes 1-floor new card vs multi-floor old card, calm pending accumulation, and safe auto-hide/unhide', async () => {
    let savedChatCount = 0;
    const chat = Array.from({ length: 12 }, (_, i) => ({
      is_user: i % 2 === 1,
      mes: `第 ${i} 楼剧情`,
      is_system: i === 2, // floor 2 manually hidden by user
      extra: {},
    }));
    const ctx = {
      chatId: 'chat_hide_1',
      groupId: null,
      characterId: 0,
      name1: '主角',
      name2: '苏知夏',
      characters: [{ name: '苏知夏' }],
      chat,
      chatMetadata: {},
      extensionSettings: {},
      saveSettingsDebounced() {},
      saveChat() { savedChatCount += 1; },
      setExtensionPrompt() {},
    };
    const controller = createArcLedgerController({ getContext: () => ctx });
    controller.updateSettings({
      archiveEveryNFloors: 6,
      autoHideArchivedFloors: true,
      keepRecentVisibleFloors: 5,
      recentWindow: 2,
    });
    await controller.onChatChanged();

    // Multi-floor unarchived -> takeover
    assert.equal(controller.getOneClickRecommendation().recommended, 'takeover');
    // Normal pending (3 < 6) is NOT abnormal; 6 >= 6 IS abnormal
    assert.equal(controller.isPendingBacklogAbnormal(3), false);
    assert.equal(controller.isPendingBacklogAbnormal(6), true);

    // Simulate archived up to floor 8, keepRecentVisibleFloors = 5 -> maxHide = min(8, 11 - 5) = 6
    const ledger = controller.getActiveLedger();
    ledger.lastArchivedFloor = 8;
    const res = controller.syncAutoHiddenFloors();
    // Floors 1, 3, 4, 5, 6 hidden (floor 0 preserved, floor 2 already manually hidden)
    assert.equal(res.hiddenCount, 5);
    assert.equal(chat[0].is_system, false);
    assert.equal(chat[1].is_system, true);
    assert.equal(chat[1].extra.foxfolioAutoHidden, true);
    assert.equal(chat[2].is_system, true);
    assert.equal(chat[2].extra.foxfolioAutoHidden, undefined);
    assert.equal(chat[7].is_system, false);
    assert.ok(savedChatCount >= 1);

    // Unhide restores ONLY auto-hidden floors, preserving manually hidden floor 2
    const restored = controller.unhideAllAutoHiddenFloors();
    assert.equal(restored, 5);
    assert.equal(chat[1].is_system, false);
    assert.equal(chat[2].is_system, true);
  });

  it('7. Auto-hidden floors (foxfolioAutoHidden:true) remain readable by backfill cleaner & read_raw_floors, while manual is_system stays skipped', async () => {
    const chat = [
      { is_user: false, mes: '开场白' },
      { is_user: true, mes: '自动隐藏的旧楼原文：银锁片藏在米缸底。', is_system: true, extra: { foxfolioAutoHidden: true } },
      { is_user: false, mes: '用户手动隐藏的系统消息', is_system: true, extra: {} },
    ];
    const cleaned = cleanChatRange(chat, 0, 2);
    assert.deepEqual(cleaned.map(r => r.floor), [0, 1]);
    assert.match(cleaned[1].text, /银锁片/);

    const tools = createReadTools({ ledger: {}, chat });
    const rawStr = await tools.executeTool('read_raw_floors', { startFloor: 0, endFloor: 2, cleaned: false });
    const parsedRaw = typeof rawStr === 'string' ? JSON.parse(rawStr) : rawStr;
    const items = parsedRaw?.floors || [];
    assert.deepEqual(items.map(f => f.floor), [0, 1]);
    assert.match(items[1].text, /银锁片/);
  });

  it('8. Debug LLM capture mode records full prompt input and raw output into exported diagnostic bundle', async () => {
    const ctx = {
      chatId: 'chat_dbg_1',
      groupId: null,
      characterId: 0,
      name1: '主角',
      name2: '苏知夏',
      characters: [{ name: '苏知夏' }],
      chat: [{ is_user: false, mes: '开场白' }],
      chatMetadata: {},
      extensionSettings: {},
      saveSettingsDebounced() {},
      setExtensionPrompt() {},
    };
    const controller = createArcLedgerController({ getContext: () => ctx });
    controller.updateSettings({ debugLlmCapture: true });

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      async json() {
        return {
          choices: [{
            finish_reason: 'stop',
            message: { content: '<foxfolio_json>{"ok":true}</foxfolio_json>' },
          }],
        };
      },
    });

    await callSecondaryLLM({
      role: 'retriever',
      systemPrompt: 'DEBUG_SYS_PROMPT',
      userPrompt: 'DEBUG_USER_PROMPT',
      apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-secret-key-999', model: 'mock-flash', fetchImpl: mockFetch },
    });

    const bundle = controller.exportDiagnosticBundle({ buildId: '20261216-6' });
    assert.equal(bundle.debugLlmExchangesCount, 1);
    assert.equal(bundle.debugLlmExchanges[0].role, 'retriever');
    assert.equal(bundle.debugLlmExchanges[0].systemPrompt, 'DEBUG_SYS_PROMPT');
    assert.equal(bundle.debugLlmExchanges[0].userPrompt, 'DEBUG_USER_PROMPT');
    assert.match(bundle.debugLlmExchanges[0].rawOutput, /foxfolio_json/);
    assert.ok(!JSON.stringify(bundle).includes('sk-secret-key-999'));
  });
});
