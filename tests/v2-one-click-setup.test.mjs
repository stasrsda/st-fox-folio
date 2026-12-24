import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createArcLedgerController } from '../index.js';

function createMemoryStorageAdapter() {
  const store = new Map();
  return {
    async loadLedger(ref) {
      const key = typeof ref === 'string' ? ref : ref?.ledgerId || 'default';
      return store.has(key) ? structuredClone(store.get(key)) : null;
    },
    async saveLedger(ref, ledger) {
      const key = typeof ref === 'string' ? ref : ref?.ledgerId || 'default';
      store.set(key, structuredClone(ledger));
      return { ok: true };
    },
    async deleteLedger(ref) {
      const key = typeof ref === 'string' ? ref : ref?.ledgerId || 'default';
      store.delete(key);
    },
    async listLedgers() {
      return [...store.keys()];
    },
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeMockCtx(chat, { chatId = 'chat_oc_1', groupId = null } = {}) {
  const prompts = new Map();
  return {
    chatId,
    groupId,
    characterId: 0,
    name1: '主角',
    name2: '苏知夏',
    characters: [{ name: '苏知夏', description: '林记米铺独女，主角青梅竹马。' }],
    chat,
    chatMetadata: {},
    extensionSettings: {},
    saveSettingsDebounced() {},
    setExtensionPrompt(key, val) {
      prompts.set(key, val);
    },
    _prompts: prompts,
  };
}

function makeOpenAiResponse(jsonObj) {
  const payload = {
    choices: [{
      finish_reason: 'stop',
      message: { content: `<FoxFolio_JSON>\n${JSON.stringify(jsonObj)}\n</FoxFolio_JSON>` },
    }],
  };
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return JSON.stringify(payload);
    },
    async json() {
      return payload;
    },
  };
}

