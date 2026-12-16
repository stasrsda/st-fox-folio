import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDiagnosticLogger, redactSensitiveData } from '../src/diag-logger.js';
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

    const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    assert.ok(indexSrc.includes('id="arc-diag-download"'));
    assert.ok(indexSrc.includes('id="arc-diag-copy"'));
    assert.ok(indexSrc.includes('id="arc-qm-export-diag"'));
  });
});
