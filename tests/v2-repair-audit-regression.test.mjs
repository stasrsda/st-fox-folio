import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  applyReflectorUpdate,
  truncateFromFloor,
  syncWaterlineWithChat,
} from '../src/ledger-store.js';
import {
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
  selectPeerVoiceAnchors,
} from '../src/compiler.js';
import { syncNativeMainTools } from '../src/native-tools-bridge.js';
import { createStorageAdapter } from '../src/storage-adapter.js';
import { createDecisionRouter } from '../src/decision-router.js';
import { createReadTools } from '../src/read-tools.js';
import { runConsistencyLinter } from '../src/consistency-linter.js';

test('Repair Audit Batch 1 & 2 Regression Suite', async (t) => {
  await t.test('1. Native /hide or /sys never triggers destructive truncateFromFloor when chatLength is passed', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_hide_safe', boundChatId: 'chat_hide_safe' });
    for (let f = 0; f < 5; f++) {
      applyObserverDelta(ledger, f, {
        frame: 'present',
        observations: [{ id: `obs_${f}`, fact: `第${f}楼事件`, knownBy: ['user'] }],
      });
    }
    assert.equal(ledger.lastArchivedFloor, 4);

    // Simulate user running /hide 3-5 so cleanedRows only has floors 0..2, while real chat.length is 6
    const cleanedRows = [
      { floor: 0, text: 'f0' },
      { floor: 1, text: 'f1' },
      { floor: 2, text: 'f2' },
    ];
    const water = syncWaterlineWithChat(ledger, cleanedRows, { skipLatestFloor: true, chatLength: 6 });
    assert.equal(water.truncated, false, 'hiding trailing floors must NOT trigger truncateFromFloor');
    assert.equal(ledger.lastArchivedFloor, 4);
    assert.equal(ledger.observations.length, 5);
  });

  await t.test('2. truncateFromFloor rolls back lastReflectorFloor and prunes orphan embeddingIndex IDs', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_trunc_refl', boundChatId: 'chat_trunc_refl' });
    applyObserverDelta(ledger, 2, { observations: [{ id: 'obs_2', fact: '二楼' }] });
    applyObserverDelta(ledger, 10, { observations: [{ id: 'obs_10', fact: '十楼' }] });
    ledger.lastReflectorFloor = 10;
    ledger.embeddingIndex = {
      _meta: { provider: 'openai', model: 'BAAI/bge-m3', dim: 4 },
      obs_2: { vec: [1, 0, 0, 0], textHash: 'h2' },
      obs_10: { vec: [0, 1, 0, 0], textHash: 'h10' },
    };

    truncateFromFloor(ledger, 6, { mode: 'delete' });
    assert.equal(ledger.lastReflectorFloor, 5, 'lastReflectorFloor must roll back to cutoff - 1');
    assert.ok(ledger.embeddingIndex.obs_2, 'surviving vector must remain');
    assert.equal(ledger.embeddingIndex.obs_10, undefined, 'truncated obs vector must be pruned');
    assert.ok(ledger.embeddingIndex._meta, '_meta must be preserved');
  });

  await t.test('3. Mode 3 syncNativeMainTools unregisters old tools even when ST returns a fresh ctx object on every call', () => {
    const unregistered = [];
    const registered = [];
    const makeFreshCtx = () => ({
      isToolCallingSupported: () => true,
      registerFunctionTool: (def) => registered.push(def.name),
      unregisterFunctionTool: (name) => unregistered.push(name),
    });
    const fakeReadTools = {
      definitions: [{ function: { name: 'search_ledger', description: 's', parameters: {} } }],
      executeTool: async () => '{}',
    };

    // First chat with ctx1
    const r1 = syncNativeMainTools({ ctx: makeFreshCtx(), enabled: true, readTools: fakeReadTools });
    assert.equal(r1.active, true);
    // Switch to second chat with a brand-new ctx2 object
    const r2 = syncNativeMainTools({ ctx: makeFreshCtx(), enabled: true, readTools: fakeReadTools });
    assert.equal(r2.active, true);
    assert.ok(unregistered.includes('arc_search_ledger'), 'must unregister prior tool even on fresh ctx2');
    // Clean up module-level set
    syncNativeMainTools({ ctx: makeFreshCtx(), enabled: false });
  });

  await t.test('4. storage-adapter CoW branch save syncs new ledgerId & boundChatId back onto live ledger', async () => {
    const adapter = createStorageAdapter({ fetchImpl: async () => new Response('{}', { status: 200 }), debounceMs: 0 });
    const ledger = createEmptyLedger({ ledgerId: 'lg_orig', boundChatId: 'chat_A' });
    const meta = {};
    const ref1 = await adapter.saveLedger(ledger, { chatMetadata: meta, currentChatId: 'chat_B', immediate: true });
    assert.notEqual(ref1.ledgerId, 'lg_orig');
    assert.equal(ledger.ledgerId, ref1.ledgerId, 'live ledger.ledgerId must update after CoW branch');
    assert.equal(ledger.boundChatId, 'chat_B', 'live ledger.boundChatId must update after CoW branch');

    // Second save on chat_B must NOT fork again
    const ref2 = await adapter.saveLedger(ledger, { chatMetadata: meta, currentChatId: 'chat_B', immediate: true });
    assert.equal(ref2.ledgerId, ref1.ledgerId, 'subsequent save on same branch must keep same ledgerId');
  });

  await t.test('5. Decision Router provider=auto routes non-Google OpenAI proxies serving Gemini models to /chat/completions', async () => {
    const calledUrls = [];
    const router = createDecisionRouter(
      { enabled: true, provider: 'auto', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk', model: 'google/gemini-2.0-flash-lite' },
      {
        fetchImpl: async (url) => {
          calledUrls.push(String(url));
          return new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ triggerDeepRecall: false, sceneChanged: false }) } }],
          }), { status: 200 });
        },
      },
    );
    await router.evaluateTurnRouting({ contextText: '喝茶' });
    assert.equal(calledUrls.length, 1);
    assert.ok(calledUrls[0].endsWith('/chat/completions'), `expected OpenAI /chat/completions, got ${calledUrls[0]}`);
  });

  await t.test('6. search_ledger indexes and returns epochs (no wasted epoch embeddings)', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_search', boundChatId: 'chat_ep_search' });
    ledger.epochs = [
      { id: 'ep_1', startFloor: 0, endFloor: 20, title: '和济堂退婚风波', summary: '主角当街援引大明律驳斥退婚', keyTurns: ['大明律'], consequences: [] },
    ];
    const tools = createReadTools({ ledger, chat: [] });
    const raw = await tools.executeTool('search_ledger', { query: '和济堂 退婚 大明律', types: ['epochs'] });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.hits.length, 1);
    assert.equal(parsed.hits[0].type, 'epoch');
    assert.equal(parsed.hits[0].id, 'ep_1');
  });

  await t.test('7. applyReflectorUpdate preserves staticPrefixSnapshot (KV cache) on no_new_anomaly empty updates', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_kv_keep', boundChatId: 'chat_kv_keep' });
    ledger.staticPrefixSnapshot = { text: '<arc_ledger_static>frozen</arc_ledger_static>', checkpointFloor: 10, reusedTurns: 3 };
    applyReflectorUpdate(ledger, { peerReflections: [], relationUpdates: [], threadUpdates: [] }, { currentFloor: 16 });
    assert.ok(ledger.staticPrefixSnapshot !== null, 'no-op Reflector cycle must NOT bust frozen staticPrefixSnapshot');
  });

  await t.test('8. @D0 purifies private/volatile fields, @D1 has zero pink-elephant prohibitions, voice anchors exclude secrets, and linter uses positive factual phrasing', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_clean_ep', boundChatId: 'chat_clean_ep' });
    applyObserverDelta(ledger, 2, {
      frame: 'present',
      peerSignals: [
        { id: 'peer_su', name: '苏晚棠', tier: 'core', currentMindset: '一时烦躁', summary: '药铺大小姐' },
        { id: 'peer_dead', name: '陈管事', tier: 'recurring', status: 'deceased' },
      ],
      relations: [
        { fromId: 'peer_su', toId: 'user', label: '未婚妻', surfaceAttitude: '端庄客气', innerAttitude: '暗中戒备', secretsWithheld: ['私下藏了账本'] },
        { fromId: 'user', toId: 'peer_su', label: '未婚夫', surfaceAttitude: '温和', innerAttitude: '隐瞒来历', secretsWithheld: ['主角其实是穿越者'] },
      ],
      observations: [
        { id: 'obs_priv', category: 'secret', visibility: 'inner_only', knownBy: ['peer_su'], fact: '苏晚棠暗中盘算转移药铺银两', verifiedQuotes: [{ speaker: 'peer_su', text: '这笔银子绝不能让外人知道。', floor: 2, verified: true }] },
        { id: 'obs_pub', category: 'event', visibility: 'spoken', knownBy: ['user', 'peer_su'], fact: '两人在药铺正厅议事', verifiedQuotes: [{ speaker: 'peer_su', text: '今日药材涨价两成，须早做打算。', floor: 2, verified: true }] },
      ],
      worldUpdates: {
        sceneState: { location: '和济堂正厅', presentPeers: ['peer_su'] },
        items: [{ id: 'itm_1', name: '青铜匣', status: '已毁', secrets: '暗格藏着密诏' }],
      },
    });

    const snap = compileStaticPrefixSnapshot(ledger, { budgetPreset: 'standard', recentWindow: 0 });
    assert.ok(!snap.text.includes('暗中盘算转移药铺银两'), '@D0 must exclude inner_only observations');
    assert.ok(!snap.text.includes('暗中戒备'), '@D0 must exclude private innerAttitude');
    assert.ok(!snap.text.includes('私下藏了账本'), '@D0 must exclude secretsWithheld');
    assert.ok(!snap.text.includes('暗格藏着密诏'), '@D0 must exclude item secrets');
    assert.ok(!snap.text.includes('一时烦躁'), '@D0 must exclude volatile currentMindset');

    // Voice anchors must exclude inner_only secret quotes and keep public spoken quotes
    const anchors = selectPeerVoiceAnchors(ledger, 'peer_su', { maxQuotes: 5 });
    assert.equal(anchors.length, 1);
    assert.ok(anchors[0].text.includes('今日药材涨价两成'));
    assert.ok(!anchors[0].text.includes('绝不能让外人知道'));

    // @D1 spotlight for peer_su must NOT leak user->peer_su secretsWithheld
    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '陈管事留下的青铜匣呢？',
      currentChatLength: 4,
      mode: 'pure_wide_prefix',
    });
    assert.ok(!dyn.text.includes('主角其实是穿越者'), '@D1 must not leak incoming user->peer secretsWithheld into peer dossier');
    assert.ok(!dyn.text.includes('严禁读心'), '@D1 must not contain 严禁读心');
    assert.ok(!dyn.text.includes('请勿直接作为活人'), 'linter must not contain negative pink-elephant imagery');

    const warnings = runConsistencyLinter({ ledger, latestUserText: '陈管事和青铜匣', currentFloor: 4 });
    assert.ok(warnings.length >= 2);
    for (const w of warnings) {
      assert.ok(!/请勿|严禁|灵异/.test(w.message), `linter warning must be factual/positive, got: ${w.message}`);
    }
  });
});
