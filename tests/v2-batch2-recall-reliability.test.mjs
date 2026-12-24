import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyLedger, applyObserverDelta } from '../src/ledger-store.js';
import { runMemorySubagent } from '../src/subagent-runner.js';
import { compileDynamicInjection } from '../src/compiler.js';
import { createArcLedgerController } from '../index.js';
import { createStorageAdapter } from '../src/storage-adapter.js';

function makeLedgerWithObs() {
  const ledger = createEmptyLedger({ ledgerId: 'lg_b2', boundChatId: 'chat_b2' });
  applyObserverDelta(ledger, 1, {
    frame: 'present',
    peerSignals: [{ id: 'peer_su', name: '苏婉', tier: 'core' }],
    observations: [
      {
        id: 'obs_jade_token',
        fact: '苏婉将一枚刻着北境军徽的青玉佩交给了主角。',
        visibility: 'spoken',
        knownBy: ['user', 'peer_su'],
      },
    ],
    threads: [
      {
        id: 'th_jade',
        type: 'plot_mystery',
        title: '北境军徽玉佩来历',
        detail: '查明玉佩背后的兵部密档',
        status: 'armed',
        involvedPeers: ['user', 'peer_su'],
        knownBy: ['user', 'peer_su'],
        triggerCues: ['玉佩', '北境'],
      },
    ],
  });
  return ledger;
}

describe('Batch 2 Task 1: Subagent Turn-0 Unarchived Context, Final-Turn Tool Omission & Explicit Status', () => {
  it('sends tools & unarchivedRecentFloors on Turn 0, omits both on final Turn 1, and returns status: ok (Review Focus #1)', async () => {
    const ledger = makeLedgerWithObs();
    const chat = [
      { name: '苏婉', is_user: false, mes: '开场白' },
      { name: '陆沉', is_user: true, mes: '已归档楼层' },
      { name: '苏婉', is_user: false, mes: '未归档第2楼：苏婉压低声音提起玉佩。' },
      { name: '陆沉', is_user: true, mes: '我摸出怀里的玉佩端详。' },
    ];

    const seenTurns = [];
    const res = await runMemorySubagent({
      ledger,
      chat,
      latestUserText: '我摸出怀里的玉佩端详。',
      maxTurns: 2,
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          const payload = JSON.parse(req.userPrompt);
          seenTurns.push({
            hasTools: Array.isArray(req.tools) && req.tools.length > 0,
            hasUnarchived: Array.isArray(payload.unarchivedRecentFloors) && payload.unarchivedRecentFloors.length > 0,
            omittedFlag: Boolean(payload.unarchivedRecentFloorsOmitted),
            turn: payload.turn,
          });
          if (seenTurns.length === 1) {
            return {
              toolCalls: [{ id: 'tc_1', name: 'search_ledger', arguments: JSON.stringify({ query: '玉佩' }) }],
              content: '',
            };
          }
          return {
            toolCalls: [],
            content: JSON.stringify({
              items: [{ sourceObsIds: ['obs_jade_token'], summary: '苏婉曾交出刻着北境军徽的青玉佩。' }],
            }),
          };
        },
      },
    });

    assert.equal(seenTurns.length, 2);
    assert.equal(seenTurns[0].hasTools, true, 'Turn 0 must pass tools');
    assert.equal(seenTurns[0].hasUnarchived, true, 'Turn 0 must pass unarchivedRecentFloors');
    assert.equal(seenTurns[1].hasTools, false, 'Final turn must omit tools to guarantee synthesis');
    assert.equal(seenTurns[1].hasUnarchived, false, 'Turn 1 must NOT resend unarchivedRecentFloors');
    assert.equal(seenTurns[1].omittedFlag, true, 'Turn 1 should note unarchivedRecentFloorsOmitted');
    assert.equal(res.status, 'ok');
    assert.equal(res.timedOut, false);
    assert.equal(res.items.length, 1);
  });

  it('returns status: timeout & timedOut: true on timeout (Review Focus #2)', async () => {
    const ledger = makeLedgerWithObs();
    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '你好',
      timeoutMs: 25,
      apiConfig: {
        maxRetries: 0,
        customTransport: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('LLM_TIMEOUT')), { once: true });
          }),
      },
    });
    assert.equal(res.status, 'timeout');
    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, false);
    assert.deepEqual(res.items, []);
  });

  it('returns status: parse_error when final turn emits invalid non-JSON text', async () => {
    const ledger = makeLedgerWithObs();
    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '查玉佩',
      maxTurns: 2,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => ({
          toolCalls: [],
          content: '抱歉，我整理了一下发现没什么可返回的纯文本。',
        }),
      },
    });
    assert.equal(res.status, 'parse_error');
    assert.equal(res.timedOut, false);
    assert.equal(res.aborted, false);
    assert.deepEqual(res.items, []);
  });

  it('appends parseError feedback to toolHistory on non-final turn JSON parse failure', async () => {
    const ledger = makeLedgerWithObs();
    const seenToolHistories = [];
    let callIdx = 0;
    const res = await runMemorySubagent({
      ledger,
      chat: [],
      latestUserText: '查玉佩',
      maxTurns: 3,
      apiConfig: {
        maxRetries: 0,
        customTransport: async (req) => {
          callIdx += 1;
          const payload = JSON.parse(req.userPrompt);
          seenToolHistories.push(payload.toolHistory);
          if (callIdx === 1) {
            return { toolCalls: [], content: '这里不小心输出了非JSON文本' };
          }
          return {
            toolCalls: [],
            content: JSON.stringify({
              items: [{ sourceObsIds: ['obs_jade_token'], summary: '苏婉交出青玉佩。' }],
            }),
          };
        },
      },
    });
    assert.equal(callIdx, 2);
    assert.ok(seenToolHistories[1].some(e => typeof e?.parseError === 'string' && e.parseError.length > 0), 'Turn 2 must see parseError feedback from Turn 1');
    assert.equal(res.status, 'ok');
    assert.equal(res.items.length, 1);
  });
});

