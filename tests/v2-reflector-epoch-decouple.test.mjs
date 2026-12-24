import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createEmptyLedger,
  applyObserverDelta,
  applyPeerLifecycleTransitions,
  applyEpochCompaction,
  applyReflectorUpdate,
  setEntityFieldLock,
} from '../src/ledger-store.js';
import {
  runStandaloneEpochCompaction,
} from '../src/write-agents.js';
import {
  createArcLedgerController,
} from '../index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function createInMemoryStorage() {
  const store = new Map();
  return {
    async loadLedger(ref) {
      const key = typeof ref === 'string' ? ref : ref?.ledgerId || 'default';
      return store.has(key) ? structuredClone(store.get(key)) : null;
    },
    async saveLedger(ledger) {
      const key = ledger.ledgerId || ledger.boundChatId || 'default';
      store.set(key, structuredClone(ledger));
      return { saved: true, key };
    },
    async deleteLedger(ref) {
      const key = typeof ref === 'string' ? ref : ref?.ledgerId || 'default';
      store.delete(key);
      return { deleted: true };
    },
    async listLedgers() {
      return [...store.keys()];
    },
    _store: store,
  };
}

function createMockContext(chat = [], overrides = {}) {
  return {
    chatId: 'chat_decouple_1',
    groupId: null,
    characterId: 0,
    characters: [{ name: '苏清寒' }],
    chat,
    extensionSettings: {},
    saveSettingsDebounced() {},
    setExtensionPrompt() {},
    getRequestHeaders() { return {}; },
    ...overrides,
  };
}

function seedLongObservations(ledger, count = 6, startFloor = 1) {
  const topics = [
    '在青石镇北渡口核验了失踪商队的货运账簿与船工口供，发现三艘盐船夜半改道驶向寒江下游。',
    '在西市铁匠铺查出带有北境玄铁印记的箭簇残片，掌柜透露半月前曾有蒙面客重金定制暗扣。',
    '在城隍庙偏殿截获影阁暗桩留下的竹筒密信，破译后指向州府粮仓与城防巡检司的内鬼勾结。',
    '在醉仙楼二层雅间向老镖头打听寒山阁十年前灭门旧案，得知幸存遗孤曾携带一枚裂纹玉佩逃离。',
    '在城西荒废药圃掘出埋藏已久的油布包裹，内有军械调拨清单、私铸令牌与半张边关布防草图。',
    '在驿站马厩盘问连夜赶路的京城密使，确认朝廷钦差将于三日后微服抵达青石镇暗访走私案。',
    '在南山竹林古亭中与隐居药师会面，获知当年下毒所用寒霜草仅产自北漠雪岭深谷之中。',
    '在县衙典史房暗查十年卷宗底册，发现三份失火案验尸格目均被人刻意撕去签押页。',
    '在东河漕运码头夜探停泊货船，从舱底夹层搜出盖有州府私印的空白路引与成箱火药。',
    '在城北书院藏经楼翻阅地方志残卷，对照出寒山阁旧址地宫入口恰好位于枯井石碑之下。',
  ];
  for (let i = 0; i < count; i++) {
    const f = startFloor + i;
    applyObserverDelta(
      ledger,
      f,
      {
        peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
        observations: [
          {
            id: `obs_dec_${f}`,
            frame: 'present',
            category: 'event',
            visibility: 'spoken',
            knownBy: ['user', 'p_su'],
            fact: `第${f}层关键案情：苏清寒与主角${topics[i % topics.length]}双方逐条比对了现场物证编号#${f}、时间线与证人供词，确认此事与北境走私网络及旧案主谋存在直接因果牵连，决定继续深挖幕后黑手。`,
          },
        ],
      },
      { floorFingerprint: { len: 40, hash: `h_dec_${f}` } },
    );
  }
}

