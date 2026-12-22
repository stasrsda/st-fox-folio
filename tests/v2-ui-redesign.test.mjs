import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

import {
  UI_THEMES,
  resolveUiThemeId,
  getThemeById,
  escapeHtml,
} from '../src/ui/themes.js';
import {
  renderSwitch,
  renderSegmentedControl,
  renderPill,
} from '../src/ui/dialog-kit.js';
import {
  API_SLOT_DEFS,
  isSlotConfigured,
  getSlotStatusMeta,
} from '../src/ui/modals-api.js';
import { PROMPT_ITEMS } from '../src/ui/modals-tools.js';

describe('FoxFolio UI Redesign — Themes & Dialog Kit (20261221-5)', () => {
  it('exposes all 5 backward-compatible themes and safely falls back unknown theme IDs', () => {
    const ids = UI_THEMES.map(t => t.id);
    for (const reqId of ['ivory_jade', 'midnight_star', 'crimson_sakura', 'ink_bamboo', 'cyber_nebula']) {
      assert.ok(ids.includes(reqId), `Missing theme ${reqId}`);
    }
    assert.equal(resolveUiThemeId('unknown_theme'), 'ivory_jade');
    assert.equal(resolveUiThemeId('midnight_star'), 'midnight_star');
    assert.equal(getThemeById('midnight_star').colorScheme, 'dark');
    assert.equal(getThemeById('ivory_jade').colorScheme, 'light');
  });

  it('escapes HTML special characters against XSS in escapeHtml, renderSwitch, renderPill, and renderSegmentedControl', () => {
    assert.equal(escapeHtml('<script>"x" & \'y\'</script>'), '&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;');

    const sw = renderSwitch({
      id: 'arc-test-sw',
      checked: true,
      ariaLabel: '启用 "测试" <开关>',
      dataAttrs: { slot: 'reflector' },
    });
    assert.ok(sw.includes('role="switch"'));
    assert.ok(sw.includes('id="arc-test-sw"'));
    assert.ok(sw.includes('checked'));
    assert.ok(sw.includes('data-slot="reflector"'));
    assert.ok(!sw.includes('<开关>'));

    const pill = renderPill('<img onerror=alert(1)>', 'ok');
    assert.ok(pill.includes('arc-pill ok'));
    assert.ok(!pill.includes('<img'));

    const seg = renderSegmentedControl({
      id: 'arc-seg-test',
      ariaLabel: '切换',
      activeValue: 'b',
      dataAttr: 'mode',
      options: [
        { value: 'a', label: '选项A' },
        { value: 'b', label: '选项<b>B</b>' },
      ],
    });
    assert.ok(seg.includes('data-mode="b"'));
    assert.ok(seg.includes('aria-pressed="true"'));
    assert.ok(!seg.includes('<b>B</b>'));
  });

  it('enforces Modern Web Guidance patterns in style.css and never mutates host :root color-scheme', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'style.css'), 'utf8');
    assert.ok(css.includes('overscroll-behavior: contain'), 'modal dialog/backdrop must contain overscroll');
    assert.ok(css.includes('@starting-style'), 'top-layer entry must use @starting-style');
    assert.ok(css.includes('transition-behavior: allow-discrete'), 'discrete transitions must be declared separately');
    assert.ok(css.includes('safe-area-inset-bottom'), 'mobile bottom nav/sheet must respect safe area');
    assert.ok(css.includes('scroll-padding-bottom'), 'scroll container must clear fixed bottom nav');
    assert.ok(css.includes('pointer: coarse'), 'touch targets must scale on coarse pointers');
    assert.ok(css.includes('container:'), 'layout must use CSS container queries');
    assert.ok(css.includes('prefers-reduced-motion'), 'motion must respect prefers-reduced-motion');
    assert.ok(!/:root\s*\{[^}]*color-scheme\s*:/i.test(css), 'must not pollute SillyTavern host :root color-scheme');
  });

  it('computes accurate 7-slot API status metadata and guards unconfigured optional slots (Review Focus #1)', () => {
    assert.equal(API_SLOT_DEFS.length, 7);
    const baseSettings = {
      readMode: 'hybrid_subagent',
      autoArchiveEnabled: true,
      reflectorEnabled: true,
      reflectorBillingMode: 'token',
      epochCompactionEnabled: false,
      apiConfig: { channel: 'direct', baseUrl: 'https://api.test/v1', apiKey: 'sk-123', model: 'gemini-2.5-flash' },
      observerApiConfig: { useSameAsMain: true, baseUrl: '', apiKey: '', model: '' },
      reflectorApiConfig: { useSameAsObserver: true, baseUrl: '', apiKey: '', model: '' },
      epochApiConfig: { useSameAsReflector: true, baseUrl: '', apiKey: '', model: '' },
      decisionRouterConfig: { enabled: false, baseUrl: '', apiKey: '', model: '' },
      embeddingRecallConfig: { enabled: false, baseUrl: '', apiKey: '', model: '' },
      rerankerConfig: { enabled: false, baseUrl: '', apiKey: '', model: 'BAAI/bge-reranker-v2-m3' },
    };

    assert.equal(isSlotConfigured('main', baseSettings), true);
    assert.equal(isSlotConfigured('decision', baseSettings), false);
    assert.equal(isSlotConfigured('embedding', baseSettings), false);
    assert.equal(isSlotConfigured('reranker', baseSettings), false);

    const reflMeta = getSlotStatusMeta('reflector', baseSettings);
    assert.equal(reflMeta.enabled, true);
    assert.match(reflMeta.detailText, /复用|按量/);

    const epochMeta = getSlotStatusMeta('epoch', baseSettings);
    assert.equal(epochMeta.enabled, false);
    assert.equal(epochMeta.badgeTone, 'muted');

    assert.equal(PROMPT_ITEMS.length, 10);
    const keys = PROMPT_ITEMS.map(p => p.key);
    assert.ok(keys.includes('decisionRouting'));
    assert.ok(keys.includes('decisionAudit'));
    assert.ok(keys.includes('decisionRerank'));
  });

  it('imports all 10 src/ui/*.js modules cleanly in Node without DOM globals', async () => {
    const uiDir = path.join(repoRoot, 'src', 'ui');
    const files = fs.readdirSync(uiDir).filter(f => f.endsWith('.js')).sort();
    assert.equal(files.length, 10, `Expected 10 UI modules, got ${files.length}`);
    for (const file of files) {
      const mod = await import(`../src/ui/${file}`);
      assert.ok(mod && typeof mod === 'object', `${file} should export an object`);
    }
  });

  it('ships all 4 Nano Banana visual assets and registers every UI module & asset in PLUGIN_ASSET_FILES (Review Focus #5)', () => {
    const expectedAssets = [
      'assets/ui-mascot-orb.jpg',
      'assets/ui-banner-ivory.jpg',
      'assets/ui-banner-midnight.jpg',
      'assets/ui-banner-sakura.jpg',
    ];
    for (const rel of expectedAssets) {
      const full = path.join(repoRoot, rel);
      assert.ok(fs.existsSync(full), `Missing Banana asset ${rel}`);
      assert.ok(fs.statSync(full).size > 10000, `Banana asset ${rel} looks unexpectedly small`);
    }

    const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');
    const match = indexSrc.match(/const PLUGIN_ASSET_FILES = \[([\s\S]*?)\];/);
    assert.ok(match, 'PLUGIN_ASSET_FILES array must exist in index.js');
    const listed = [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]);

    for (const rel of listed) {
      assert.ok(fs.existsSync(path.join(repoRoot, rel)), `PLUGIN_ASSET_FILES entry does not exist on disk: ${rel}`);
    }
    for (const rel of expectedAssets) {
      assert.ok(listed.includes(rel), `PLUGIN_ASSET_FILES must include ${rel}`);
    }
    const uiFiles = fs.readdirSync(path.join(repoRoot, 'src', 'ui')).filter(f => f.endsWith('.js'));
    for (const f of uiFiles) {
      assert.ok(listed.includes(`src/ui/${f}`), `PLUGIN_ASSET_FILES must include src/ui/${f}`);
    }
  });

  it('converts camelCase dataAttrs/dataAttr to kebab-case HTML attributes in dialog-kit', () => {
    const sw = renderSwitch({
      id: 'arc-kebab-sw',
      checked: false,
      dataAttrs: { toggleSlot: 'decision', toggleBuiltin: 'items' },
    });
    assert.ok(sw.includes('data-toggle-slot="decision"'), `Expected data-toggle-slot, got: ${sw}`);
    assert.ok(sw.includes('data-toggle-builtin="items"'), `Expected data-toggle-builtin, got: ${sw}`);

    const seg = renderSegmentedControl({
      activeValue: 'inherit',
      dataAttr: 'slotSource',
      options: [{ value: 'inherit', label: '复用' }],
    });
    assert.ok(seg.includes('data-slot-source="inherit"'), `Expected data-slot-source, got: ${seg}`);
  });

  it('uses exact controller/store settings keys, slot keys, banner fields, and store signatures across src/ui', () => {
    const readUi = (name) => fs.readFileSync(path.join(repoRoot, 'src', 'ui', name), 'utf8');
    const modalsApi = readUi('modals-api.js');
    const modalsTools = readUi('modals-tools.js');
    const tabHub = readUi('tab-hub.js');
    const tabMemory = readUi('tab-memory.js');
    const tabPeers = readUi('tab-peers.js');
    const tabWorld = readUi('tab-world.js');
    const workbench = readUi('workbench.js');

    // Exact settings keys matching createDefaultSettingsV2()
    assert.ok(modalsApi.includes('autoArchiveEnabled'), 'modals-api must use autoArchiveEnabled');
    assert.ok(tabHub.includes('autoArchiveEnabled'), 'tab-hub must use autoArchiveEnabled');
    assert.ok(modalsTools.includes('reflectorInterval'), 'modals-tools must use reflectorInterval');
    assert.ok(modalsTools.includes('autoHideArchivedFloors'), 'modals-tools must use autoHideArchivedFloors');
    assert.ok(modalsTools.includes('rawFloorRecallEnabled'), 'modals-tools must use rawFloorRecallEnabled');
    assert.ok(modalsTools.includes('value="manual"'), 'subagentGateMode must use manual (not never)');

    // Exact testSlotKey values matching index.js testSlotConnection/fetchSlotModels
    assert.ok(modalsApi.includes("testSlotKey: 'observer'"));
    assert.ok(modalsApi.includes("testSlotKey: 'reflector'"));
    assert.ok(modalsApi.includes("testSlotKey: 'decision_router'"));
    assert.ok(modalsApi.includes("testSlotKey: 'embedding_recall'"));
    assert.ok(modalsApi.includes('Array.isArray(res)'), 'fetchSlotModels returns an array of model IDs');

    // Exact store signatures: 6-arg setEntityFieldLock & object-arg deleteObservationQuote
    assert.ok(tabMemory.includes("setEntityFieldLock(ledger, 'observation', obs.id, 'fact', obs.fact,"), 'tab-memory must pass 6 args to setEntityFieldLock');
    assert.ok(tabPeers.includes("setEntityFieldLock(ledger, 'peer', peerId, 'summary', peer.summary,"), 'tab-peers must pass 6 args to setEntityFieldLock');
    assert.ok(tabMemory.includes('{ quoteIndex: qIdx }') && tabMemory.includes('res?.deleted'), 'tab-memory deleteObservationQuote must pass { quoteIndex } and check res.deleted');
    assert.ok(tabPeers.includes('{ quoteIndex:') && tabPeers.includes('res?.deleted'), 'tab-peers deleteObservationQuote must pass { quoteIndex } and check res.deleted');

    // Exact relation graph signature
    assert.ok(tabPeers.includes('buildRelationGraphView({') && tabPeers.includes('view.svgHtml'), 'tab-peers must pass options object to buildRelationGraphView and render view.svgHtml');

    // Exact workbench runtimeStatus banner fields
    assert.ok(workbench.includes('status.conflictState'));
    assert.ok(workbench.includes('status.dirtyFloors'));
    assert.ok(workbench.includes('status.hasDeleteUndo'));

    // Exact hub/world/memory/peers/diag shapes
    assert.ok(tabHub.includes('res?.synced'), 'tab-hub must read syncDynamicWorldbookNow().synced');
    assert.ok(tabWorld.includes('userRequest:'), 'tab-world must pass { userRequest } to runCardSchemaBootstrap');
    assert.ok(tabMemory.includes('ep.startFloor') && tabMemory.includes('ep.foldedObservationIds'), 'tab-memory must read startFloor/foldedObservationIds');
    assert.ok(tabPeers.includes('h.prevValue'), 'tab-peers must read appearanceHistory[].prevValue');
    assert.ok(modalsTools.includes('ev.t') && modalsTools.includes('ev.d'), 'modals-tools must read diag event t and d');
  });
});