describe('Batch 2 Task 2: Mode 2 Graceful Local Fallback in compiler.js', () => {
  it('falls back to local Mode 1 briefing when mode is hybrid_subagent and subagentBriefing is null (Review Focus #4)', () => {
    const ledger = makeLedgerWithObs();
    const dyn = compileDynamicInjection({
      ledger,
      latestUserText: '我问苏婉这枚北境军徽玉佩到底从何而来？',
      mode: 'hybrid_subagent',
      subagentBriefing: null,
      options: { enableRawFloorRecall: false, enableConsistencyLinter: false },
    });
    assert.ok(dyn.text.includes('北境军徽玉佩来历'), 'Mode 2 with null briefing must fall back to local Mode 1 briefing');
  });

  it('falls back to local Mode 1 briefing when subagentBriefing has status timeout or parse_error', () => {
    const ledger = makeLedgerWithObs();
    const dynTimeout = compileDynamicInjection({
      ledger,
      latestUserText: '北境军徽玉佩怎么回事？',
      mode: 'hybrid_subagent',
      subagentBriefing: { status: 'timeout', timedOut: true, aborted: false, items: [] },
      options: { enableRawFloorRecall: false, enableConsistencyLinter: false },
    });
    assert.ok(dynTimeout.text.includes('北境军徽玉佩来历'), 'Mode 2 timeout briefing must fall back to local Mode 1 briefing');

    const dynParse = compileDynamicInjection({
      ledger,
      latestUserText: '北境军徽玉佩怎么回事？',
      mode: 'hybrid_subagent',
      subagentBriefing: { status: 'parse_error', timedOut: false, aborted: false, items: [] },
      options: { enableRawFloorRecall: false, enableConsistencyLinter: false },
    });
    assert.ok(dynParse.text.includes('北境军徽玉佩来历'), 'Mode 2 parse_error briefing must fall back to local Mode 1 briefing');
  });

  it('keeps briefing empty when subagentBriefing explicitly succeeded with status: ok and items: []', () => {
    const ledger = makeLedgerWithObs();
    const dynOkEmpty = compileDynamicInjection({
      ledger,
      latestUserText: '北境军徽玉佩怎么回事？',
      mode: 'hybrid_subagent',
      subagentBriefing: { status: 'ok', timedOut: false, aborted: false, items: [] },
      options: { enableRawFloorRecall: false, enableConsistencyLinter: false },
    });
    assert.ok(!dynOkEmpty.text.includes('【克制情绪与伏笔简报】'), 'explicit status: ok empty briefing must not be overridden');
    assert.ok(!dynOkEmpty.text.includes('北境军徽玉佩来历'), 'explicit status: ok empty briefing must not inject Mode 1 thread');
  });
});

