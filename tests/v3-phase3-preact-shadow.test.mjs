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
  assert.ok(!workbenchSrc.includes('    ctx,\n'), 'workbench.js must not pass undefined ctx to mountWorkbenchBanners');
});