describe('Task 4: Decouple Optional Reflector from Independent Epoch Compaction & Peer Lifecycle', () => {
  it('1. applyPeerLifecycleTransitions promotes recurring/core peers and marks long-unseen peers dormant deterministically with 0 LLM calls', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_lifecycle', boundChatId: 'chat_lc' });

    // Seed transient peer ready to promote to recurring (interactionCount >= 2)
    ledger.peers.p_transient = {
      id: 'p_transient',
      name: '茶楼伙计',
      aliases: [],
      tier: 'transient',
      status: 'active',
      mergedInto: null,
      sourceFloor: 1,
      lastSeenFloor: 48,
      mentionCount: 2,
      interactionCount: 2,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };

    // Seed recurring peer with 2 open knots -> ready to promote to core (and must NOT go dormant due to open knots)
    ledger.peers.p_recurring_core = {
      id: 'p_recurring_core',
      name: '林无咎',
      aliases: [],
      tier: 'recurring',
      status: 'active',
      mergedInto: null,
      sourceFloor: 1,
      lastSeenFloor: 2,
      mentionCount: 5,
      interactionCount: 4,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };
    ledger.relations.push({
      id: 'rel_lin_user',
      fromId: 'p_recurring_core',
      toId: 'user',
      surfaceAttitude: '客气',
      innerAttitude: '试探',
      openKnots: [
        { id: 'k1', status: 'open', intensity: 'medium', topic: '账本缺页' },
        { id: 'k2', status: 'open', intensity: 'high', topic: '密函下落' },
      ],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    });

    // Seed long-unseen active recurring peer with no open knots -> should become dormant
    ledger.peers.p_old = {
      id: 'p_old',
      name: '老渡夫',
      aliases: [],
      tier: 'recurring',
      status: 'active',
      mergedInto: null,
      sourceFloor: 1,
      lastSeenFloor: 3,
      mentionCount: 3,
      interactionCount: 3,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };

    // Seed long-unseen peer whose status is locked -> must stay active
    ledger.peers.p_locked = {
      id: 'p_locked',
      name: '守塔长老',
      aliases: [],
      tier: 'core',
      status: 'active',
      mergedInto: null,
      sourceFloor: 1,
      lastSeenFloor: 2,
      mentionCount: 4,
      interactionCount: 4,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };
    setEntityFieldLock(ledger, 'peer', 'p_locked', 'status', 'active', { locked: true, floor: 2 });

    ledger.staticPrefixSnapshot = { text: 'cached', checkpointFloor: 40 };

    const res = applyPeerLifecycleTransitions(ledger, 50, 40);

    assert.ok(res.promotedPeers.includes('p_transient'));
    assert.equal(ledger.peers.p_transient.tier, 'recurring');

    assert.ok(res.promotedPeers.includes('p_recurring_core'));
    assert.equal(ledger.peers.p_recurring_core.tier, 'core');
    assert.equal(ledger.peers.p_recurring_core.status, 'active', 'peer with open knots must not go dormant');

    assert.ok(res.dormantPeers.includes('p_old'));
    assert.equal(ledger.peers.p_old.status, 'dormant');

    assert.equal(res.dormantPeers.includes('p_locked'), false);
    assert.equal(ledger.peers.p_locked.status, 'active', 'locked status must prevent dormancy');

    assert.equal(ledger.staticPrefixSnapshot, null, 'lifecycle transition should invalidate staticPrefixSnapshot');
  });

  it('2. applyEpochCompaction checks staleness, validates epoch, folds observations non-destructively, and preserves applyReflectorUpdate delegation', () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_ep_store', boundChatId: 'chat_ep_s' });
    seedLongObservations(ledger, 3, 1);
    ledger.staticPrefixSnapshot = { text: 'frozen', checkpointFloor: 3 };

    const staleRes = applyEpochCompaction(
      ledger,
      { title: 'Stale', foldedObservationIds: ['obs_dec_1'] },
      { currentFloor: 3, expectedSessionToken: 'sess_wrong' },
    );
    assert.deepEqual(staleRes, { applied: false, reason: 'stale_session_token' });
    assert.equal(ledger.epochs.length, 0);

    const invalidRes = applyEpochCompaction(ledger, null, { currentFloor: 3 });
    assert.deepEqual(invalidRes, { applied: false, reason: 'invalid_epoch' });

    const okRes = applyEpochCompaction(
      ledger,
      {
        title: '青石镇初探卷',
        startFloor: 1,
        endFloor: 2,
        summary: '完成商队失踪初步取证。',
        keyTurns: ['核验渡口账簿'],
        consequences: ['锁定影阁线索'],
        foldedObservationIds: ['obs_dec_1', 'obs_dec_2'],
      },
      { currentFloor: 3, expectedSessionToken: ledger.sessionToken },
    );

    assert.equal(okRes.applied, true);
    assert.ok(typeof okRes.createdEpochId === 'string' && okRes.createdEpochId.length > 0);
    assert.equal(ledger.epochs.length, 1);
    assert.equal(ledger.observations.length, 3, 'folded observations must never be deleted');
    assert.equal(ledger.observations.find(o => o.id === 'obs_dec_1').archived, true);
    assert.equal(ledger.observations.find(o => o.id === 'obs_dec_1').epochId, okRes.createdEpochId);
    assert.equal(ledger.observations.find(o => o.id === 'obs_dec_2').archived, true);
    assert.equal(ledger.observations.find(o => o.id === 'obs_dec_3').archived, false);
    assert.equal(ledger.staticPrefixSnapshot, null);

    // applyReflectorUpdate still delegates epoch compaction and peer lifecycle identically
    const refRes = applyReflectorUpdate(
      ledger,
      {
        epoch: {
          title: '第二卷',
          startFloor: 3,
          endFloor: 3,
          summary: '补充卷',
          foldedObservationIds: ['obs_dec_3'],
        },
      },
      { currentFloor: 60, dormancyThreshold: 40, expectedSessionToken: ledger.sessionToken },
    );
    assert.equal(refRes.applied, true);
    assert.ok(refRes.createdEpochId);
    assert.equal(ledger.epochs.length, 2);
    assert.ok(refRes.dormantPeers.includes('p_su'));
    assert.equal(ledger.peers.p_su.status, 'dormant');
  });

  it('3. runStandaloneEpochCompaction folds early active observations into an Epoch (archived: true, non-destructive) with 0 Reflector calls and runs lifecycle transitions', async () => {
    const ledger = createEmptyLedger({ ledgerId: 'lg_standalone_ep', boundChatId: 'chat_sep' });
    seedLongObservations(ledger, 6, 1);

    // Add a long-unseen peer to verify peer lifecycle runs in standalone compaction too
    ledger.peers.p_far = {
      id: 'p_far',
      name: '驿站驿卒',
      aliases: [],
      tier: 'recurring',
      status: 'active',
      mergedInto: null,
      sourceFloor: 1,
      lastSeenFloor: 1,
      mentionCount: 2,
      interactionCount: 2,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };

    const calledRoles = [];
    const apiConfig = {
      maxRetries: 0,
      customTransport: async (req) => {
        calledRoles.push(req.role);
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: '青石镇追查卷',
                  summary: '苏清寒与主角在青石镇查清失踪商队与影阁暗桩的初步线索。',
                  keyTurns: ['核验渡口账簿'],
                  consequences: ['锁定北境走私网络'],
                  representativeQuoteIds: [],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        };
      },
    };

    const res = await runStandaloneEpochCompaction({
      ledger,
      currentFloor: 50,
      apiConfig,
      staticBudgetTokens: 200, // triggerTokens = floor(200 * 0.55) = 110
      expectedSessionToken: ledger.sessionToken,
      dormancyThreshold: 40,
    });

    assert.equal(res.ran, true);
    assert.ok(typeof res.createdEpochId === 'string' && res.createdEpochId.length > 0);
    assert.deepEqual(calledRoles, ['epoch_compactor'], 'must ONLY call epoch_compactor and make 0 reflector calls');
    assert.ok(res.dormantPeers.includes('p_far'), 'peer lifecycle dormancy must run during standalone compaction');
    assert.equal(ledger.peers.p_far.status, 'dormant');

    assert.equal(ledger.epochs.length, 1);
    assert.equal(ledger.observations.length, 6, 'observations must never be deleted');
    const archivedObs = ledger.observations.filter(o => o.archived === true);
    const activeObs = ledger.observations.filter(o => o.archived !== true);
    assert.ok(archivedObs.length >= 2, 'early observations must be marked archived: true');
    assert.ok(activeObs.length >= 1, 'newest observation must remain active');

    // Safety refusal returns { ran: false, skippedBySafety: true, promotedPeers, dormantPeers }
    const safetyLedger = createEmptyLedger({ ledgerId: 'lg_sep_safe', boundChatId: 'chat_sep_safe' });
    seedLongObservations(safetyLedger, 6, 1);
    const safetyRes = await runStandaloneEpochCompaction({
      ledger: safetyLedger,
      currentFloor: 6,
      staticBudgetTokens: 200,
      expectedSessionToken: safetyLedger.sessionToken,
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => ({
          choices: [{ message: { content: 'I cannot assist with this request.' }, finish_reason: 'content_filter' }],
        }),
      },
    });
    assert.equal(safetyRes.ran, false);
    assert.equal(safetyRes.skippedBySafety, true);
    assert.equal(safetyLedger.epochs.length, 0);

    // Stale token returns { ran: false, stale: true, ... } without calling LLM
    let staleCalls = 0;
    const staleRes = await runStandaloneEpochCompaction({
      ledger: safetyLedger,
      currentFloor: 6,
      staticBudgetTokens: 200,
      expectedSessionToken: 'sess_stale_token',
      apiConfig: {
        maxRetries: 0,
        customTransport: async () => {
          staleCalls++;
          return { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] };
        },
      },
    });
    assert.equal(staleCalls, 0);
    assert.equal(staleRes.ran, false);
    assert.equal(staleRes.stale, true);
  });

  it('4. Controller with reflectorEnabled:false falls back Epoch API to Observer (write) -> Read, blocks manual Reflector cleanly, and still triggers independent Epoch compaction during background archive & backfill', async () => {
    const storage = createInMemoryStorage();
    const chat = Array.from({ length: 47 }, (_, idx) => ({
      name: idx % 2 === 0 ? 'User' : '苏清寒',
      is_user: idx % 2 === 0,
      mes: `第${idx}楼对话：我们在渡口查验影阁留下的密函与玄冰玉佩残片。`,
    }));
    const ctx = createMockContext(chat);

    const requestLog = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      const sysPrompt = body.messages?.[0]?.content || '';
      const isReflector = sysPrompt.includes('克制型辩证反思器') || sysPrompt.includes('no_new_anomaly');
      const isEpoch = sysPrompt.includes('宏观篇章压缩器') || sysPrompt.includes('Epoch Compactor');
      requestLog.push({ url, model: body.model, isReflector, isEpoch });

      if (isReflector) {
        throw new Error('Reflector MUST NOT be called when reflectorEnabled is false!');
      }

      if (isEpoch) {
        const payload = {
          choices: [{
            message: {
              content: '<foxfolio_json>' + JSON.stringify({
                title: '独立压缩青石镇卷',
                summary: '在未启用周期反思的情况下独立完成的早期观察宏观压缩。',
                keyTurns: ['渡口查获密函'],
                consequences: ['进入下一篇章'],
                representativeQuoteIds: [],
              }) + '</foxfolio_json>',
            },
            finish_reason: 'stop',
          }],
        };
        return {
          ok: true,
          status: 200,
          json: async () => payload,
          text: async () => JSON.stringify(payload),
        };
      }

      // Observer response
      const obsPayload = {
        choices: [{
          message: {
            content: '<foxfolio_json>' + JSON.stringify({
              frame: 'present',
              peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
              observations: [
                {
                  id: 'obs_new_floor',
                  frame: 'present',
                  category: 'event',
                  visibility: 'spoken',
                  knownBy: ['user', 'p_su'],
                  fact: '主角与苏清寒在渡口查获影阁密函并核对了玄冰玉佩残片的霜纹印记，确认与北境旧案直接关联。',
                },
              ],
            }) + '</foxfolio_json>',
          },
          finish_reason: 'stop',
        }],
      };
      return {
        ok: true,
        status: 200,
        json: async () => obsPayload,
        text: async () => JSON.stringify(obsPayload),
      };
    };

    const controller = createArcLedgerController({
      getContext: () => ctx,
      storageAdapter: storage,
      fetchImpl,
    });

    // Verify default settings include both new toggles defaulted to true
    const defaults = controller.getSettings();
    assert.equal(defaults.reflectorEnabled, true);
    assert.equal(defaults.epochCompactionEnabled, true);

    await controller.onChatChanged();

    // Configure distinct Main (read), Observer (write), and Reflector APIs,
    // with Epoch keeping useSameAsReflector: true and Reflector DISABLED!
    controller.updateSettings({
      reflectorEnabled: false,
      reflectorInterval: 1, // Even with interval=1, reflectorEnabled:false MUST completely block Reflector
      epochCompactionEnabled: true,
      budgetPreset: 'custom',
      customBudgetTokens: 1000, // triggerTokens = floor(1000 * 0.55) = 550
      apiConfig: {
        channel: 'direct',
        baseUrl: 'https://read-api.local/v1',
        apiKey: 'sk-read',
        model: 'read-model',
      },
      observerApiConfig: {
        useSameAsMain: false,
        channel: 'direct',
        baseUrl: 'https://observer-api.local/v1',
        apiKey: 'sk-obs',
        model: 'observer-model',
      },
      reflectorApiConfig: {
        useSameAsObserver: false,
        channel: 'direct',
        baseUrl: 'https://broken-reflector.local/v1',
        apiKey: 'sk-bad-refl',
        model: 'reflector-only-model',
      },
      epochApiConfig: {
        useSameAsReflector: true,
      },
    });

    // Ruling #2: getEffectiveApiConfig('epoch') must fall back to Observer (write) instead of disabled Reflector
    const effEpochCfg = controller.getEffectiveApiConfig('epoch');
    assert.equal(effEpochCfg.baseUrl, 'https://observer-api.local/v1');
    assert.equal(effEpochCfg.model, 'observer-model');

    // Also verify fallback all the way to Read when Observer usesSameAsMain: true
    controller.updateSettings({ observerApiConfig: { useSameAsMain: true } });
    const effEpochFallbackRead = controller.getEffectiveApiConfig('epoch');
    assert.equal(effEpochFallbackRead.baseUrl, 'https://read-api.local/v1');
    assert.equal(effEpochFallbackRead.model, 'read-model');

    // Restore distinct Observer so we can prove Epoch calls hit observer-api.local
    controller.updateSettings({ observerApiConfig: { useSameAsMain: false } });

    // runManualReflector() must return { ran: false, disabled: true, error: ... } with 0 LLM calls and no error dialog/visibleError
    const manualReflRes = await controller.runManualReflector();
    assert.equal(manualReflRes.ran, false);
    assert.equal(manualReflRes.disabled, true);
    assert.ok(manualReflRes.error.includes('周期反思已关闭'));
    assert.equal(requestLog.length, 0);
    assert.equal(controller.getVisibleErrors().length, 0);

    // Seed active observations > 550 tokens into active ledger and test runManualEpochCompaction()
    const ledger = controller.getActiveLedger();
    seedLongObservations(ledger, 10, 10); // ~1000+ tokens
    ledger.lastArchivedFloor = 19;

    const manualEpRes = await controller.runManualEpochCompaction();
    assert.equal(manualEpRes.ran, true);
    assert.ok(manualEpRes.createdEpochId);
    assert.equal(requestLog.filter(r => r.isReflector).length, 0);
    assert.equal(requestLog.filter(r => r.isEpoch).length, 1);
    assert.equal(requestLog[0].model, 'observer-model', 'manual Epoch compaction must use Observer fallback API');
    assert.equal(ledger.epochs.length, 1);

    // Now test background archiving (onMessageReceived -> scheduleAsyncObserver) with reflectorEnabled:false
    requestLog.length = 0;
    // Mark floors 0..44 archived so floor 45 is the pending eligible floor (chat length = 47, skipLatestFloor = true -> eligible = 45)
    for (let f = 0; f <= 44; f++) {
      if (!ledger.floorIndex[f]) {
        ledger.floorIndex[f] = { floor: f, fingerprint: null, swipeId: 0, status: 'archived', updatedAt: Date.now() };
      }
    }
    // Add another batch of active observations > 550 tokens so post-observer compaction triggers
    seedLongObservations(ledger, 10, 30);
    ledger.lastArchivedFloor = 44;

    // Also seed a long-unseen peer to verify lifecycle transition runs during background archive
    ledger.peers.p_bg_old = {
      id: 'p_bg_old',
      name: '古镇茶客',
      aliases: [],
      tier: 'recurring',
      status: 'active',
      mergedInto: null,
      sourceFloor: 0,
      lastSeenFloor: 0,
      mentionCount: 2,
      interactionCount: 2,
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };

    await controller.onMessageReceived();
    await new Promise(r => setTimeout(r, 80));

    assert.equal(requestLog.filter(r => r.isReflector).length, 0, 'background archive must make 0 Reflector calls when reflectorEnabled:false');
    assert.ok(requestLog.some(r => r.isEpoch), 'background archive must independently trigger Epoch compaction');
    assert.equal(
      requestLog.find(r => r.isEpoch).model,
      'observer-model',
      'background Epoch compaction must use Observer fallback API',
    );
    assert.equal(ledger.epochs.length, 2, 'second Epoch must be appended');
    assert.equal(ledger.peers.p_bg_old.status, 'dormant', 'peer lifecycle dormancy must run during background archive even with Reflector disabled');

    // Also verify runBackfill with reflectorEnabled:false makes 0 Reflector calls and independently triggers Epoch compaction
    requestLog.length = 0;
    seedLongObservations(ledger, 10, 20);
    controller.updateSettings({ skipLatestFloor: false });
    await controller.runBackfill({ batchSize: 5 });

    assert.equal(requestLog.filter(r => r.isReflector).length, 0, 'runBackfill must make 0 Reflector calls when reflectorEnabled:false');
    assert.ok(requestLog.some(r => r.isEpoch), 'runBackfill must independently trigger Epoch compaction');
    assert.equal(ledger.epochs.length, 3, 'third Epoch must be appended during backfill');
  });

  it('5. Tab 1 UI and orb quick-menu include independent Reflector & Epoch controls', () => {
    const uiDir = path.join(repoRoot, 'src', 'ui');
    const uiSrc = [
      fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8'),
      ...fs.readdirSync(uiDir).filter(f => f.endsWith('.js')).map(f => fs.readFileSync(path.join(uiDir, f), 'utf8')),
    ].join('\n');
    assert.ok(uiSrc.includes('arc-reflector-enabled'), 'Hub must include #arc-reflector-enabled switch');
    assert.ok(uiSrc.includes('arc-epoch-enabled'), 'Hub must include #arc-epoch-enabled switch');
    assert.ok(uiSrc.includes('arc-manual-epoch-compact'), 'Maintenance modal must include #arc-manual-epoch-compact button');
    assert.ok(uiSrc.includes('周期反思 (Reflector)'));
    assert.ok(uiSrc.includes('宏观篇章压缩 (Epoch)'));
    assert.ok(uiSrc.includes('📦 手动压缩篇章'));
    assert.ok(uiSrc.includes('arc-qm-epoch-compact'), 'Orb quick-menu must include #arc-qm-epoch-compact button');
  });
});