describe('Batch 2 Task 3: Recall Cache Integrity, MVU Deltas Preservation & Native Popup Escape', () => {
  it('503 retry hits recall cache even when background Observer advances lastArchivedFloor (Review Focus #3)', async () => {
    const chat = [
      { name: '苏婉', is_user: false, mes: '开场白' },
      { name: '陆沉', is_user: true, mes: '我问起北境军徽玉佩的来历。', swipe_id: 0 },
    ];
    const prompts = new Map();
    const ctx = {
      chatId: 'chat_503_cache',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '苏婉',
      maxContext: 32000,
      characters: [{ name: '苏婉', description: '掌柜' }],
      extensionSettings: {},
      chatMetadata: {},
      chat,
      setExtensionPrompt(k, v) { prompts.set(k, v); },
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });

    let llmCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      llmCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [{ sourceObsIds: ['obs_jade_token'], summary: '苏婉交出青玉佩。' }],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      };
    };

    try {
      const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
      controller.updateSettings({
        readMode: 'hybrid_subagent',
        subagentGateMode: 'always',
        autoArchiveEnabled: false,
        rawFloorRecallEnabled: false,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'test-model' },
      });
      await controller.onChatChanged();
      const ledger = controller.getActiveLedger();
      applyObserverDelta(ledger, 0, {
        frame: 'present',
        peerSignals: [{ id: 'peer_su', name: '苏婉', tier: 'core' }],
        observations: [{ id: 'obs_jade_token', fact: '苏婉将青玉佩交给了主角。', visibility: 'spoken', knownBy: ['user', 'peer_su'] }],
      });

      // Turn 1: subagent runs (llmCalls becomes 1)
      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(llmCalls, 1);

      // Simulate background Observer advancing lastArchivedFloor during a 503 failure
      ledger.lastArchivedFloor += 1;

      // Retry identical user turn -> MUST hit cache, NOT call subagent again!
      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(llmCalls, 1, '503 retry after lastArchivedFloor advance must hit recall cache');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does NOT cache non-ok (parse_error) subagent result so next retry actually re-runs subagent (Review Focus #2)', async () => {
    const chat = [
      { name: '苏婉', is_user: false, mes: '开场白' },
      { name: '陆沉', is_user: true, mes: '再问一次玉佩的事。', swipe_id: 0 },
    ];
    const ctx = {
      chatId: 'chat_nocache_err',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '苏婉',
      maxContext: 32000,
      characters: [{ name: '苏婉', description: '掌柜' }],
      extensionSettings: {},
      chatMetadata: {},
      chat,
      setExtensionPrompt() {},
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });

    let llmCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      llmCalls += 1;
      if (llmCalls <= 2) {
        // Return invalid non-JSON across both turns -> parse_error
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: '非JSON杂讯' }, finish_reason: 'stop' }] }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ items: [{ sourceObsIds: ['obs_jade_token'], summary: '青玉佩' }] }) }, finish_reason: 'stop' }],
        }),
      };
    };

    try {
      const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
      controller.updateSettings({
        readMode: 'hybrid_subagent',
        subagentGateMode: 'always',
        subagentMaxTurns: 2,
        haltOnSubagentError: false,
        autoArchiveEnabled: false,
        rawFloorRecallEnabled: false,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'test-model' },
      });
      await controller.onChatChanged();
      const ledger = controller.getActiveLedger();
      applyObserverDelta(ledger, 0, {
        frame: 'present',
        peerSignals: [{ id: 'peer_su', name: '苏婉', tier: 'core' }],
        observations: [{ id: 'obs_jade_token', fact: '苏婉交出青玉佩。', visibility: 'spoken', knownBy: ['user', 'peer_su'] }],
      });

      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(llmCalls, 2);

      // Second attempt on same turn MUST NOT hit cache; it must re-run subagent and succeed!
      await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
      assert.equal(llmCalls, 3, 'parse_error briefing must NOT be cached');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('preserves MVU recentDeltas from MESSAGE_RECEIVED across subsequent refreshMvuNow / onGenerateInterceptor at same chat length (Review Focus #5)', async () => {
    const chat = [
      { name: '苏婉', is_user: false, mes: '开场白', variables: [{ stat_data: { 好感: 10 } }] },
      { name: '陆沉', is_user: true, mes: '我送她一支木簪。' },
      { name: '苏婉', is_user: false, mes: '她微微一笑。', variables: [{ stat_data: { 好感: 10 } }] },
    ];
    const ctx = {
      chatId: 'chat_mvu_keep',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '苏婉',
      maxContext: 32000,
      characters: [{ name: '苏婉', description: '掌柜' }],
      extensionSettings: {},
      chatMetadata: {},
      chat,
      setExtensionPrompt() {},
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });
    const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
    controller.updateSettings({ readMode: 'pure_wide_prefix', autoArchiveEnabled: false, rawFloorRecallEnabled: false });
    await controller.onChatChanged();

    // New AI reply arrives changing 好感 10 -> 25
    chat.push({ name: '苏婉', is_user: false, mes: '她把木簪插在发间。', variables: [{ stat_data: { 好感: 25 } }] });
    await controller.refreshMvuNow();
    assert.ok(controller.getActiveLedger().mvuMirror.recentDeltas.length > 0, 'should detect 好感 10 -> 25 delta');

    // User sends next turn (chat.length advances 4 -> 5 with is_user: true) -> onGenerateInterceptor MUST preserve recentDeltas!
    chat.push({ name: '陆沉', is_user: true, mes: '我笑着问她喜欢吗？' });
    await controller.onGenerateInterceptor(chat, 32000, () => {}, 'normal');
    assert.ok(
      controller.getActiveLedger().mvuMirror.recentDeltas.length > 0,
      'recentDeltas must NOT be wiped to [] when user sends next turn',
    );

    // Next AI reply arrives with NO stat_data change -> recentDeltas now clears to []
    chat.push({ name: '苏婉', is_user: false, mes: '她点了点头。', variables: [{ stat_data: { 好感: 25 } }] });
    await controller.refreshMvuNow();
    assert.equal(
      controller.getActiveLedger().mvuMirror.recentDeltas.length,
      0,
      'recentDeltas should clear once a new AI reply arrives with no further stat changes',
    );
  });

  it('showNativeErrorPopup renders escaped HTML via ctx.callGenericPopup without ReferenceError', async () => {
    const popups = [];
    const ctx = {
      chatId: 'chat_popup_esc',
      characterId: 0,
      groupId: null,
      name1: '陆沉',
      name2: '苏婉',
      maxContext: 32000,
      characters: [{ name: '苏婉', description: '掌柜' }],
      extensionSettings: {},
      chatMetadata: {},
      chat: [{ name: '苏婉', is_user: false, mes: '开场白' }],
      setExtensionPrompt() {},
      saveSettingsDebounced() {},
      saveMetadataDebounced() {},
      saveChat() {},
      callGenericPopup(html) { popups.push(html); },
    };
    const storage = createStorageAdapter({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
      debounceMs: 0,
    });
    const origFetch = globalThis.fetch;
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    globalThis.window = {};
    globalThis.document = {};
    globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '<script>alert(1)</script>' });

    try {
      const controller = createArcLedgerController({ getContext: () => ctx, storageAdapter: storage });
      controller.updateSettings({
        readMode: 'hybrid_subagent',
        subagentGateMode: 'always',
        haltOnSubagentError: true,
        autoArchiveEnabled: false,
        rawFloorRecallEnabled: false,
        apiConfig: { channel: 'direct', baseUrl: 'https://mock.local/v1', apiKey: 'sk-test', model: 'test-model' },
      });
      await controller.onChatChanged();
      await controller.onGenerateInterceptor(ctx.chat, 32000, () => {}, 'normal');

      assert.ok(popups.length >= 1, 'callGenericPopup must be invoked without ReferenceError on escapeHtml');
      assert.ok(!popups[0].includes('<script>alert(1)</script>'), 'error message HTML must be escaped');
      assert.ok(popups[0].includes('&lt;script&gt;'), 'escaped script tag must appear in popup HTML');
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete globalThis.window; else globalThis.window = origWindow;
      if (origDocument === undefined) delete globalThis.document; else globalThis.document = origDocument;
    }
  });
});
