import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  statusSignal,
  settingsSignal,
  visibleErrorsSignal,
  driftAlertsSignal,
  syncSignalsFromController,
  bindControllerToSignals,
} from '../src/ui/state.js';
import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { createReadTools } from '../src/read-tools.js';
import { buildObserverSystemPrompt } from '../src/write-agents.js';

test('Phase 3 Preact Signals Store: syncs controller status, settings, drift alerts, and visible errors reactively', () => {
  let listener = null;
  let mockStatus = {
    state: 'idle',
    label: '就绪',
    postDriftAlerts: [{ kind: 'post_deceased_alive', severity: 'high', message: '已故角色开口' }],
  };
  let mockSettings = { enabled: true, antiSlopEnabled: true };
  let mockErrors = [{ slot: 'observer', message: '测试报错' }];

  const mockController = {
    getRuntimeStatus: () => mockStatus,
    getSettings: () => mockSettings,
    getActiveLedger: () => ({ ledgerId: 'lg_sig_1', observations: [] }),
    getVisibleErrors: () => mockErrors,
    subscribeStatus: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
  };

  const unsub = bindControllerToSignals(mockController);
  assert.equal(statusSignal.value.label, '就绪');
  assert.equal(settingsSignal.value.enabled, true);
  assert.equal(driftAlertsSignal.value.length, 1);
  assert.equal(visibleErrorsSignal.value.length, 1);

  // Mutate and trigger status listener
  mockStatus = { state: 'working', label: '查档中', postDriftAlerts: [] };
  mockErrors = [];
  listener?.();
  assert.equal(statusSignal.value.label, '查档中');
  assert.equal(driftAlertsSignal.value.length, 0);
  assert.equal(visibleErrorsSignal.value.length, 0);

  unsub();
  assert.equal(listener, null);
  syncSignalsFromController(null); // no-op safety check
});

test('Phase 3 Shadow DOM & Preact TSX integration: all UI containers wire into shadow-host and WorkbenchBanners TSX', () => {
  const baseDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const shadowSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/shadow-host.ts'), 'utf8');
  const dialogKitSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/dialog-kit.js'), 'utf8');
  const workbenchSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/workbench.js'), 'utf8');
  const orbSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/floating-orb.js'), 'utf8');
  const themesSrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/themes.js'), 'utf8');
  const bannersTsx = fs.readFileSync(path.resolve(baseDir, '../src/ui/components/WorkbenchBanners.tsx'), 'utf8');

  assert.ok(shadowSrc.includes("attachShadow({ mode: 'open' })"));
  assert.ok(shadowSrc.includes('data-foxfolio-css'));
  assert.ok(dialogKitSrc.includes('getShadowContainer'));
  assert.ok(workbenchSrc.includes('mountWorkbenchBanners'));
  assert.ok(workbenchSrc.includes('getShadowRoot()?.activeElement'));
  assert.ok(orbSrc.includes('getShadowContainer'));
  assert.ok(orbSrc.includes('composedPath'));
  assert.ok(themesSrc.includes('applyShadowTheme'));
  assert.ok(bannersTsx.includes('export function WorkbenchBanners'));
  assert.ok(workbenchSrc.includes('ctx: initialCtx,'), 'workbench.js must pass initialCtx to mountWorkbenchBanners');
});

test('Observation decoupling: Observer prompt drops mandatory quoteRefs, Tab 2 hides raw quote boxes, and search_ledger matches exact raw-floor terms via chat[]', async () => {
  const sysPrompt = buildObserverSystemPrompt(true);
  assert.ok(!sysPrompt.includes('"quoteRefs":'), 'Observer schema should no longer mandate quoteRefs on every observation');

  const baseDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const tabMemorySrc = fs.readFileSync(path.resolve(baseDir, '../src/ui/tab-memory.js'), 'utf8');
  assert.ok(!tabMemorySrc.includes('arc-quote-list'), 'Tab 2 observation cards should no longer render raw verifiedQuotes boxes');

  // Even when obs.fact is brief and obs.verifiedQuotes is empty, search_ledger finds exact raw-floor codeword via chat[]
  const ledger = createEmptyLedger({ chatId: 'chat_raw_boost' });
  applyObserverDelta(ledger, 2, {
    frame: 'present',
    observations: [
      { id: 'obs_2_1', fact: '主角在山谷发出联络哨声', visibility: 'spoken', knownBy: ['user'] },
    ],
  });
  const chat = [
    { is_user: false, mes: '开局。' },
    { is_user: true, mes: '出发。' },
    { is_user: false, mes: '你吹出一串赤尾猎手特有的“两短一长”暗号尖哨，远处山坡立刻亮起火把。' },
  ];
  const tools = createReadTools({ ledger, chat });
  const rawRes = await tools.executeTool('search_ledger', { query: '两短一长暗号', limit: 5 });
  const parsed = JSON.parse(rawRes);
  assert.ok(parsed.hits.some(h => h.id === 'obs_2_1'), 'search_ledger should match raw-floor codeword via chat[sourceFloor]');
});