describe('One-Click Setup (New Card & Old Card Takeover)', () => {
  it('1. Rejects cleanly when write API is unconfigured or chat is group-sleeping', async () => {
    const ctx = makeMockCtx([{ is_user: false, mes: '开场白' }]);
    const controller = createArcLedgerController({
      getContext: () => ctx,
      storageAdapter: createMemoryStorageAdapter(),
    });
    await controller.onChatChanged();

    const rec = controller.getOneClickRecommendation();
    assert.equal(rec.recommended, 'new');

    const resNoApi = await controller.runOneClickSetup({ mode: 'new' });
    assert.equal(resNoApi.ok, false);
    assert.match(resNoApi.error, /副 API/);

    const groupCtx = makeMockCtx([{ is_user: false, mes: '群聊' }], { groupId: 'grp_1' });
    const groupCtrl = createArcLedgerController({
      getContext: () => groupCtx,
      storageAdapter: createMemoryStorageAdapter(),
    });
    const resGroup = await groupCtrl.runOneClickSetup({ mode: 'new' });
    assert.equal(resGroup.ok, false);
    assert.match(resGroup.error, /群聊/);
  });

  it('2. mode="new" activates runtime flags, bootstraps schema, seeds empty table, and refreshes static prefix', async () => {
    const ctx = makeMockCtx([{ is_user: false, mes: '苏知夏提着油纸伞站在米铺门口。' }]);
    let callCount = 0;
    const mockFetch = async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(init?.body || '{}');
      const allText = (body?.messages || []).map(m => m?.content || '').join('\n');
      if (allText.includes('initialSeeds') || allText.includes('disableBuiltins')) {
        return makeOpenAiResponse({
          tables: [
            {
              tableId: 'tbl_body',
              name: '角色体态演化表',
              primaryKey: 'name',
              columns: [
                { key: 'name', label: '角色名' },
                { key: 'appearance', label: '外貌体态' },
              ],
            },
          ],
          initialSeeds: {
            peers: [{ id: 'su_zhixia', name: '苏知夏', tier: 'core', summary: '青梅竹马' }],
            relations: [],
            tableRows: {},
          },
        });
      }
      // Table seed call for empty tbl_body
      return makeOpenAiResponse({
        rows: [{ name: '苏知夏', appearance: '鹅蛋脸，左眼下有朱砂痣' }],
      });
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
        enabled: false,
        autoArchiveEnabled: false,
        skipLatestFloor: true,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'mock-model' },
      });
      await controller.onChatChanged();

      const progressSteps = [];
      const res = await controller.runOneClickSetup({
        mode: 'new',
        onProgress: p => progressSteps.push(p.current),
      });

      assert.equal(res.ok, true);
      assert.deepEqual(res.warnings, []);
      assert.equal(res.mode, 'new');
      assert.equal(controller.getSettings().enabled, true);
      assert.equal(controller.getSettings().autoArchiveEnabled, true);
      assert.equal(res.createdTables, 1);
      assert.equal(res.seededTables, 1);
      assert.equal(res.seededRows, 1);
      assert.ok(progressSteps.includes(1) && progressSteps.includes(5));
      assert.ok(callCount >= 2);
      assert.equal(controller.getActiveLedger().customTables.tbl_body.rows.length, 1);
      assert.equal(controller.getOneClickRecommendation().recommended, 'ready');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('3. mode="takeover" bootstraps schema, backfills historical floors, infers missing relations, and injects static snapshot', async () => {
    const ctx = makeMockCtx([
      { is_user: false, mes: '第一楼：苏知夏在米铺等主角。' },
      { is_user: true, mes: '第二楼：主角来到米铺，与苏知夏打招呼。' },
      { is_user: false, mes: '第三楼：沈青砚路过门前，递给主角一封密信。' },
      { is_user: true, mes: '第四楼：主角收下密信。' },
      { is_user: false, mes: '第五楼（最新楼）：三人各自离去。' },
    ]);

    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init?.body || '{}');
      const allText = (body?.messages || []).map(m => m?.content || '').join('\n');
      if (allText.includes('existingRelations')) {
        return makeOpenAiResponse({
          relations: [
            { fromId: 'su_zhixia', toId: 'user', label: '未婚妻', surfaceAttitude: '亲近', innerAttitude: '信赖' },
            { fromId: 'shen_qingyan', toId: 'user', label: '密友', surfaceAttitude: '沉稳', innerAttitude: '托付' },
          ],
        });
      }
      if (allText.includes('initialSeeds') || allText.includes('disableBuiltins')) {
        return makeOpenAiResponse({
          tables: [
            {
              tableId: 'tbl_inv',
              name: '关键物品表',
              primaryKey: 'item',
              columns: [{ key: 'item', label: '物品' }, { key: 'owner', label: '持有者' }],
            },
          ],
          initialSeeds: {
            peers: [
              { id: 'su_zhixia', name: '苏知夏', tier: 'core' },
              { id: 'shen_qingyan', name: '沈青砚', tier: 'recurring' },
            ],
            relations: [],
            tableRows: { tbl_inv: [{ item: '银锁片', owner: '苏知夏' }] },
          },
        });
      }
      return makeOpenAiResponse({
        observations: [
          { sourceFloor: 0, category: 'event', frame: 'present', fact: '苏知夏在米铺等主角。', knownBy: ['user', 'su_zhixia'] },
          { sourceFloor: 2, category: 'event', frame: 'present', fact: '沈青砚递给主角一封密信。', knownBy: ['user', 'shen_qingyan'] },
        ],
        peers: [
          { id: 'su_zhixia', name: '苏知夏', tier: 'core' },
          { id: 'shen_qingyan', name: '沈青砚', tier: 'recurring' },
        ],
      });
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
        skipLatestFloor: true,
        reflectorEnabled: false,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'mock-model' },
      });
      await controller.onChatChanged();

      assert.equal(controller.getOneClickRecommendation().recommended, 'takeover');

      const res = await controller.runOneClickSetup({ mode: 'takeover', batchSize: 10 });
      assert.equal(res.ok, true);
      assert.equal(res.mode, 'takeover');
      assert.equal(res.createdTables, 1);
      assert.equal(res.processedFloors, 4); // floors 0..3 (floor 4 skipped as latest)
      assert.ok(res.addedRelations >= 1);
      assert.ok(res.staticTokens >= 0);
      assert.match(res.summary, /旧卡接管完成/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('4. UI exposes one-click buttons, takeover switch, and modal API console', () => {
    const uiDir = path.join(repoRoot, 'src', 'ui');
    const uiSrc = [
      fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8'),
      ...fs.readdirSync(uiDir).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(uiDir, f), 'utf8')),
    ].join('\n');
    assert.ok(uiSrc.includes('id="arc-oneclick-new"'));
    assert.ok(uiSrc.includes('id="arc-oneclick-takeover"'));
    assert.ok(uiSrc.includes('id="arc-qm-oneclick"'));
    assert.ok(uiSrc.includes('arc-qm-toggle-enabled'));
    assert.ok(uiSrc.includes('id="arc-ext-enabled"'));
    assert.ok(uiSrc.includes('data-open-slot'));
    assert.ok(uiSrc.includes('arc-mode-seg-btn'));
  });

  it('5. Takeover switch clears injected prompts when disabled and restores on re-enable', async () => {
    const ctx = makeMockCtx([{ is_user: false, mes: '开场白' }]);
    const controller = createArcLedgerController({
      getContext: () => ctx,
      storageAdapter: createMemoryStorageAdapter(),
    });
    await controller.onChatChanged();
    await controller.refreshStaticPrefix();
    assert.ok(ctx._prompts.size > 0);

    controller.updateSettings({ enabled: false });
    assert.equal(controller.getRuntimeStatus().label, '未接管（已暂停）');
    for (const val of ctx._prompts.values()) {
      assert.equal(val, '');
    }

    controller.updateSettings({ enabled: true });
    assert.equal(controller.getRuntimeStatus().label, '就绪');
  });

  it('6. Auto-update checks /api/extensions/version and auto-installs via /api/extensions/update when enabled', async () => {
    const ctx = makeMockCtx([{ is_user: false, mes: '开场白' }]);
    ctx.getRequestHeaders = () => ({ 'X-CSRF-Token': 'test-token' });
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (url === '/api/extensions/discover') {
        return {
          ok: true,
          status: 200,
          async json() {
            return [
              { name: 'third-party/st-arc-ledger', type: 'global' },
              { name: 'third-party/st-fox-folio', type: 'global' },
            ];
          },
        };
      }
      if (url === '/api/extensions/version') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { currentBranchName: 'main', currentCommitHash: '1111111', isUpToDate: false };
          },
        };
      }
      if (url === '/api/extensions/update') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { isUpToDate: false, shortCommitHash: '2222222' };
          },
        };
      }
      throw new Error(`Unexpected url: ${url}`);
    };

    const controller = createArcLedgerController({
      getContext: () => ctx,
      storageAdapter: createMemoryStorageAdapter(),
      fetchImpl: mockFetch,
    });
    controller.updateSettings({ autoInstallUpdate: true });

    const info = await controller.checkForPluginUpdate({ force: true });
    assert.equal(info.ok, true);
    assert.equal(info.justUpdated, true);
    assert.equal(info.currentCommitHash, '2222222');
    assert.deepEqual(calls.map(c => c.url), ['/api/extensions/discover', '/api/extensions/version', '/api/extensions/update']);
    assert.equal(calls[1].body.global, true);
  });

  it('7. manifest.json build ID matches index.js UI_BUILD_ID for automatic cache self-healing', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8'));
    const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    assert.ok(manifest.build, 'manifest.json must declare a build ID');
    assert.ok(indexSrc.includes(`UI_BUILD_ID = '${manifest.build}'`), 'index.js UI_BUILD_ID must match manifest.json build');
  });

  it('8. Auto-update skips /api/extensions/version when /api/extensions/discover fails so TauriTavern never pops a 404 toast', async () => {
    const ctx = makeMockCtx([{ is_user: false, mes: '开场白' }]);
    const calls = [];
    const mockFetch = async url => {
      calls.push(url);
      if (url === '/api/extensions/discover') {
        return { ok: false, status: 503, async text() { return 'Service Unavailable'; } };
      }
      throw new Error(`Should not call ${url} when discover fails`);
    };
    const controller = createArcLedgerController({
      getContext: () => ctx,
      storageAdapter: createMemoryStorageAdapter(),
      fetchImpl: mockFetch,
    });
    const res = await controller.checkForPluginUpdate({ force: false });
    assert.equal(res.skipped, true);
    assert.deepEqual(calls, ['/api/extensions/discover']);
  });

  it('9. API presets save, overwrite by name, delete cleanly, and redact apiKey in diagnostic export', () => {
    const ctx = makeMockCtx([{ is_user: false, mes: '开场白' }]);
    const controller = createArcLedgerController({
      getContext: () => ctx,
      storageAdapter: createMemoryStorageAdapter(),
    });

    const r1 = controller.saveApiPreset({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-secret-ds-1234',
      model: 'deepseek-chat',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, false);

    const r2 = controller.saveApiPreset({
      name: 'Gemini',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-secret-gm-5678',
      model: 'gemini-2.5-flash',
    });
    assert.equal(r2.ok, true);
    assert.equal(controller.getApiPresets().length, 2);

    // Overwrite by case-insensitive name
    const r3 = controller.saveApiPreset({
      name: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-secret-ds-9999',
      model: 'deepseek-reasoner',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.updated, true);
    assert.equal(controller.getApiPresets().length, 2);
    assert.equal(controller.getApiPresets()[0].model, 'deepseek-reasoner');

    // Diagnostic export must redact preset apiKeys
    const diagJson = JSON.stringify(controller.exportDiagnosticBundle({ buildId: 'test' }));
    assert.ok(!diagJson.includes('sk-secret-ds-9999'), 'Preset apiKey must be redacted in diagnostic bundle');
    assert.ok(!diagJson.includes('sk-secret-gm-5678'), 'Preset apiKey must be redacted in diagnostic bundle');

    // Delete works
    const del = controller.deleteApiPreset(r2.preset.id);
    assert.equal(del.ok, true);
    assert.equal(controller.getApiPresets().length, 1);
  });
});
