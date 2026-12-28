/**
 * ArcLedger v2 SillyTavern Native Third-Party Extension Entry
 *
 * Pure Vanilla ES Module (zero build step, zero npm dependencies).
 * Direct drop-in to SillyTavern `scripts/extensions/third-party/st-arc-ledger/`.
 * All browser DOM code is guarded so `createArcLedgerController` imports cleanly in Node.js tests.
 */

import { cleanChatRange, cleanFloorText, loadNativeRegexEngine, stripLeakedMarkupTags, collectSafeHostStripScripts } from './src/regex-cleaner.js';
import { createDiagnosticLogger } from './src/diag-logger.js';
import { lintGeneratedReply } from './src/consistency-linter.js';
import { scanMarkupBlocks, classifyScannedBlocks, mergeBlockRules, maskInnerOnlyBlocksInChatCopy } from './src/block-classifier.js';
import { computeLedgerContextPlan } from './src/context-plan.js';
import { buildRelationGraphView } from './src/relation-graph.js';
import { createStorageAdapter } from './src/storage-adapter.js';
import {
  createEmptyLedger,
  getEligibleArchiveFloor,
  syncWaterlineWithChat,
  truncateFromFloor,
  restoreLastDeleteUndo,
  setEntityFieldLock,
  mergePeerAliases,
  upsertCustomTableSchema,
  deleteCustomTableSchema,
  upsertCustomTableRow,
  applyPeerLifecycleTransitions,
  deleteObservationQuote,
  diagnoseAndRepairLedger,
} from './src/ledger-store.js';
import { detectMVUEnvironment, computeMvuDeltas } from './src/mvu-bridge.js';
import { callSecondaryLLM, fetchAvailableModels, setLlmDebugHook } from './src/llm-agents.js';
import {
  proposeCardSchemas,
  applySchemaProposal,
  exportTableTemplates,
  importTableTemplates,
  inferPeerRelations,
  syncWorldbookAliasesToPeers,
  seedCustomTableRows,
  DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
  DEFAULT_RELATION_INFER_PROMPT,
  DEFAULT_TABLE_SEED_PROMPT,
} from './src/schema-bootstrap.js';
import {
  runObserverBatch,
  runDialecticReflector,
  runStandaloneEpochCompaction,
  runKnotCleanupBatch,
  buildObserverSystemPrompt,
  buildReflectorSystemPrompt,
  buildEpochCompactorSystemPrompt,
} from './src/write-agents.js';
import {
  BUDGET_PRESETS,
  getOrRefreshStaticPrefix,
  compileDynamicInjection,
  listPeerVoiceCorpus,
} from './src/compiler.js';
import { createReadTools } from './src/read-tools.js';
import { shouldRunSubagent, runMemorySubagent, buildSubagentSystemPrompt } from './src/subagent-runner.js';
import { syncNativeMainTools, unregisterAllNativeTools } from './src/native-tools-bridge.js';
import {
  isManagedDynamicWorldbook,
  syncDynamicWorldbookToHost,
} from './src/worldbook-sync.js';
import {
  DEFAULT_DECISION_ROUTER_CONFIG,
  DEFAULT_DECISION_ROUTING_PROMPT,
  DEFAULT_DECISION_AUDIT_PROMPT,
  DEFAULT_DECISION_RERANK_PROMPT,
  createDecisionRouter,
} from './src/decision-router.js';
import {
  DEFAULT_EMBEDDING_RECALL_CONFIG,
  createEmbeddingRecall,
} from './src/embedding-recall.js';
import {
  DEFAULT_RERANKER_CONFIG,
  createReranker,
} from './src/reranker.js';
import { generateShortUid, fnv1aHash } from './src/message-key.js';
import { openWorkbenchModal } from './src/ui/workbench.js';
import { mountHostUiEntries } from './src/ui/floating-orb.js';
import { applyUiTheme, getCurrentUiThemeId, escapeHtml } from './src/ui/themes.js';

export const SETTINGS_KEY_V2 = 'arcLedgerV2';
export const LEGACY_SETTINGS_KEY = 'arcLedger';
export const STATIC_PROMPT_KEY = 'arc_ledger_static';
export const DYNAMIC_PROMPT_KEY = 'arc_ledger_dynamic';
export const SLEEP_REASON_GROUP_CHAT = 'group_chat_unsupported_v2';

const MAX_TRACE_ENTRIES = 60;
const MAX_VISIBLE_ERRORS = 40;

function cloneObj(val) {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(val);
  }
  return JSON.parse(JSON.stringify(val));
}

function createDefaultSettingsV2() {
  return {
    schemaVersion: 2,
    enabled: true,
    readMode: 'hybrid_subagent', // 'pure_wide_prefix' | 'hybrid_subagent' | 'native_main_tools'
    nativeFallbackMode: 'hybrid_subagent', // 'hybrid_subagent' | 'pure_wide_prefix'
    subagentGateMode: 'auto', // 'auto' | 'always' | 'manual'
    subagentMaxTurns: 2, // 1 | 2 | 3
    subagentUnarchivedMaxChars: 60000,
    subagentMvuGate: true,
    haltOnSubagentError: true,
    autoHideArchivedFloors: false,
    keepRecentVisibleFloors: 16,
    budgetPreset: 'standard', // 'light' | 'standard' | 'deep_sandbox' | 'custom'
    customBudgetTokens: 18000,
    injectionDepth: 1,
    dynamicInjectionRole: 'user', // 'user' (1, cache-first plugin safe) | 'system' (0)
    reflectorEnabled: true,
    reflectorBillingMode: 'token', // 'token' (按量 · Token优先) | 'request' (按次 · 次数优先)
    reflectorTriggerMode: 'interval', // 'interval' | 'salience'
    epochCompactionEnabled: true,
    reflectorInterval: 0,
    recentWindow: 12,
    autoArchiveEnabled: true,
    archiveEveryNFloors: 1,
    skipLatestFloor: true,
    autoRefreshStaticPrefix: true,
    observerWorldbookInit: false,
    progressClocksEnabled: false,
    progressClocksRevealActive: false,
    autoSyncDynamicWorldbook: false,
    showFloatingOrb: true,
    showWandMenuEntry: true,
    autoCheckUpdate: true,
    autoInstallUpdate: false,
    debugLlmCapture: false,
    uiTheme: 'ivory_jade',
    requestTimeoutSec: 600,
    useNativeRegex: true,
    autoBorrowHostStripRegex: true,
    enableFallbackStrip: true,
    customRegexPatterns: [],
    apiPresets: [],
    mvuDedup: true,
    rawFloorRecallEnabled: true,
    rawFloorRecallMaxFloors: 2,
    rawFloorRecallMaxChars: 18000,
    consistencyLinterEnabled: true,
    antiSlopEnabled: true,
    voiceAnchorsEnabled: true,
    maskRecentInnerBlocks: false,
    apiConfig: {
      channel: 'direct', // 'direct' | 'profile'
      baseUrl: '',
      apiKey: '',
      model: 'gpt-4o-mini',
      profileId: '',
      timeoutMs: 600000,
    },
    observerApiConfig: {
      useSameAsMain: true,
      channel: 'direct',
      baseUrl: '',
      apiKey: '',
      model: 'gpt-4o-mini',
      profileId: '',
      timeoutMs: 600000,
    },
    reflectorApiConfig: {
      useSameAsObserver: true,
      channel: 'direct',
      baseUrl: '',
      apiKey: '',
      model: 'gpt-4o-mini',
      profileId: '',
      timeoutMs: 600000,
    },
    epochApiConfig: {
      useSameAsReflector: true,
      channel: 'direct',
      baseUrl: '',
      apiKey: '',
      model: 'gpt-4o-mini',
      profileId: '',
      timeoutMs: 600000,
    },
    decisionRouterConfig: {
      ...DEFAULT_DECISION_ROUTER_CONFIG,
    },
    embeddingRecallConfig: {
      ...DEFAULT_EMBEDDING_RECALL_CONFIG,
    },
    rerankerConfig: {
      ...DEFAULT_RERANKER_CONFIG,
    },
    customPrompts: {
      observer: '',
      reflector: '',
      epochCompactor: '',
      subagent: '',
      schemaBootstrap: '',
      tableSeed: '',
      relationInfer: '',
      decisionRouting: '',
      decisionAudit: '',
      decisionRerank: '',
    },
  };
}

function migrateLegacySettingsInto(target, legacy) {
  if (!legacy || typeof legacy !== 'object') return target;
  if (typeof legacy.enabled === 'boolean') target.enabled = legacy.enabled;
  if (typeof legacy.injectionDepth === 'number') target.injectionDepth = legacy.injectionDepth;
  if (typeof legacy.mvuDedup === 'boolean') target.mvuDedup = legacy.mvuDedup;

  const srcApi =
    (legacy.retrieverApi && typeof legacy.retrieverApi === 'object' ? legacy.retrieverApi : null) ||
    (legacy.apiConfig && typeof legacy.apiConfig === 'object' ? legacy.apiConfig : null) ||
    legacy;

  if (typeof srcApi.baseUrl === 'string') target.apiConfig.baseUrl = srcApi.baseUrl;
  if (typeof srcApi.apiKey === 'string') target.apiConfig.apiKey = srcApi.apiKey;
  if (typeof srcApi.model === 'string' && srcApi.model) target.apiConfig.model = srcApi.model;
  if (typeof srcApi.profileId === 'string') target.apiConfig.profileId = srcApi.profileId;
  const legacyMode = srcApi.channel || srcApi.mode;
  if (legacyMode === 'direct' || legacyMode === 'profile') {
    target.apiConfig.channel = legacyMode;
  }

  if (legacy.archivistApi && typeof legacy.archivistApi === 'object') {
    const arch = legacy.archivistApi;
    target.observerApiConfig.useSameAsMain = arch.useSameAsRetriever !== false;
    if (typeof arch.baseUrl === 'string') target.observerApiConfig.baseUrl = arch.baseUrl;
    if (typeof arch.apiKey === 'string') target.observerApiConfig.apiKey = arch.apiKey;
    if (typeof arch.model === 'string' && arch.model) target.observerApiConfig.model = arch.model;
    if (typeof arch.profileId === 'string') target.observerApiConfig.profileId = arch.profileId;
    if (arch.channel === 'direct' || arch.channel === 'profile') {
      target.observerApiConfig.channel = arch.channel;
    }
  }
  return target;
}

function isApiConfigured(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (typeof cfg.customTransport === 'function') return true;
  if (cfg.channel === 'profile') return Boolean(cfg.profileId);
  return Boolean(cfg.baseUrl);
}

const UNSAFE_SETTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMergeSettings(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const nestedKeys = [
    'apiConfig',
    'observerApiConfig',
    'reflectorApiConfig',
    'epochApiConfig',
    'decisionRouterConfig',
    'embeddingRecallConfig',
    'rerankerConfig',
    'customPrompts',
  ];
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_SETTING_KEYS.has(k) || v === undefined) continue;
    if (nestedKeys.includes(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      const mergedNested = { ...(base[k] || {}) };
      for (const [nk, nv] of Object.entries(v)) {
        if (UNSAFE_SETTING_KEYS.has(nk) || nv === undefined) continue;
        mergedNested[nk] = nv;
      }
      base[k] = mergedNested;
    } else {
      base[k] = v;
    }
  }
  return base;
}

/**
 * Creates the headless + browser-capable ArcLedger v2 controller.
 */
export function createArcLedgerController({
  getContext = () => globalThis?.SillyTavern?.getContext?.() || null,
  storageAdapter: injectedStorageAdapter = null,
  nativeRegex: injectedNativeRegex = null,
  fetchImpl = undefined,
} = {}) {
  const storage =
    injectedStorageAdapter ||
    createStorageAdapter({
      fetchImpl,
      getRequestHeaders: () => {
        const ctx = getContext();
        return typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
      },
    });

  let fallbackSettings = createDefaultSettingsV2();
  let activeLedger = null;
  let activeChatId = null;
  let chatChangeSeq = 0;
  let nativeRegexEngine = injectedNativeRegex || null;
  let nativeRegexLoaded = Boolean(injectedNativeRegex);
  let lastMvuStatData = null;

  let currentRecallController = null;
  let lastRecallCache = null; // { key, briefing, cachedAt }
  const RECALL_CACHE_STORAGE_KEY = 'arc_ledger_v2_recall_cache';
  const RECALL_CACHE_TTL_MS = 30 * 60 * 1000;
  const inFlightWriteControllers = new Set();
  let autoRefreshTimer = null;
  let backfillPaused = false;
  let backfillRunning = false;
  let backfillProgress = { processed: 0, total: 0 };

  const traceLog = [];
  const visibleErrors = [];
  const statusListeners = new Set();

  const runtimeStatus = {
    state: 'idle', // 'idle' | 'busy' | 'sleeping' | 'error'
    label: '就绪',
    sleeping: false,
    sleepingReason: null,
    effectiveReadMode: 'hybrid_subagent',
    nativeToolsActive: false,
    nativeToolsFallbackReason: null,
    dirtyFloors: [],
    dirtyBannerIgnored: false,
    pendingFloors: [],
    hasDeleteUndo: false,
    conflictState: null, // { localLedger, remoteLedger, ref }
    backfillPaused: false,
    backfillRunning: false,
    backfillProgress: { processed: 0, total: 0 },
    oneClickRunning: false,
    oneClickStep: '',
    oneClickProgress: { current: 0, total: 0 },
    updateChecking: false,
    updateInstalling: false,
    updateInfo: null, // { checkedAt, isUpToDate, hasUpdate, justUpdated, currentCommitHash, currentBranchName, remoteUrl, extensionName, error }
    recallInFlight: false,
    lastErrorSummary: null,
    postDriftAlerts: [],
  };

  let lastCompiledSnapshot = {
    staticText: '',
    dynamicText: '',
    staticTokens: 0,
    dynamicTokens: 0,
    budgetTokens: BUDGET_PRESETS.standard,
    frozenAtFloor: -1,
    reusedTurns: 0,
    effectiveReadMode: 'hybrid_subagent',
    compiledAt: 0,
  };

  function emitStatusChange() {
    for (const fn of statusListeners) {
      try {
        fn(getRuntimeStatus());
      } catch {
        // ignore UI listener errors
      }
    }
  }

  const diagLogger = createDiagnosticLogger();
  setLlmDebugHook(payload => {
    if (getSettings().debugLlmCapture === true) {
      diagLogger.recordLlmExchange(payload);
    }
  });

  function recordTrace(entry) {
    traceLog.unshift({
      id: generateShortUid('tr'),
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (traceLog.length > MAX_TRACE_ENTRIES) {
      traceLog.length = MAX_TRACE_ENTRIES;
    }
    diagLogger.log('trace', entry?.kind || 'trace', entry);
  }

  const SLOT_LABEL_ZH = {
    observer: '写档观察员 (Observer)',
    reflector: '周期反思 (Reflector)',
    epoch_compactor: '宏观压缩 (Epoch Compactor)',
    subagent: '查档子代理 (Subagent)',
    schema_bootstrap: 'AI 读卡建表向导',
    table_seed: '自定义表初始行补齐',
    relation_infer: '人物关系连线推演',
    decision_router: '快速决策路由槽',
    embedding_recall: '向量语义召回槽',
  };

  function classifyModelError(message, httpStatus) {
    const msg = String(message || '');
    const code = Number(httpStatus) || Number(msg.match(/\bHTTP\s+(\d{3})\b/i)?.[1]) || null;
    if (code === 429 || /quota|rate.?limit|insufficient|balance|exhausted|exceeded|too many requests|额度|余额|限流|次数用尽/i.test(msg)) {
      return { code: code || 429, label: '额度用尽 / 触发限流' };
    }
    if (code === 401 || code === 403 || /unauthorized|invalid.?api.?key|forbidden|authentication|密钥无效/i.test(msg)) {
      return { code: code || 401, label: 'API 密钥无效或无权限' };
    }
    if (/LLM_OUTPUT_TRUNCATED|stream_interrupted|max_tokens|截断|未闭合/i.test(msg)) {
      return { code, label: '回复被截断（已拒绝写入以防数据损坏）' };
    }
    if (/LLM_FORMAT_INVALID|LLM_SCHEMA_INVALID|foxfolio_json|json|parse|unexpected token|syntaxerror|格式|unterminated/i.test(msg)) {
      return { code, label: '回复格式不符合规范（已拒绝写入）' };
    }
    if (code === 504 || code === 524 || /timeout|timed.?out|LLM_TIMEOUT/i.test(msg)) {
      return { code: code || 504, label: '请求超时 / 网关断开' };
    }
    if (/safety|refusal|content_filter|empty_output|安全拦截/i.test(msg)) {
      return { code, label: '触发模型安全拦截或空回复' };
    }
    return { code, label: '模型调用异常' };
  }

  let lastPopupErrorSig = '';
  let lastPopupErrorAt = 0;

  function showNativeErrorPopup(entry) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (/ABORTED_BY_USER|RACE_GUARD_ABORTED|AbortError/i.test(entry.message)) return;

    const sig = `${entry.slot}::${entry.message.slice(0, 120)}`;
    const now = Date.now();
    if (sig === lastPopupErrorSig && now - lastPopupErrorAt < 4000) return;
    lastPopupErrorSig = sig;
    lastPopupErrorAt = now;

    const slotName = SLOT_LABEL_ZH[entry.slot] || entry.slot;
    const classified = classifyModelError(entry.message, entry.httpStatus);
    const httpBadge = classified.code ? ` (HTTP ${classified.code})` : '';
    const titleLine = `🦊 狐影笺 · ${slotName} — ${classified.label}${httpBadge}`;

    try {
      if (globalThis.toastr && typeof globalThis.toastr.error === 'function') {
        globalThis.toastr.error(entry.message.slice(0, 220), titleLine, { timeOut: 8000 });
      }
    } catch {
      // non-fatal
    }

    try {
      const ctx = getContext();
      const popupHtml = `
        <div style="text-align:left;line-height:1.6;">
          <h3 style="margin:0 0 8px 0;">${escapeHtml(titleLine)}</h3>
          <div style="margin-bottom:8px;padding:8px 10px;border-radius:6px;background:rgba(185,28,28,0.12);border:1px solid rgba(239,68,68,0.35);word-break:break-word;font-family:monospace;font-size:12.5px;">
            ${escapeHtml(entry.message)}
          </div>
          ${entry.rawSnippet ? `<div style="font-size:12px;opacity:0.8;word-break:break-word;">响应片段：${escapeHtml(entry.rawSnippet.slice(0, 200))}</div>` : ''}
          <div style="font-size:12px;opacity:0.75;margin-top:6px;">可在狐影笺工作台「1. 控制台与配置」检查模型槽配置，或在「6. 轨迹与注入预览」复制完整错误日志。</div>
        </div>
      `;
      if (typeof ctx?.callGenericPopup === 'function') {
        void ctx.callGenericPopup(popupHtml, ctx.POPUP_TYPE?.TEXT ?? 1, '', { okButton: '知道了' });
      } else if (typeof ctx?.Popup?.show?.text === 'function') {
        void ctx.Popup.show.text(titleLine, entry.message);
      }
    } catch {
      // non-fatal
    }
  }

  function recordVisibleError(diag) {
    if (!diag || typeof diag !== 'object') return;
    const rawMsg = String(diag.message || 'Unknown slot error');
    const classified = classifyModelError(rawMsg, diag.httpStatus ?? diag.status ?? null);
    const entry = {
      id: generateShortUid('err'),
      timestamp: diag.timestamp || new Date().toISOString(),
      slot: diag.slot || 'unknown',
      httpStatus: classified.code,
      category: diag.category || classified.label,
      message: rawMsg,
      rawSnippet: diag.rawSnippet || '',
    };
    visibleErrors.push(entry);
    if (visibleErrors.length > MAX_VISIBLE_ERRORS) {
      visibleErrors.splice(0, visibleErrors.length - MAX_VISIBLE_ERRORS);
    }
    runtimeStatus.lastErrorSummary = `[${entry.slot}] ${entry.httpStatus ? `HTTP ${entry.httpStatus} ` : ''}${entry.message}`;
    diagLogger.log('error', entry.slot || 'slot', entry, { level: 'error' });
    emitStatusChange();
    showNativeErrorPopup(entry);
  }

  function getSettings() {
    const ctx = getContext();
    if (!ctx?.extensionSettings) {
      return fallbackSettings;
    }
    if (!ctx.extensionSettings[SETTINGS_KEY_V2]) {
      const defaults = createDefaultSettingsV2();
      if (ctx.extensionSettings[LEGACY_SETTINGS_KEY]) {
        migrateLegacySettingsInto(defaults, ctx.extensionSettings[LEGACY_SETTINGS_KEY]);
      }
      ctx.extensionSettings[SETTINGS_KEY_V2] = defaults;
      ctx.saveSettingsDebounced?.();
    }
    return ctx.extensionSettings[SETTINGS_KEY_V2];
  }

  function updateSettings(patch) {
    const settings = getSettings();
    deepMergeSettings(settings, patch);
    if (
      activeLedger &&
      patch &&
      typeof patch === 'object' &&
      ('budgetPreset' in patch || 'customBudgetTokens' in patch || 'mvuDedup' in patch || 'recentWindow' in patch)
    ) {
      activeLedger.staticPrefixSnapshot = null;
    }
    const ctx = getContext();
    if (patch && typeof patch === 'object' && ('readMode' in patch || 'enabled' in patch)) {
      syncMode3Tools(ctx, activeLedger);
    }
    if (patch && typeof patch === 'object' && 'enabled' in patch) {
      if (settings.enabled === false) {
        abortCurrentRecall();
        if (ctx && !ctx.groupId) {
          injectPrompts(ctx, '', '', settings.injectionDepth ?? 1);
        }
        if (!runtimeStatus.sleeping) {
          runtimeStatus.state = 'idle';
          runtimeStatus.label = '未接管（已暂停）';
        }
      } else {
        if (!runtimeStatus.sleeping) {
          runtimeStatus.label = '就绪';
          if (activeLedger && ctx && !ctx.groupId) {
            runAutoStaticRefresh({ force: activeLedger.staticPrefixSnapshot === null });
          }
        }
      }
    }
    if (patch && typeof patch === 'object' && 'autoHideArchivedFloors' in patch) {
      if (settings.autoHideArchivedFloors === false) {
        unhideAllAutoHiddenFloors();
      } else if (activeLedger && ctx && !ctx.groupId) {
        syncAutoHiddenFloors(ctx, activeLedger);
      }
    }
    ctx?.saveSettingsDebounced?.();
    emitStatusChange();
    return settings;
  }

  function getEffectiveApiConfig(kind = 'read') {
    const settings = getSettings();
    let base = settings.apiConfig;
    if (kind === 'write' && settings.observerApiConfig && !settings.observerApiConfig.useSameAsMain) {
      base = settings.observerApiConfig;
    } else if (kind === 'reflect') {
      if (settings.reflectorApiConfig && settings.reflectorApiConfig.useSameAsObserver === false) {
        base = settings.reflectorApiConfig;
      } else if (settings.observerApiConfig && !settings.observerApiConfig.useSameAsMain) {
        base = settings.observerApiConfig;
      }
    } else if (kind === 'epoch') {
      if (settings.epochApiConfig && settings.epochApiConfig.useSameAsReflector === false) {
        base = settings.epochApiConfig;
      } else if (settings.reflectorEnabled !== false) {
        return getEffectiveApiConfig('reflect');
      } else {
        return getEffectiveApiConfig('write');
      }
    }
    return {
      ...base,
      maxRetries: base?.maxRetries ?? 0,
      ...(fetchImpl ? { fetchImpl } : {}),
    };
  }

  function buildEnhancementSlots() {
    const settings = getSettings();
    const decisionRouter = createDecisionRouter(
      {
        ...(settings.decisionRouterConfig || {}),
        customPrompts: {
          routing: settings.customPrompts?.decisionRouting || '',
          audit: settings.customPrompts?.decisionAudit || '',
          rerank: settings.customPrompts?.decisionRerank || '',
        },
      },
      {
        fetchImpl,
        onError: diag => recordVisibleError(diag),
      },
    );
    const embeddingRecall = createEmbeddingRecall(settings.embeddingRecallConfig || {}, {
      fetchImpl,
      onError: diag => recordVisibleError(diag),
    });
    const reranker = createReranker(settings.rerankerConfig || {}, {
      fetchImpl,
      onError: diag => recordVisibleError(diag),
    });
    return { decisionRouter, embeddingRecall, reranker };
  }

  async function ensureNativeRegex() {
    if (nativeRegexLoaded) return nativeRegexEngine;
    nativeRegexLoaded = true;
    const settings = getSettings();
    if (!settings.useNativeRegex) return null;
    try {
      nativeRegexEngine = await loadNativeRegexEngine();
    } catch {
      nativeRegexEngine = null;
    }
    return nativeRegexEngine;
  }

  function buildCleanerOptions() {
    const settings = getSettings();
    const borrow = settings.autoBorrowHostStripRegex !== false;
    return {
      useNativeRegex: Boolean(settings.useNativeRegex),
      nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
      autoBorrowHostStripRegex: borrow,
      blockRules: Array.isArray(activeLedger?.blockRules) ? activeLedger.blockRules : [],
      hostStripScripts: borrow ? collectSafeHostStripScripts(getContext()) : [],
      enableFallbackStrip: settings.enableFallbackStrip !== false,
      customStripPatterns: Array.isArray(settings.customRegexPatterns) ? settings.customRegexPatterns : [],
    };
  }

  function resolveDynamicInjectionRoleCode() {
    const roleSetting = getSettings()?.dynamicInjectionRole;
    return roleSetting === 'system' || roleSetting === 0 ? 0 : 1;
  }

  function clearInjectedPrompts(ctx) {
    if (typeof ctx?.setExtensionPrompt === 'function') {
      const dynRole = resolveDynamicInjectionRoleCode();
      ctx.setExtensionPrompt(STATIC_PROMPT_KEY, '', 0, 0, false, 0);
      ctx.setExtensionPrompt(DYNAMIC_PROMPT_KEY, '', 1, 1, false, dynRole);
    }
  }

  function injectPrompts(ctx, staticText, dynamicText, depth = 1) {
    if (typeof ctx?.setExtensionPrompt !== 'function') return false;
    const dynRole = resolveDynamicInjectionRoleCode();
    ctx.setExtensionPrompt(STATIC_PROMPT_KEY, staticText || '', 0, 0, false, 0);
    ctx.setExtensionPrompt(DYNAMIC_PROMPT_KEY, dynamicText || '', 1, depth, false, dynRole);
    return true;
  }

  function clearRecallCache() {
    lastRecallCache = null;
    try {
      globalThis?.sessionStorage?.removeItem(RECALL_CACHE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  function abortAllInFlightWrites() {
    for (const ctrl of inFlightWriteControllers) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    inFlightWriteControllers.clear();
  }

  function abortAllInFlightOperations() {
    if (autoRefreshTimer) {
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = null;
    }
    if (currentRecallController) {
      try {
        currentRecallController.abort();
      } catch {
        // ignore
      }
      currentRecallController = null;
      runtimeStatus.recallInFlight = false;
    }
    for (const ctrl of Array.from(inFlightWriteControllers)) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    inFlightWriteControllers.clear();
  }

  function syncMode3Tools(ctx, ledger) {
    const settings = getSettings();
    if (!ctx) return { active: false, registeredNames: [] };

    if (!settings.enabled || ctx.groupId) {
      unregisterAllNativeTools(ctx);
      runtimeStatus.nativeToolsActive = false;
      runtimeStatus.nativeToolsFallbackReason = null;
      return { active: false, registeredNames: [] };
    }

    if (settings.readMode !== 'native_main_tools') {
      unregisterAllNativeTools(ctx);
      runtimeStatus.nativeToolsActive = false;
      runtimeStatus.nativeToolsFallbackReason = null;
      runtimeStatus.effectiveReadMode = settings.readMode;
      return { active: false, registeredNames: [] };
    }

    const { decisionRouter, embeddingRecall, reranker } = buildEnhancementSlots();
    const readTools = createReadTools({
      ledger: ledger || activeLedger || createEmptyLedger(),
      chat: Array.isArray(ctx.chat) ? ctx.chat : [],
      nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
      cleanerOptions: buildCleanerOptions(),
      mvuMirror: ledger?.mvuMirror || null,
      embeddingRecall,
      decisionRouter,
      reranker,
      onToolCall: ev => recordTrace({ kind: 'native_tool_call', ...ev }),
    });

    const syncRes = syncNativeMainTools({
      ctx,
      enabled: true,
      readTools,
    });

    runtimeStatus.nativeToolsActive = Boolean(syncRes.active);
    runtimeStatus.nativeToolsFallbackReason = syncRes.active ? null : (syncRes.fallbackReason || null);
    runtimeStatus.effectiveReadMode = syncRes.active
      ? 'native_main_tools'
      : (settings.nativeFallbackMode || 'hybrid_subagent');

    return syncRes;
  }

  function checkAndApplyGroupSleep(ctx) {
    if (ctx && ctx.groupId) {
      runtimeStatus.sleeping = true;
      runtimeStatus.sleepingReason = SLEEP_REASON_GROUP_CHAT;
      runtimeStatus.state = 'sleeping';
      runtimeStatus.label = '群聊休眠 (v2 仅支持单卡)';
      unregisterAllNativeTools(ctx);
      clearInjectedPrompts(ctx);
      emitStatusChange();
      return true;
    }
    runtimeStatus.sleeping = false;
    runtimeStatus.sleepingReason = null;
    return false;
  }

  function runAutoStaticRefresh({ force = false } = {}) {
    const ctx = getContext();
    const settings = getSettings();
    if (!activeLedger || !settings.enabled || ctx?.groupId || runtimeStatus.sleeping) return null;
    const prevText = lastCompiledSnapshot.staticText || '';
    const staticOpts = {
      ...getStaticCompileOptions(activeLedger),
      ...(force ? { forceRefresh: true } : {}),
    };
    const { snapshot } = getOrRefreshStaticPrefix(activeLedger, staticOpts);
    const nextText = snapshot?.text || '';
    lastCompiledSnapshot = {
      ...lastCompiledSnapshot,
      staticText: nextText,
      staticTokens: snapshot?.tokenEstimate ?? snapshot?.tokenCount ?? 0,
      budgetTokens: staticOpts.budgetTokens,
      frozenAtFloor: snapshot?.checkpointFloor ?? snapshot?.frozenAtFloor ?? -1,
      reusedTurns: snapshot?.reusedTurns || 0,
      compiledAt: Date.now(),
    };
    // Byte-identical diff skip: avoid redundant prompt re-injection when static text is unchanged
    if (nextText !== prevText && ctx && !ctx.groupId) {
      injectPrompts(ctx, nextText, lastCompiledSnapshot.dynamicText, settings.injectionDepth ?? 1);
      emitStatusChange();
    }
    return snapshot;
  }

  function scheduleAutoStaticRefresh({ delayMs = 400 } = {}) {
    const settings = getSettings();
    if (settings.autoRefreshStaticPrefix === false || !settings.enabled || !activeLedger || runtimeStatus.sleeping) {
      return;
    }
    if (autoRefreshTimer) clearTimeout(autoRefreshTimer);
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      runAutoStaticRefresh({ force: activeLedger?.staticPrefixSnapshot === null });
    }, Math.max(0, delayMs));
    autoRefreshTimer.unref?.();
  }

  async function persistLedger(ledger, { immediate = false, skipAutoRefresh = false } = {}) {
    const ctx = getContext();
    if (!ctx || !ledger || ctx.groupId) return null;
    if (ledger !== activeLedger) return null;
    const ref = await storage.saveLedger(ledger, {
      chatMetadata: ctx.chatMetadata || null,
      currentChatId: ctx.chatId,
      immediate,
    });
    if (typeof ctx.saveMetadata === 'function') {
      await ctx.saveMetadata();
    } else {
      ctx.saveMetadataDebounced?.();
    }
    if (!skipAutoRefresh && ledger.staticPrefixSnapshot === null) {
      scheduleAutoStaticRefresh();
    }
    return ref;
  }

  function flattenStatDataKeys(obj, prefix = '', out = []) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    for (const [k, v] of Object.entries(obj)) {
      if (!k) continue;
      const fullPath = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const subKeys = Object.keys(v);
        if (subKeys.length === 0) {
          out.push(fullPath);
        } else {
          flattenStatDataKeys(v, fullPath, out);
        }
      } else {
        out.push(fullPath);
      }
    }
    return out;
  }

  function computeMvuDeltasByFloor(chatSnapshot, floors, fallbackRecentDeltas = []) {
    const out = {};
    if (!Array.isArray(floors) || floors.length === 0) return out;
    const getFloorStat = f => {
      const msg = Array.isArray(chatSnapshot) ? chatSnapshot[f] : null;
      if (!msg || !Array.isArray(msg.variables)) return null;
      const sw = msg.swipe_id ?? 0;
      const candidate = msg.variables[sw] || msg.variables[0];
      return candidate?.stat_data && typeof candidate.stat_data === 'object' ? candidate.stat_data : null;
    };
    for (const f of floors) {
      const curr = getFloorStat(f);
      if (!curr) continue;
      let prev = null;
      for (let p = f - 1; p >= 0; p--) {
        prev = getFloorStat(p);
        if (prev) break;
      }
      if (prev) {
        const diffs = computeMvuDeltas(prev, curr).map(d => d?.formatted).filter(Boolean);
        if (diffs.length > 0) out[f] = diffs;
      }
    }
    if (Object.keys(out).length === 0 && Array.isArray(fallbackRecentDeltas) && fallbackRecentDeltas.length > 0) {
      const formatted = fallbackRecentDeltas
        .map(d => (typeof d === 'string' ? d : d?.formatted))
        .filter(Boolean);
      if (formatted.length > 0) {
        out[floors[floors.length - 1]] = formatted;
      }
    }
    return out;
  }

  function collectEmbeddingIndexRecords(ledger) {
    if (!ledger || typeof ledger !== 'object') return [];
    const records = [];
    for (const obs of ledger.observations || []) {
      if (!obs || !obs.id || !obs.fact) continue;
      records.push({ id: obs.id, text: obs.fact });
    }
    for (const ep of ledger.epochs || []) {
      if (!ep || !ep.id) continue;
      const txt = [ep.title, ep.summary].filter(Boolean).join('：');
      if (txt) records.push({ id: ep.id, text: txt });
    }
    for (const th of ledger.threads || []) {
      if (!th || !th.id) continue;
      const txt = [th.title, th.detail].filter(Boolean).join('：');
      if (txt) records.push({ id: th.id, text: txt });
    }
    return records;
  }

  async function syncEmbeddingIndex(ledger, embeddingRecall, { isBackfill = false, signal } = {}) {
    if (!ledger || !embeddingRecall || !embeddingRecall.isEnabled()) return;
    const records = collectEmbeddingIndexRecords(ledger);
    if (records.length === 0) return;
    try {
      const nextStore = await embeddingRecall.indexRecords(records, {
        existingStore: ledger.embeddingIndex || {},
        isBackfill,
        signal,
      });
      if (nextStore && typeof nextStore === 'object') {
        ledger.embeddingIndex = nextStore;
      }
    } catch (err) {
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      if (err?.name !== 'AbortError' && err?.message !== 'ABORTED_BY_USER') {
        recordTrace({ kind: 'embedding_index_error', message: err?.message || String(err) });
      }
    }
  }

  function getStaticCompileOptions(ledger) {
    const settings = getSettings();
    const budgetTokens =
      settings.budgetPreset === 'custom'
        ? Math.max(1000, Number(settings.customBudgetTokens) || BUDGET_PRESETS.standard)
        : (BUDGET_PRESETS[settings.budgetPreset] || BUDGET_PRESETS.standard);
    const mvuDedup = settings.mvuDedup !== false;
    return {
      budgetPreset: settings.budgetPreset === 'custom' ? 'standard' : settings.budgetPreset,
      budgetTokens,
      recentWindow: Number.isFinite(Number(settings.recentWindow)) ? Math.max(0, Math.floor(Number(settings.recentWindow))) : 12,
      mvuDedup,
      mvuMirror: mvuDedup ? (ledger?.mvuMirror || null) : null,
      progressClocksEnabled: settings.progressClocksEnabled === true,
      progressClocksRevealActive: settings.progressClocksRevealActive === true,
    };
  }

  async function collectBoundWorldbookEntries(ctx) {
    if (!ctx) return [];
    if (Array.isArray(ctx.worldInfoEntries) && ctx.worldInfoEntries.length > 0) {
      return ctx.worldInfoEntries;
    }
    const entries = [];
    const seenKeys = new Set();
    const pushDeduped = list => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const title = String(item.comment || item.title || '').trim();
        const bodyHead = String(item.content || item.entry || '').trim().slice(0, 80);
        const sig = `${title}::${bodyHead}`;
        if (sig !== '::' && seenKeys.has(sig)) continue;
        seenKeys.add(sig);
        entries.push(item);
      }
    };

    const charObj = ctx?.characters?.[ctx?.characterId];
    const bookNamesSet = new Set();
    const primaryBook = charObj?.data?.extensions?.world;
    if (typeof primaryBook === 'string' && primaryBook.trim()) {
      bookNamesSet.add(primaryBook.trim());
    }
    const chatBook = ctx?.chatMetadata?.world_info;
    if (typeof chatBook === 'string' && chatBook.trim()) {
      bookNamesSet.add(chatBook.trim());
    }
    // Also collect extra character lorebooks if exposed on context/settings
    try {
      const charAvatar = charObj?.avatar;
      const charLore = ctx?.worldInfo?.charLore || globalThis?.world_info?.charLore;
      if (charAvatar && Array.isArray(charLore)) {
        const matched = charLore.find(c => c && c.name === charAvatar);
        if (Array.isArray(matched?.extraBooks)) {
          for (const b of matched.extraBooks) {
            if (typeof b === 'string' && b.trim()) bookNamesSet.add(b.trim());
          }
        }
      }
    } catch {
      // non-fatal
    }
    // Also collect via TavernHelper if installed
    try {
      const th = globalThis?.TavernHelper;
      if (th && typeof th.getCharWorldbookNames === 'function') {
        const namesObj = th.getCharWorldbookNames('current');
        if (namesObj?.primary) bookNamesSet.add(String(namesObj.primary).trim());
        if (Array.isArray(namesObj?.additional)) {
          for (const b of namesObj.additional) {
            if (typeof b === 'string' && b.trim()) bookNamesSet.add(b.trim());
          }
        }
      }
    } catch {
      // non-fatal
    }

    const extractEntries = wbData => {
      if (!wbData) return [];
      if (Array.isArray(wbData)) return wbData;
      if (wbData.entries && Array.isArray(wbData.entries)) return wbData.entries;
      if (wbData.entries && typeof wbData.entries === 'object') return Object.values(wbData.entries);
      return [];
    };

    const bookNames = Array.from(bookNamesSet)
      .filter(b => !isManagedDynamicWorldbook(b))
      .slice(0, 12);
    for (const bName of bookNames) {
      let loaded = null;
      // 1. Native SillyTavern loadWorldInfo(name)
      try {
        if (typeof ctx.loadWorldInfo === 'function') {
          loaded = await ctx.loadWorldInfo(bName);
        }
      } catch {
        loaded = null;
      }
      // 2. Direct native /api/worldinfo/get fallback
      const doFetch = fetchImpl || globalThis?.fetch;
      if (!loaded && typeof doFetch === 'function') {
        try {
          const headers = typeof ctx.getRequestHeaders === 'function'
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
          const resp = await doFetch('/api/worldinfo/get', {
            method: 'POST',
            headers,
            body: JSON.stringify({ name: bName }),
            cache: 'no-cache',
          });
          if (resp?.ok) loaded = await resp.json();
        } catch {
          loaded = null;
        }
      }
      // 3. TavernHelper fallback
      if (!loaded) {
        try {
          const th = globalThis?.TavernHelper;
          if (th && typeof th.getWorldbook === 'function') {
            loaded = await th.getWorldbook(bName);
          }
        } catch {
          loaded = null;
        }
      }
      pushDeduped(extractEntries(loaded));
    }

    // Finally append embedded character_book entries (deduped so live worldbook wins)
    const embedded = charObj?.data?.character_book?.entries;
    if (Array.isArray(embedded) && embedded.length > 0) {
      pushDeduped(embedded);
    } else if (embedded && typeof embedded === 'object') {
      pushDeduped(Object.values(embedded));
    }

    return entries;
  }

  async function refreshMvuMirror(ctx, ledger) {
    if (!ctx || !ledger) return null;
    const worldInfoEntries = await collectBoundWorldbookEntries(ctx);
    const mvuEnv = await detectMVUEnvironment({
      chat: ctx.chat,
      chatMetadata: ctx.chatMetadata,
      worldInfoEntries,
      characterCard: ctx.characters?.[ctx.characterId] || null,
    });
    const prevStat = lastMvuStatData || ledger.mvuMirror?.statData || null;
    const currStat = mvuEnv?.statData || null;
    const deltas = prevStat && currStat ? computeMvuDeltas(prevStat, currStat) : [];
    lastMvuStatData = currStat ? cloneObj(currStat) : null;

    const baseTrackedKeys = Array.isArray(mvuEnv?.trackedKeys) && mvuEnv.trackedKeys.length > 0
      ? mvuEnv.trackedKeys
      : (currStat ? flattenStatDataKeys(currStat) : []);
    const trackedKeys = Array.from(new Set([
      ...baseTrackedKeys,
      ...(Array.isArray(mvuEnv?.scriptSchemaKeys) ? mvuEnv.scriptSchemaKeys : []),
    ]));

    let currAiFloor = -1;
    if (Array.isArray(ctx.chat)) {
      for (let i = ctx.chat.length - 1; i >= 0; i--) {
        if (ctx.chat[i] && !ctx.chat[i].is_user) {
          currAiFloor = i;
          break;
        }
      }
    }
    const prevMirror = ledger.mvuMirror && typeof ledger.mvuMirror === 'object' ? ledger.mvuMirror : {};
    const prevDeltasAiFloor = Number.isFinite(prevMirror.deltasAiFloor) ? prevMirror.deltasAiFloor : -1;
    const keepPrevDeltas =
      deltas.length === 0 &&
      currAiFloor >= 0 &&
      currAiFloor === prevDeltasAiFloor &&
      Array.isArray(prevMirror.recentDeltas) &&
      prevMirror.recentDeltas.length > 0;
    const effectiveDeltas = deltas.length > 0 ? deltas : (keepPrevDeltas ? prevMirror.recentDeltas : []);
    const effectiveDeltasAiFloor = deltas.length > 0 ? currAiFloor : (keepPrevDeltas ? prevDeltasAiFloor : currAiFloor);

    ledger.mvuMirror = {
      detected: Boolean(mvuEnv?.detected),
      source: mvuEnv?.source || 'none',
      statData: currStat || {},
      trackedKeys,
      recentDeltas: effectiveDeltas,
      deltasAiFloor: effectiveDeltasAiFloor,
      updatedAt: Date.now(),
    };
    return ledger.mvuMirror;
  }

  function getArchiveOptions() {
    const settings = getSettings();
    const rawEvery = Math.floor(Number(settings.archiveEveryNFloors));
    return {
      autoArchiveEnabled: settings.autoArchiveEnabled !== false,
      archiveEveryNFloors: Number.isFinite(rawEvery) ? Math.max(1, Math.min(50, rawEvery)) : 1,
      skipLatestFloor: settings.skipLatestFloor !== false,
    };
  }

  function maybeScheduleAutoArchive(ctx, activeChat, water) {
    const { autoArchiveEnabled, archiveEveryNFloors, skipLatestFloor } = getArchiveOptions();
    if (!autoArchiveEnabled || backfillPaused || backfillRunning || inFlightWriteControllers.size > 0) {
      return null;
    }
    const eligibleMax = getEligibleArchiveFloor(activeChat.length, { skipLatestFloor });
    const eligiblePending = (water?.pendingFloors || []).filter(f => f <= eligibleMax);
    if (eligiblePending.length < archiveEveryNFloors) {
      return null;
    }
    const batchLimit = Math.max(20, archiveEveryNFloors);
    return scheduleAsyncObserver({
      ledger: activeLedger,
      chatSnapshot: activeChat.slice(),
      floors: eligiblePending.slice(0, batchLimit),
      expectedSessionToken: activeLedger.sessionToken,
      expectedChatId: ctx.chatId,
    });
  }

  function updateChatMessageHiddenDom(floor, isHidden) {
    if (typeof document === 'undefined') return;
    try {
      const el = document.querySelector(`.mes[mesid="${floor}"]`);
      if (el) {
        el.setAttribute('is_system', isHidden ? 'true' : 'false');
      }
    } catch {
      // ignore DOM errors
    }
  }

  function syncAutoHiddenFloors(ctx, ledger, { maxHideFloorOverride = null } = {}) {
    const settings = getSettings();
    if (settings.autoHideArchivedFloors !== true || !ctx || ctx.groupId || !Array.isArray(ctx.chat) || !ledger) {
      return { hiddenCount: 0, restoredCount: 0 };
    }
    const keepRecent = Math.max(4, Math.min(100, Math.floor(Number(settings.keepRecentVisibleFloors) || 16)));
    let maxHideFloor;
    if (Number.isFinite(maxHideFloorOverride)) {
      maxHideFloor = Math.floor(Number(maxHideFloorOverride));
    } else {
      const staticOpts = getStaticCompileOptions(ledger);
      const plan = computeLedgerContextPlan(ledger, {
        chatLength: ctx.chat.length,
        recentWindow: staticOpts.recentWindow,
        autoHideArchivedFloors: true,
        keepRecentVisibleFloors: keepRecent,
      });
      if (plan.needsStaticRefresh && plan.maxHideFloor >= 1) {
        getOrRefreshStaticPrefix(ledger, { ...staticOpts, forceRefresh: true });
      }
      maxHideFloor = plan.maxHideFloor;
    }
    let hiddenCount = 0;
    let restoredCount = 0;

    for (let f = 1; f < ctx.chat.length; f++) {
      const msg = ctx.chat[f];
      if (!msg || typeof msg !== 'object') continue;
      const shouldHide = f <= maxHideFloor;
      if (shouldHide && !msg.is_system) {
        msg.is_system = true;
        msg.extra = { ...(msg.extra || {}), foxfolioAutoHidden: true };
        updateChatMessageHiddenDom(f, true);
        hiddenCount += 1;
      } else if (!shouldHide && msg.extra?.foxfolioAutoHidden === true) {
        msg.is_system = false;
        delete msg.extra.foxfolioAutoHidden;
        updateChatMessageHiddenDom(f, false);
        restoredCount += 1;
      }
    }
    if (hiddenCount > 0 || restoredCount > 0) {
      ctx.saveChat?.();
      diagLogger.log('hide', 'sync_auto_hidden', { hiddenCount, restoredCount, maxHideFloor, keepRecent });
    }
    return { hiddenCount, restoredCount };
  }

  function unhideAllAutoHiddenFloors() {
    const ctx = getContext();
    if (!ctx || !Array.isArray(ctx.chat)) return 0;
    let restored = 0;
    for (let f = 0; f < ctx.chat.length; f++) {
      const msg = ctx.chat[f];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.extra?.foxfolioAutoHidden === true) {
        msg.is_system = false;
        delete msg.extra.foxfolioAutoHidden;
        updateChatMessageHiddenDom(f, false);
        restored += 1;
      }
    }
    if (restored > 0) {
      ctx.saveChat?.();
      diagLogger.log('hide', 'unhide_all', { restored });
    }
    return restored;
  }

  function getAutoHiddenFloorCount() {
    const ctx = getContext();
    if (!ctx || !Array.isArray(ctx.chat)) return 0;
    let count = 0;
    for (const msg of ctx.chat) {
      if (msg?.is_system && msg?.extra?.foxfolioAutoHidden === true) count += 1;
    }
    return count;
  }

  function isPendingBacklogAbnormal(pendingCount = null) {
    const settings = getSettings();
    const count = pendingCount !== null ? Number(pendingCount) : (runtimeStatus.pendingFloors?.length || 0);
    const threshold = Math.max(1, Number(settings.archiveEveryNFloors) || 1);
    return count >= threshold;
  }

  async function runPostObserverMaintenance({
    ledger,
    processedCount,
    settings,
    decisionRouter,
    expectedSessionToken,
    signal,
    reflectorIntervalOverride = null,
  }) {
    if (
      !processedCount ||
      signal?.aborted ||
      ledger !== activeLedger ||
      ledger.sessionToken !== expectedSessionToken
    ) {
      return;
    }

    const rawReflInterval = reflectorIntervalOverride !== null
      ? Number(reflectorIntervalOverride)
      : Number(settings.reflectorInterval);
    const interval = Number.isFinite(rawReflInterval) ? rawReflInterval : 0;
    const lastRefl = Number.isInteger(ledger.lastReflectorFloor) ? ledger.lastReflectorFloor : -1;
    const reflectApiCfg = getEffectiveApiConfig('reflect');
    const reflectorEnabled = settings.reflectorEnabled !== false;
    const epochCompactionEnabled = settings.epochCompactionEnabled !== false;
    const billingMode = settings.reflectorBillingMode === 'request' ? 'request' : 'token';
    const triggerMode = settings.reflectorTriggerMode === 'salience' ? 'salience' : 'interval';
    const useSalienceGate = triggerMode === 'salience' || billingMode === 'request';
    const shouldTriggerReflector =
      triggerMode === 'salience'
        ? true
        : (interval > 0 && ledger.lastArchivedFloor - lastRefl >= interval);
    let reflectorAttempted = false;
    let reflectorRan = false;

    if (
      reflectorEnabled &&
      isApiConfigured(reflectApiCfg) &&
      shouldTriggerReflector
    ) {
      reflectorAttempted = true;
      const reflRes = await runDialecticReflector({
        ledger,
        currentFloor: ledger.lastArchivedFloor,
        apiConfig: reflectApiCfg,
        epochApiConfig: getEffectiveApiConfig('epoch'),
        enableEpochCompaction: epochCompactionEnabled,
        decisionRouter,
        staticBudgetTokens: getStaticCompileOptions(ledger).budgetTokens,
        expectedSessionToken,
        onlyTouchedPeers: true,
        billingMode,
        useSalienceGate,
        customSystemPrompt: settings.customPrompts?.reflector || '',
        customEpochPrompt: settings.customPrompts?.epochCompactor || '',
        signal,
      });
      reflectorRan = Boolean(reflRes?.ran);
      if (reflRes?.ran && !signal?.aborted && ledger === activeLedger && ledger.sessionToken === expectedSessionToken) {
        ledger.lastReflectorFloor = ledger.lastArchivedFloor;
        ledger.staticPrefixSnapshot = null; // refresh frozen static prefix on next turn
      }
    }

    if (
      !reflectorRan &&
      !signal?.aborted &&
      ledger === activeLedger &&
      ledger.sessionToken === expectedSessionToken
    ) {
      const epochApiCfg = (!reflectorAttempted && epochCompactionEnabled)
        ? getEffectiveApiConfig('epoch')
        : null;
      if (epochApiCfg && isApiConfigured(epochApiCfg)) {
        try {
          // runStandaloneEpochCompaction runs applyPeerLifecycleTransitions internally
          await runStandaloneEpochCompaction({
            ledger,
            currentFloor: ledger.lastArchivedFloor,
            apiConfig: epochApiCfg,
            staticBudgetTokens: getStaticCompileOptions(ledger).budgetTokens,
            expectedSessionToken,
            customEpochPrompt: settings.customPrompts?.epochCompactor || '',
            signal,
          });
        } catch (epochErr) {
          if (epochErr?.name !== 'AbortError' && epochErr?.message !== 'ABORTED_BY_USER') {
            recordVisibleError({
              slot: 'epoch_compactor',
              message: epochErr?.message || String(epochErr),
            });
          }
        }
      } else {
        applyPeerLifecycleTransitions(ledger, ledger.lastArchivedFloor);
      }
    }
  }

  function scheduleAsyncObserver({ ledger, chatSnapshot, floors, expectedSessionToken, expectedChatId }) {
    if (!ledger || !Array.isArray(floors) || floors.length === 0) return null;
    const writeApiCfg = getEffectiveApiConfig('write');
    if (!isApiConfigured(writeApiCfg)) return null;

    const ctrl = new AbortController();
    inFlightWriteControllers.add(ctrl);
    const { decisionRouter, embeddingRecall } = buildEnhancementSlots();
    const settings = getSettings();
    const mvuDeltasByFloor = computeMvuDeltasByFloor(chatSnapshot, floors, ledger.mvuMirror?.recentDeltas);

    const task = (async () => {
      try {
        const ctxNow = getContext();
        const worldInfoEntries = (settings.observerWorldbookInit === true && ctxNow)
          ? await collectBoundWorldbookEntries(ctxNow)
          : [];
        const res = await runObserverBatch({
          ledger,
          chat: chatSnapshot,
          getLiveChat: () => {
            const live = getContext();
            return expectedChatId && live?.chatId !== expectedChatId ? null : live?.chat;
          },
          floors,
          apiConfig: writeApiCfg,
          nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
          cleanerOptions: buildCleanerOptions(),
          mvuDeltasByFloor,
          decisionRouter,
          expectedSessionToken,
          isBackfill: false,
          batchSize: Math.max(10, floors.length),
          customSystemPrompt: settings.customPrompts?.observer || '',
          worldInfoEntries,
          progressClocksEnabled: settings.progressClocksEnabled === true,
          signal: ctrl.signal,
        });

        if (res.stale) return res;
        if (Array.isArray(res?.errors) && res.errors.length > 0) {
          recordVisibleError({
            slot: 'observer',
            message: `第 ${res.errors[0].floor} 楼填表失败：${res.errors[0].message}`,
          });
        }

        const liveCtx = getContext();
        if (
          ctrl.signal.aborted ||
          ledger !== activeLedger ||
          ledger.sessionToken !== expectedSessionToken ||
          (expectedChatId && liveCtx?.chatId !== expectedChatId)
        ) {
          return res;
        }

        await runPostObserverMaintenance({
          ledger,
          processedCount: res.processedFloors.length,
          settings,
          decisionRouter,
          expectedSessionToken,
          signal: ctrl.signal,
        });

        if (
          res.processedFloors.length > 0 &&
          embeddingRecall.isEnabled() &&
          !ctrl.signal.aborted &&
          ledger === activeLedger &&
          ledger.sessionToken === expectedSessionToken
        ) {
          await syncEmbeddingIndex(ledger, embeddingRecall, { isBackfill: false, signal: ctrl.signal });
        }

        if (!ctrl.signal.aborted && ledger === activeLedger && ledger.sessionToken === expectedSessionToken) {
          await persistLedger(ledger, { immediate: false });
          emitStatusChange();
        }
        return res;
      } catch (err) {
        if (err?.name !== 'AbortError' && err?.message !== 'ABORTED_BY_USER') {
          recordTrace({
            kind: 'observer_error',
            message: err?.message || String(err),
          });
          recordVisibleError({
            slot: 'observer',
            message: err?.message || String(err),
          });
        }
        return null;
      } finally {
        inFlightWriteControllers.delete(ctrl);
      }
    })();

    return task;
  }

  function sanitizeLoadedLedger(ledger) {
    if (!ledger || typeof ledger !== 'object') return false;
    let changed = false;
    // 0. Repair missing top-level containers if a partially corrupt snapshot was loaded
    if (!ledger.peers || typeof ledger.peers !== 'object' || Array.isArray(ledger.peers)) { ledger.peers = {}; changed = true; }
    if (!Array.isArray(ledger.observations)) { ledger.observations = []; changed = true; }
    if (!Array.isArray(ledger.relations)) { ledger.relations = []; changed = true; }
    if (!Array.isArray(ledger.threads)) { ledger.threads = []; changed = true; }
    if (!Array.isArray(ledger.epochs)) { ledger.epochs = []; changed = true; }
    if (!ledger.customTables || typeof ledger.customTables !== 'object' || Array.isArray(ledger.customTables)) { ledger.customTables = {}; changed = true; }
    if (!ledger.floorIndex || typeof ledger.floorIndex !== 'object' || Array.isArray(ledger.floorIndex)) { ledger.floorIndex = {}; changed = true; }
    if (!ledger.worldState || typeof ledger.worldState !== 'object' || Array.isArray(ledger.worldState)) {
      ledger.worldState = { locations: [], factions: [], items: [], canonicalOverrides: [], clocks: [], sceneState: { presentPeers: [] } };
      changed = true;
    } else {
      if (!Array.isArray(ledger.worldState.locations)) { ledger.worldState.locations = []; changed = true; }
      if (!Array.isArray(ledger.worldState.factions)) { ledger.worldState.factions = []; changed = true; }
      if (!Array.isArray(ledger.worldState.items)) { ledger.worldState.items = []; changed = true; }
      if (!Array.isArray(ledger.worldState.canonicalOverrides)) { ledger.worldState.canonicalOverrides = []; changed = true; }
      if (!Array.isArray(ledger.worldState.clocks)) { ledger.worldState.clocks = []; changed = true; }
    }
    // 1. Purge nameless phantom peer_xxx_xxxx entries cached in IndexedDB from earlier peerId mismatch
    if (ledger.peers && typeof ledger.peers === 'object') {
      for (const [id, peer] of Object.entries(ledger.peers)) {
        if (
          peer &&
          peer.name === id &&
          /^peer_[a-z0-9]+_[a-z0-9]+$/i.test(id) &&
          !peer.summary &&
          !peer.currentMindset &&
          (!Array.isArray(peer.aliases) || peer.aliases.length === 0)
        ) {
          delete ledger.peers[id];
          changed = true;
        }
      }
    }
    // 2. Normalize legacy thread statuses (e.g. 'active' -> 'open')
    for (const t of ledger.threads || []) {
      if (!t || typeof t !== 'object') continue;
      if (t.status === 'active' || t.status === 'pending' || t.status === 'ongoing') {
        t.status = 'open';
        changed = true;
      }
    }
    // 3. Normalize plain-string openKnots on relations
    for (const r of ledger.relations || []) {
      if (!r || !Array.isArray(r.openKnots)) continue;
      for (let i = 0; i < r.openKnots.length; i++) {
        const k = r.openKnots[i];
        if (typeof k === 'string') {
          const desc = k.trim();
          r.openKnots[i] = {
            id: generateShortUid('knot'),
            desc,
            intensity: 'medium',
            sinceFloor: r.sourceFloor ?? 0,
            status: 'open',
            userLocked: false,
          };
          changed = true;
        }
      }
    }
    // 4. Strip leaked preset/card XML & portrait tags (TRANS-AM ta_*/tw_*, <img>, <bbs_start>, etc.) from legacy fields
    const LEAKED_TAG_PROBE_RE = /(?:<|&lt;|＜)\/?(?:(?:ta|tw)_|img\b|bbs_start\b|think(?:ing)?\b|thought\b|UpdateVariable\b)/i;
    const cleanField = (obj, key) => {
      if (!obj || typeof obj[key] !== 'string' || !LEAKED_TAG_PROBE_RE.test(obj[key])) return;
      const cleaned = stripLeakedMarkupTags(obj[key]);
      if (cleaned !== obj[key]) {
        obj[key] = cleaned;
        changed = true;
      }
    };
    for (const obs of ledger.observations || []) {
      if (!obs) continue;
      cleanField(obs, 'fact');
      if (Array.isArray(obs.verifiedQuotes)) {
        for (const q of obs.verifiedQuotes) cleanField(q, 'text');
      }
    }
    for (const p of Object.values(ledger.peers || {})) {
      if (!p) continue;
      cleanField(p, 'summary');
      cleanField(p, 'appearance');
      cleanField(p, 'currentMindset');
      if (Array.isArray(p.voiceSamples)) {
        for (const v of p.voiceSamples) cleanField(v, 'text');
      }
    }
    for (const ep of ledger.epochs || []) cleanField(ep, 'summary');
    for (const th of ledger.threads || []) cleanField(th, 'detail');
    if (changed) {
      ledger.staticPrefixSnapshot = null;
      ledger.updatedAt = Date.now();
    }
    return changed;
  }

  async function onChatChanged() {
    const mySeq = ++chatChangeSeq;
    // Review Focus #2: immediately rotate previous ledger's sessionToken & abort all in-flight writes/recalls
    if (activeLedger) {
      activeLedger.sessionToken = generateShortUid('sess');
    }
    abortAllInFlightOperations();
    clearRecallCache();
    backfillRunning = false;
    runtimeStatus.backfillRunning = false;
    runtimeStatus.dirtyFloors = [];
    runtimeStatus.dirtyBannerIgnored = false;
    runtimeStatus.pendingFloors = [];
    runtimeStatus.conflictState = null;
    lastMvuStatData = null;
    lastCompiledSnapshot = {
      staticText: '',
      dynamicText: '',
      staticTokens: 0,
      dynamicTokens: 0,
      budgetTokens: getSettings()?.staticBudgetTokens || 18000,
      frozenAtFloor: -1,
      reusedTurns: 0,
      effectiveReadMode: getSettings()?.readMode || 'hybrid_subagent',
      compiledAt: 0,
    };

    const ctx = getContext();
    if (ctx) clearInjectedPrompts(ctx);
    if (!ctx) {
      activeLedger = createEmptyLedger();
      activeChatId = null;
      return activeLedger;
    }

    // Ensure settings initialized (and legacy API config migrated on first load)
    getSettings();
    const targetChatId = ctx.chatId || null;
    activeChatId = targetChatId;

    if (checkAndApplyGroupSleep(ctx)) {
      activeLedger = null;
      return null;
    }

    await ensureNativeRegex();
    if (mySeq !== chatChangeSeq) return activeLedger;

    const ref = ctx.chatMetadata?.arc_ledger_ref || null;
    let loadedLedger = null;

    if (ref && ref.ledgerId) {
      const cow = storage.resolveBranchCopyOnWrite(ref, targetChatId);
      const loadRes = await storage.loadLedger(ref, targetChatId);
      if (mySeq !== chatChangeSeq) return activeLedger;
      if (loadRes.status === 'conflict') {
        runtimeStatus.conflictState = {
          localLedger: loadRes.localLedger,
          remoteLedger: loadRes.remoteLedger,
          ref: loadRes.ref,
        };
        // Temporarily show local ledger until user resolves conflict
        loadedLedger = loadRes.localLedger || loadRes.remoteLedger;
      } else if (loadRes.status === 'ok' && loadRes.ledger) {
        loadedLedger = loadRes.ledger;
        if (cow.branched) {
          loadedLedger = cloneObj(loadedLedger);
          loadedLedger.ledgerId = cow.ledgerId;
          loadedLedger.boundChatId = targetChatId || '';
        }
      }
    }

    if (mySeq !== chatChangeSeq) return activeLedger;

    if (!loadedLedger) {
      loadedLedger = createEmptyLedger({ boundChatId: targetChatId || '' });
    }

    // Always issue a fresh sessionToken upon entering a chat
    loadedLedger.sessionToken = generateShortUid('sess');
    activeLedger = loadedLedger;
    if (sanitizeLoadedLedger(activeLedger)) {
      await persistLedger(activeLedger, { immediate: true });
      if (mySeq !== chatChangeSeq) return activeLedger;
    }
    runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
    await refreshMvuMirror(ctx, activeLedger);
    if (mySeq !== chatChangeSeq) return activeLedger;

    syncMode3Tools(ctx, activeLedger);
    const hasLedgerContent =
      (activeLedger.observations?.length || 0) > 0 ||
      Object.keys(activeLedger.peers || {}).length > 0 ||
      Object.keys(activeLedger.customTables || {}).length > 0;
    if (hasLedgerContent && getSettings().autoRefreshStaticPrefix !== false && !runtimeStatus.sleeping) {
      runAutoStaticRefresh({ force: false });
    }
    runtimeStatus.state = 'idle';
    runtimeStatus.label = '就绪';
    emitStatusChange();
    return activeLedger;
  }

  async function onGenerateInterceptor(chat, contextSize, abort, type) {
    const turnStartedAt = Date.now();
    const ctx = getContext();
    const settings = getSettings();

    if (!settings.enabled) {
      if (ctx) {
        unregisterAllNativeTools(ctx);
        clearInjectedPrompts(ctx);
      }
      runtimeStatus.state = 'idle';
      runtimeStatus.label = '已关闭';
      emitStatusChange();
      return;
    }

    if (!ctx) return;
    if (checkAndApplyGroupSleep(ctx)) return;

    if (!activeLedger || (ctx.chatId && ctx.chatId !== activeChatId)) {
      await onChatChanged();
      if (runtimeStatus.sleeping) return;
    }
    if (!activeLedger) {
      activeLedger = createEmptyLedger({ boundChatId: ctx.chatId || '' });
    }
    const interceptChatSeq = chatChangeSeq;
    const isInterceptorStale = () => interceptChatSeq !== chatChangeSeq || (ctx.chatId && activeChatId && ctx.chatId !== activeChatId);

    const activeChat = Array.isArray(ctx.chat) && ctx.chat.length > 0 ? ctx.chat : (Array.isArray(chat) ? chat : []);
    await ensureNativeRegex();
    if (isInterceptorStale()) return;

    const mvuMirror = await refreshMvuMirror(ctx, activeLedger);
    if (isInterceptorStale()) return;
    const cleanedRows = cleanChatRange(activeChat, 0, activeChat.length - 1, buildCleanerOptions());
    const latestRow = cleanedRows[cleanedRows.length - 1];
    let latestUserRow = latestRow;
    for (let i = cleanedRows.length - 1; i >= 0; i--) {
      const msg = activeChat[cleanedRows[i].floor];
      if (msg?.is_user) {
        latestUserRow = cleanedRows[i];
        break;
      }
    }
    const latestUserText = latestUserRow?.text || '';

    const buildRecallCacheKey = () => {
      let anchorRow = latestRow;
      for (let i = cleanedRows.length - 1; i >= 0; i--) {
        const msg = activeChat[cleanedRows[i].floor];
        if (msg?.is_user) {
          anchorRow = cleanedRows[i];
          break;
        }
      }
      const chatKey = String(ctx.chatId || activeChatId || activeLedger?.boundChatId || '');
      const ledgerKey = String(activeLedger?.ledgerId || '');
      const modeKey = String(runtimeStatus.effectiveReadMode || settings.readMode || '');
      const anchorFloor = anchorRow?.floor ?? -1;
      const anchorMsg = anchorFloor >= 0 ? activeChat[anchorFloor] : null;
      const anchorSwipeId = Number.isFinite(Number(anchorMsg?.swipe_id)) ? Math.floor(Number(anchorMsg.swipe_id)) : 0;
      const anchorText = String(anchorRow?.text || '').trim();
      const presentPeersKey = Array.isArray(activeLedger?.worldState?.sceneState?.presentPeers)
        ? activeLedger.worldState.sceneState.presentPeers.map(String).sort().join(',')
        : '';
      return `${chatKey}|lg:${ledgerKey}|m:${modeKey}|pp:${presentPeersKey}|f:${anchorFloor}|sw:${anchorSwipeId}|l:${anchorText.length}|h:${fnv1aHash(anchorText)}`;
    };

    const applyOptionalNearFloorInnerMask = () => {
      if (settings.maskRecentInnerBlocks !== true) return;
      if (!Array.isArray(chat) || chat === ctx.chat) return;
      const { maskedChat, maskedCount } = maskInnerOnlyBlocksInChatCopy(chat, activeLedger, {
        keepRecentFloors: settings.keepRecentVisibleFloors ?? 16,
      });
      if (maskedCount > 0) {
        for (let i = 0; i < maskedChat.length; i++) {
          if (maskedChat[i] !== chat[i]) {
            chat[i] = maskedChat[i];
          }
        }
      }
    };

    const readCachedRecall = cacheKey => {
      const now = Date.now();
      if (lastRecallCache && lastRecallCache.key === cacheKey && now - lastRecallCache.cachedAt < RECALL_CACHE_TTL_MS) {
        return lastRecallCache.briefing;
      }
      try {
        const raw = globalThis?.sessionStorage?.getItem(RECALL_CACHE_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.key === cacheKey && now - Number(parsed.cachedAt || 0) < RECALL_CACHE_TTL_MS && parsed.briefing) {
            lastRecallCache = parsed;
            return parsed.briefing;
          }
        }
      } catch {
        // ignore storage access errors
      }
      return null;
    };

    const writeCachedRecall = (cacheKey, briefing) => {
      if (!briefing || briefing.aborted || briefing.timedOut) return;
      if (briefing.status && briefing.status !== 'ok') return;
      const entry = { key: cacheKey, briefing, cachedAt: Date.now() };
      lastRecallCache = entry;
      try {
        globalThis?.sessionStorage?.setItem(RECALL_CACHE_STORAGE_KEY, JSON.stringify(entry));
      } catch {
        // ignore quota/storage errors
      }
    };

    const recallCacheKey = buildRecallCacheKey();
    const cachedBriefing = readCachedRecall(recallCacheKey);

    // Fast 0ms pass for non-normal generation types (quiet / impersonate / swipe / regenerate / continue)
    // Skip injection on quiet / impersonate to avoid polluting third-party quiet prompts.
    // Preserves cached subagentBriefing so swipe / regenerate / retry after 503 never loses recalled memories!
    if (type && type !== 'normal') {
      if (type === 'quiet' || type === 'impersonate') {
        return;
      }
      const fastStaticOpts = getStaticCompileOptions(activeLedger);
      const fastPlan = computeLedgerContextPlan(activeLedger, {
        chatLength: activeChat.length,
        recentWindow: fastStaticOpts.recentWindow,
        autoHideArchivedFloors: settings.autoHideArchivedFloors === true,
        keepRecentVisibleFloors: settings.keepRecentVisibleFloors ?? 16,
      });
      const staticRes = getOrRefreshStaticPrefix(activeLedger, {
        ...fastStaticOpts,
        forceRefresh: fastPlan.needsStaticRefresh === true,
      });
      syncMode3Tools(ctx, activeLedger);
      const dynRes = compileDynamicInjection({
        ledger: activeLedger,
        latestUserText,
        currentChatLength: activeChat.length,
        mode: runtimeStatus.effectiveReadMode || settings.readMode,
        subagentBriefing: cachedBriefing || null,
        mvuMirror,
        chat: activeChat,
        options: {
          recentWindow: fastStaticOpts.recentWindow,
          userName: String(ctx?.name1 || '').trim(),
          dynamicMinFloor: fastPlan.dynamicMinFloor,
          enableRawFloorRecall: settings.rawFloorRecallEnabled !== false,
          enableConsistencyLinter: settings.consistencyLinterEnabled !== false,
          enableAntiSlop: settings.antiSlopEnabled !== false,
          enableVoiceAnchors: settings.voiceAnchorsEnabled !== false,
          rawRecallMaxFloors: settings.rawFloorRecallMaxFloors ?? 2,
          rawRecallMaxChars: settings.rawFloorRecallMaxChars ?? 18000,
          cleanerOptions: buildCleanerOptions(),
          nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
        },
      });
      injectPrompts(ctx, staticRes.snapshot.text, dynRes.text, settings.injectionDepth ?? 1);
      applyOptionalNearFloorInnerMask();
      if (cachedBriefing) {
        recordTrace({
          kind: 'subagent_cache_hit',
          type,
          itemsCount: Array.isArray(cachedBriefing?.items) ? cachedBriefing.items.length : 0,
        });
        diagLogger.log('turn', 'recall_cache_hit', { type, itemsCount: Array.isArray(cachedBriefing?.items) ? cachedBriefing.items.length : 0 });
      }
      return;
    }

    // Step 1: Sync waterline (respects skipLatestFloor setting)
    const { skipLatestFloor } = getArchiveOptions();
    const water = syncWaterlineWithChat(activeLedger, cleanedRows, { skipLatestFloor, chatLength: activeChat.length });
    runtimeStatus.dirtyFloors = water.dirtyFloors || [];
    runtimeStatus.pendingFloors = water.pendingFloors || [];
    if (water.dirtyFloors.length === 0) {
      runtimeStatus.dirtyBannerIgnored = false;
    }
    if (water.truncated) {
      abortAllInFlightWrites();
      activeLedger.sessionToken = generateShortUid('sess');
      clearRecallCache();
      runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
      await persistLedger(activeLedger, { immediate: true });
    }

    // Step 2: Schedule non-blocking async Observer if autoArchiveEnabled & pending >= archiveEveryNFloors
    maybeScheduleAutoArchive(ctx, activeChat, water);

    // Step 3: Resolve Mode 1 / 2 / 3 & sync native tools
    syncMode3Tools(ctx, activeLedger);
    const effectiveMode =
      settings.readMode === 'native_main_tools'
        ? runtimeStatus.effectiveReadMode
        : settings.readMode;
    runtimeStatus.effectiveReadMode = effectiveMode;

    // Step 4: Unified ContextPlan + Frozen Static Prefix (zero-gap coverage invariant)
    const staticOpts = getStaticCompileOptions(activeLedger);
    const contextPlan = computeLedgerContextPlan(activeLedger, {
      chatLength: activeChat.length,
      recentWindow: staticOpts.recentWindow,
      autoHideArchivedFloors: settings.autoHideArchivedFloors === true,
      keepRecentVisibleFloors: settings.keepRecentVisibleFloors ?? 16,
    });
    const { snapshot } = getOrRefreshStaticPrefix(activeLedger, {
      ...staticOpts,
      ...(contextPlan.needsStaticRefresh ? { forceRefresh: true } : {}),
    });

    // Step 5: Mode 2 Hybrid Subagent (+ optional Decision Router & Embedding Recall)
    // Reuses cached briefing on 503 retry for the identical user turn.
    let subagentBriefing = null;
    let recallReusedFromCache = false;
    const { decisionRouter, embeddingRecall, reranker } = buildEnhancementSlots();

    if (effectiveMode === 'hybrid_subagent') {
      if (cachedBriefing) {
        subagentBriefing = cachedBriefing;
        recallReusedFromCache = true;
        recordTrace({
          kind: 'subagent_cache_hit',
          type: type || 'normal',
          itemsCount: Array.isArray(cachedBriefing?.items) ? cachedBriefing.items.length : 0,
        });
        diagLogger.log('turn', 'recall_cache_hit', {
          type: type || 'normal',
          itemsCount: Array.isArray(cachedBriefing?.items) ? cachedBriefing.items.length : 0,
        });
      } else {
      try {
        let routerTriggered = false;
        const gateReasons = [];

        currentRecallController = new AbortController();
        if (decisionRouter.isEnabled() && settings.subagentGateMode === 'auto') {
          const routingRes = await decisionRouter.evaluateTurnRouting({
            signal: currentRecallController.signal,
            contextText: latestUserText,
            candidates: (activeLedger.threads || [])
              .filter(t => t.status === 'open' || t.status === 'armed')
              .slice(0, 8)
              .map(t => ({
                id: t.id,
                text: [
                  t.title || t.summary || t.context || '',
                  t.detail || '',
                  ...(Array.isArray(t.triggerCues) ? t.triggerCues : []),
                ]
                  .filter(Boolean)
                  .join(' | '),
              })),
          });
          recordTrace({
            kind: 'decision_router',
            triggerDeepRecall: Boolean(routingRes?.triggerDeepRecall),
            sceneChanged: Boolean(routingRes?.sceneChanged),
            fallback: Boolean(routingRes?.fallback),
          });
          if (routingRes?.triggerDeepRecall) {
            routerTriggered = true;
            gateReasons.push('decision_router_trigger');
          }
        }

        const detGate = shouldRunSubagent({
          ledger: activeLedger,
          latestUserText,
          recentMvuDeltas: mvuMirror?.recentDeltas,
          forceDeepRecall: routerTriggered,
          gateMode: settings.subagentGateMode,
          enableMvuGate: settings.subagentMvuGate !== false,
        });
        if (Array.isArray(detGate.reasons)) {
          gateReasons.push(...detGate.reasons);
        }

        const readApiCfg = getEffectiveApiConfig('read');
        if (detGate.trigger && isApiConfigured(readApiCfg)) {
          runtimeStatus.state = 'busy';
          runtimeStatus.label = '子代理查档中...';
          runtimeStatus.recallInFlight = true;
          emitStatusChange();

          if (!currentRecallController || currentRecallController.signal.aborted) {
            currentRecallController = new AbortController();
          }
          const subRes = await runMemorySubagent({
            ledger: activeLedger,
            chat: activeChat,
            latestUserText,
            apiConfig: readApiCfg,
            nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
            cleanerOptions: buildCleanerOptions(),
            mvuMirror,
            embeddingRecall,
            decisionRouter,
            reranker,
            maxTurns: Math.max(1, Math.min(3, Math.floor(Number(settings.subagentMaxTurns) || 2))),
            unarchivedMaxChars: Math.max(4000, Math.min(200000, Math.floor(Number(settings.subagentUnarchivedMaxChars) || 60000))),
            customSystemPrompt: settings.customPrompts?.subagent || '',
            signal: currentRecallController.signal,
          });
          currentRecallController = null;
          runtimeStatus.recallInFlight = false;

          subagentBriefing = subRes;
          writeCachedRecall(recallCacheKey, subRes);
          recordTrace({
            kind: 'subagent_recall',
            mode: effectiveMode,
            gateReasons,
            status: subRes?.status || 'ok',
            timedOut: Boolean(subRes?.timedOut),
            itemsCount: Array.isArray(subRes?.items) ? subRes.items.length : 0,
            degradedToSingleShot: Boolean(subRes?.degradedToSingleShot),
            aborted: Boolean(subRes?.aborted),
            steps: Array.isArray(subRes?.trace) ? subRes.trace : [],
          });
          const isDegradedSubRes =
            subRes?.status === 'timeout' ||
            subRes?.status === 'parse_error' ||
            subRes?.status === 'max_turns_exhausted';
          if (isDegradedSubRes) {
            const reasonMsg =
              subRes.status === 'timeout'
                ? '查档子代理超时未完成'
                : (subRes.status === 'parse_error' ? '查档子代理输出非合法 JSON' : '查档子代理耗尽最大轮次仍未输出最终 JSON');
            recordVisibleError({ slot: 'subagent', message: reasonMsg });
            if (settings.haltOnSubagentError !== false) {
              runtimeStatus.state = 'error';
              runtimeStatus.label = '查档失败已阻断正文';
              emitStatusChange();
              if (typeof abort === 'function') abort(true);
              return;
            }
          }
        }
      } catch (err) {
        currentRecallController = null;
        runtimeStatus.recallInFlight = false;
        const isStrictHalt =
          err?.code === 'STRICT_SLOT_HALT' ||
          String(err?.message || '').startsWith('STRICT_SLOT_HALT');
        if (isStrictHalt) {
          if (err.diagnostic && !visibleErrors.some(e => e.timestamp === err.diagnostic.timestamp && e.slot === err.diagnostic.slot)) {
            recordVisibleError(err.diagnostic);
          }
          runtimeStatus.state = 'error';
          runtimeStatus.label = '增强槽严格中断';
          emitStatusChange();
          if (typeof abort === 'function') {
            abort(true);
          }
          return;
        }
        recordTrace({
          kind: 'subagent_error',
          message: err?.message || String(err),
        });
        const isUserAbort = err?.name === 'AbortError' || err?.message === 'ABORTED_BY_USER';
        if (isUserAbort || isInterceptorStale()) {
          return;
        }
        recordVisibleError({
          slot: 'subagent',
          message: err?.message || String(err),
        });
        if (settings.haltOnSubagentError !== false) {
          runtimeStatus.state = 'error';
          runtimeStatus.label = '查档失败已阻断正文';
          emitStatusChange();
          if (typeof abort === 'function') {
            abort(true);
          }
          return;
        }
      }
      }
    }

    if (isInterceptorStale()) return;

    if (settings.autoHideArchivedFloors === true) {
      syncAutoHiddenFloors(ctx, activeLedger, { maxHideFloorOverride: contextPlan.maxHideFloor });
    }

    // Step 6: Compile Volatile @D1 Dynamic Injection & inject via setExtensionPrompt
    const dynamicRes = compileDynamicInjection({
      ledger: activeLedger,
      latestUserText,
      currentChatLength: activeChat.length,
      mode: effectiveMode,
      subagentBriefing,
      mvuMirror,
      chat: activeChat,
      options: {
        mutateHabitCooldown: true,
        userName: String(ctx?.name1 || '').trim(),
        recordRecalls: true,
        recentWindow: settings.recentWindow ?? 12,
        dynamicMinFloor: contextPlan.dynamicMinFloor,
        enableRawFloorRecall: settings.rawFloorRecallEnabled !== false,
        enableConsistencyLinter: settings.consistencyLinterEnabled !== false,
          enableAntiSlop: settings.antiSlopEnabled !== false,
        enableVoiceAnchors: settings.voiceAnchorsEnabled !== false,
        rawRecallMaxFloors: settings.rawFloorRecallMaxFloors ?? 2,
        rawRecallMaxChars: settings.rawFloorRecallMaxChars ?? 18000,
        cleanerOptions: buildCleanerOptions(),
        nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
      },
    });

    injectPrompts(ctx, snapshot.text, dynamicRes.text, settings.injectionDepth ?? 1);
    applyOptionalNearFloorInnerMask();

    lastCompiledSnapshot = {
      staticText: snapshot.text || '',
      dynamicText: dynamicRes.text || '',
      staticTokens: snapshot.tokenEstimate ?? snapshot.tokenCount ?? 0,
      dynamicTokens: dynamicRes.tokenEstimate ?? dynamicRes.tokenCount ?? 0,
      budgetTokens: staticOpts.budgetTokens,
      frozenAtFloor: snapshot.checkpointFloor ?? snapshot.frozenAtFloor ?? -1,
      reusedTurns: snapshot.reusedTurns || 0,
      effectiveReadMode: effectiveMode,
      compiledAt: Date.now(),
    };

    runtimeStatus.state = visibleErrors.length > 0 ? 'error' : 'idle';
    runtimeStatus.label = recallReusedFromCache
      ? `♻️ 复用查档 (${lastCompiledSnapshot.staticTokens + lastCompiledSnapshot.dynamicTokens}t)`
      : `就绪 (${lastCompiledSnapshot.staticTokens + lastCompiledSnapshot.dynamicTokens}t)`;
    diagLogger.log('turn', 'intercept_done', {
      type: type || 'normal',
      mode: effectiveMode,
      latencyMs: Date.now() - turnStartedAt,
      chatLen: activeChat.length,
      pendingCount: runtimeStatus.pendingFloors.length,
      dirtyCount: runtimeStatus.dirtyFloors.length,
      staticTokens: lastCompiledSnapshot.staticTokens,
      dynamicTokens: lastCompiledSnapshot.dynamicTokens,
      subagentRan: Boolean(subagentBriefing),
      subagentItems: Array.isArray(subagentBriefing?.items) ? subagentBriefing.items.length : 0,
      subagentSteps: Array.isArray(subagentBriefing?.trace) ? subagentBriefing.trace.length : 0,
      contextPlan: {
        needsStaticRefresh: contextPlan.needsStaticRefresh,
        refreshReasons: contextPlan.refreshReasons,
        effectiveCheckpointFloor: contextPlan.effectiveCheckpointFloor,
        staticObsCutoff: contextPlan.staticObsCutoff,
        maxHideFloor: contextPlan.maxHideFloor,
        dynamicMinFloor: contextPlan.dynamicMinFloor,
        uncoveredCount: contextPlan.uncoveredArchivedFloors.length,
      },
    });
    emitStatusChange();
  }

  async function runBackfill({ batchSize = 20 } = {}) {
    if (backfillRunning) {
      return { processedFloors: [], skippedBySafety: [], errors: ['回填任务已在运行中'] };
    }
    const ctx = getContext();
    if (!ctx || ctx.groupId || !activeLedger) return { processedFloors: [], skippedBySafety: [], errors: [] };
    const writeApiCfg = getEffectiveApiConfig('write');
    if (!isApiConfigured(writeApiCfg)) {
      return { processedFloors: [], skippedBySafety: [], errors: ['未配置副 API'] };
    }

    backfillPaused = false;
    backfillRunning = true;
    runtimeStatus.backfillPaused = false;
    runtimeStatus.backfillRunning = true;
    emitStatusChange();

    const expectedSessionToken = activeLedger.sessionToken;
    const expectedChatId = ctx.chatId;
    const ledgerRef = activeLedger;
    const chatSnapshot = Array.isArray(ctx.chat) ? ctx.chat.slice() : [];
    await autoClassifyNewBlocksFromChat(chatSnapshot, ledgerRef);
    const cleanedRows = cleanChatRange(chatSnapshot, 0, chatSnapshot.length - 1, buildCleanerOptions());
    const { skipLatestFloor } = getArchiveOptions();
    const water = syncWaterlineWithChat(ledgerRef, cleanedRows, { skipLatestFloor });
    const eligibleMax = getEligibleArchiveFloor(chatSnapshot.length, { skipLatestFloor });
    const allPending = (water.pendingFloors || []).filter(f => f <= eligibleMax);

    backfillProgress = { processed: 0, total: allPending.length };
    runtimeStatus.backfillProgress = { ...backfillProgress };
    emitStatusChange();

    const aggregated = { processedFloors: [], skippedBySafety: [], errors: [] };
    diagLogger.log('backfill', 'start', { pendingTotal: allPending.length, batchSize });
    const ctrl = new AbortController();
    inFlightWriteControllers.add(ctrl);
    const { decisionRouter, embeddingRecall } = buildEnhancementSlots();
    const settings = getSettings();
    const rawReflInterval = Number(settings.reflectorInterval);
    const reflectorInterval = Number.isFinite(rawReflInterval) ? rawReflInterval : 0;

    try {
      const worldInfoEntries = settings.observerWorldbookInit === true
        ? await collectBoundWorldbookEntries(ctx)
        : [];
      for (let i = 0; i < allPending.length; i += Math.max(1, batchSize)) {
        if (backfillPaused || ctrl.signal.aborted) break;
        if (ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken) break;

        const slice = allPending.slice(i, i + Math.max(1, batchSize));
        const mvuDeltasByFloor = computeMvuDeltasByFloor(chatSnapshot, slice, ledgerRef.mvuMirror?.recentDeltas);
        const res = await runObserverBatch({
          ledger: ledgerRef,
          chat: chatSnapshot,
          getLiveChat: () => {
            const live = getContext();
            return expectedChatId && live?.chatId !== expectedChatId ? null : live?.chat;
          },
          floors: slice,
          apiConfig: writeApiCfg,
          nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
          cleanerOptions: buildCleanerOptions(),
          mvuDeltasByFloor,
          decisionRouter,
          expectedSessionToken,
          isBackfill: true,
          batchSize: Math.max(10, slice.length),
          customSystemPrompt: settings.customPrompts?.observer || '',
          worldInfoEntries,
          progressClocksEnabled: settings.progressClocksEnabled === true,
          signal: ctrl.signal,
        });

        if (res.stale || ctrl.signal.aborted || ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken) {
          break;
        }

        aggregated.processedFloors.push(...res.processedFloors);
        aggregated.skippedBySafety.push(...res.skippedBySafety);
        aggregated.errors.push(...res.errors);
        if (Array.isArray(res?.errors) && res.errors.length > 0) {
          recordVisibleError({
            slot: 'observer',
            message: `第 ${res.errors[0].floor} 楼补档失败：${res.errors[0].message}`,
          });
        }
        backfillProgress.processed += slice.length;
        runtimeStatus.backfillProgress = { ...backfillProgress };

        await runPostObserverMaintenance({
          ledger: ledgerRef,
          processedCount: res.processedFloors.length,
          settings,
          decisionRouter,
          expectedSessionToken,
          signal: ctrl.signal,
          reflectorIntervalOverride: reflectorInterval,
        });

        if (
          res.processedFloors.length > 0 &&
          embeddingRecall.isEnabled() &&
          !ctrl.signal.aborted &&
          ledgerRef === activeLedger &&
          ledgerRef.sessionToken === expectedSessionToken
        ) {
          await syncEmbeddingIndex(ledgerRef, embeddingRecall, { isBackfill: true, signal: ctrl.signal });
        }

        await persistLedger(ledgerRef, { immediate: false });
        emitStatusChange();
      }
    } finally {
      inFlightWriteControllers.delete(ctrl);
      backfillRunning = false;
      runtimeStatus.backfillRunning = false;
      if (ledgerRef === activeLedger && ledgerRef.sessionToken === expectedSessionToken) {
        const liveCtx = getContext();
        const liveChat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : chatSnapshot;
        const postCleaned = cleanChatRange(liveChat, 0, liveChat.length - 1, buildCleanerOptions());
        const postWater = syncWaterlineWithChat(ledgerRef, postCleaned, { skipLatestFloor: getArchiveOptions().skipLatestFloor });
        runtimeStatus.pendingFloors = postWater.pendingFloors || [];
        runtimeStatus.dirtyFloors = postWater.dirtyFloors || [];
      }
      emitStatusChange();
    }

    if (
      aggregated.processedFloors.length > 0 &&
      ledgerRef === activeLedger &&
      ledgerRef.sessionToken === expectedSessionToken &&
      (!expectedChatId || getContext()?.chatId === expectedChatId)
    ) {
      ledgerRef.staticPrefixSnapshot = null;
      if (getSettings().autoHideArchivedFloors === true) {
        syncAutoHiddenFloors(getContext(), ledgerRef);
      }
      await persistLedger(ledgerRef, { immediate: true });
    }
    diagLogger.log('backfill', 'finish', {
      processedCount: aggregated.processedFloors.length,
      skippedBySafetyCount: aggregated.skippedBySafety.length,
      errorsCount: aggregated.errors.length,
    }, { level: aggregated.errors.length > 0 ? 'warn' : 'info' });
    return aggregated;
  }

  function pauseBackfill() {
    backfillPaused = true;
    runtimeStatus.backfillPaused = true;
    for (const ctrl of Array.from(inFlightWriteControllers)) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    inFlightWriteControllers.clear();
    emitStatusChange();
  }

  function resumeBackfill() {
    backfillPaused = false;
    runtimeStatus.backfillPaused = false;
    emitStatusChange();
  }

  async function triggerTruncateRefill(floor, { resetLocked = false } = {}) {
    if (!activeLedger) return null;
    // Abort any in-flight write/reflection jobs and rotate sessionToken before truncating
    for (const ctrl of Array.from(inFlightWriteControllers)) {
      try { ctrl.abort(); } catch {}
    }
    inFlightWriteControllers.clear();
    activeLedger.sessionToken = generateShortUid('sess');
    const cutoff = Math.max(0, Math.floor(Number(floor) || 0));
    const res = truncateFromFloor(activeLedger, cutoff, { mode: 'refill', resetLocked: Boolean(resetLocked) });
    activeLedger.staticPrefixSnapshot = null;
    clearRecallCache();
    runtimeStatus.dirtyFloors = runtimeStatus.dirtyFloors.filter(f => f < cutoff);
    const ctx = getContext();
    if (ctx && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
      const cleaned = cleanChatRange(ctx.chat, 0, ctx.chat.length - 1, buildCleanerOptions());
      const water = syncWaterlineWithChat(activeLedger, cleaned, { skipLatestFloor: getArchiveOptions().skipLatestFloor });
      runtimeStatus.pendingFloors = water.pendingFloors || [];
      runtimeStatus.dirtyFloors = water.dirtyFloors || [];
    } else {
      runtimeStatus.pendingFloors = [];
    }
    await persistLedger(activeLedger, { immediate: true });
    emitStatusChange();
    return res;
  }

  async function undoLastDeleteTruncate() {
    if (!activeLedger) return false;
    const ok = restoreLastDeleteUndo(activeLedger);
    runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
    if (ok) {
      clearRecallCache();
      await persistLedger(activeLedger, { immediate: true });
    }
    emitStatusChange();
    return ok;
  }

  async function syncDynamicWorldbookNow({ bindToChat = true } = {}) {
    const ctx = getContext();
    if (!ctx || ctx.groupId || !activeLedger) {
      return { synced: false, reason: 'no_active_ledger' };
    }
    const charObj = ctx?.characters?.[ctx?.characterId];
    const charName = charObj?.name || ctx?.name2 || '角色';
    const userName = String(ctx?.name1 || '').trim() || '主角';
    const res = await syncDynamicWorldbookToHost({
      ctx,
      ledger: activeLedger,
      charName,
      userName,
      fetchImpl,
      bindToChat,
    });
    if (res?.synced) {
      recordTrace({
        kind: 'dynamic_worldbook_sync',
        bookName: res.bookName,
        entryCount: res.entryCount,
        peerEntryCount: res.peerEntryCount,
        bound: res.bound,
      });
    }
    return res;
  }

  async function refreshStaticPrefix() {
    const ctx = getContext();
    if (!activeLedger) return null;
    const staticOpts = { ...getStaticCompileOptions(activeLedger), forceRefresh: true };
    const { snapshot } = getOrRefreshStaticPrefix(activeLedger, staticOpts);
    lastCompiledSnapshot = {
      ...lastCompiledSnapshot,
      staticText: snapshot.text || '',
      staticTokens: snapshot.tokenEstimate ?? snapshot.tokenCount ?? 0,
      budgetTokens: staticOpts.budgetTokens,
      frozenAtFloor: snapshot.checkpointFloor ?? snapshot.frozenAtFloor ?? -1,
      reusedTurns: snapshot.reusedTurns || 0,
      compiledAt: Date.now(),
    };
    if (ctx && !ctx.groupId) {
      injectPrompts(ctx, snapshot.text, lastCompiledSnapshot.dynamicText, getSettings().injectionDepth ?? 1);
      await persistLedger(activeLedger, { immediate: false, skipAutoRefresh: true });
    }
    emitStatusChange();
    return snapshot;
  }

  async function runCardSchemaBootstrap({ userRequest = '' } = {}) {
    const ctx = getContext();
    const charObj = ctx?.characters?.[ctx?.characterId] || {
      name: ctx?.name2 || '角色',
      description: '',
    };
    const worldInfoEntries = await collectBoundWorldbookEntries(ctx);
    const mvuResult =
      (activeLedger && ctx ? await refreshMvuMirror(ctx, activeLedger) : null) ||
      (ctx ? await detectMVUEnvironment({ chat: ctx.chat, chatMetadata: ctx.chatMetadata, worldInfoEntries }) : null);
    try {
      const proposal = await proposeCardSchemas({
        characterCard: charObj,
        worldInfoEntries,
        mvuResult,
        existingPeers: activeLedger?.peers || null,
        existingTables: Object.values(activeLedger?.customTables || {}).map(t => t?.schema).filter(Boolean),
        userRequest,
        maxWorldbookChars: 300000,
        customSystemPrompt: getSettings().customPrompts?.schemaBootstrap || '',
        apiConfig: getEffectiveApiConfig('write'),
      });
      return proposal;
    } catch (err) {
      recordVisibleError({
        slot: 'schema_bootstrap',
        message: err?.message || String(err),
      });
      throw err;
    }
  }

  async function inferMissingRelations() {
    const ctx = getContext();
    if (!activeLedger) return { added: 0 };
    const ledgerRef = activeLedger;
    const expectedSessionToken = ledgerRef.sessionToken;
    const ctrl = new AbortController();
    inFlightWriteControllers.add(ctrl);
    const charObj = ctx?.characters?.[ctx?.characterId] || { name: ctx?.name2 || '角色', description: '' };
    const worldInfoEntries = await collectBoundWorldbookEntries(ctx);
    try {
      const { relations } = await inferPeerRelations({
        ledger: ledgerRef,
        characterCard: charObj,
        worldInfoEntries,
        customSystemPrompt: getSettings().customPrompts?.relationInfer || '',
        apiConfig: getEffectiveApiConfig('write'),
        signal: ctrl.signal,
      });
      if (ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken || ctrl.signal.aborted) {
        return { added: 0, stale: true };
      }
      const before = (ledgerRef.relations || []).length;
      applySchemaProposal(ledgerRef, { tables: [], initialSeeds: { relations } }, { mode: 'append' });
      const aliasesAdded = syncWorldbookAliasesToPeers(ledgerRef, worldInfoEntries);
      const after = (ledgerRef.relations || []).length;
      await persistLedger(ledgerRef, { immediate: true });
      emitStatusChange();
      return { added: Math.max(0, after - before), total: after, aliasesAdded };
    } catch (err) {
      recordVisibleError({
        slot: 'relation_infer',
        message: err?.message || String(err),
      });
      throw err;
    } finally {
      inFlightWriteControllers.delete(ctrl);
    }
  }

  async function seedTableInitialRows(tableId) {
    const ctx = getContext();
    if (!activeLedger) return { added: 0, total: 0 };
    const ledgerRef = activeLedger;
    const expectedSessionToken = ledgerRef.sessionToken;
    const ctrl = new AbortController();
    inFlightWriteControllers.add(ctrl);
    const charObj = ctx?.characters?.[ctx?.characterId] || { name: ctx?.name2 || '角色', description: '' };
    const worldInfoEntries = await collectBoundWorldbookEntries(ctx);
    try {
      const res = await seedCustomTableRows({
        ledger: ledgerRef,
        tableId,
        characterCard: charObj,
        worldInfoEntries,
        customSystemPrompt: getSettings().customPrompts?.tableSeed || '',
        apiConfig: getEffectiveApiConfig('write'),
        signal: ctrl.signal,
      });
      if (ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken || ctrl.signal.aborted) {
        return { added: 0, total: 0, stale: true };
      }
      await persistLedger(ledgerRef, { immediate: true });
      emitStatusChange();
      return res;
    } catch (err) {
      recordVisibleError({
        slot: 'table_seed',
        category: 'error',
        message: err?.message || String(err),
      });
      throw err;
    } finally {
      inFlightWriteControllers.delete(ctrl);
    }
  }

  async function confirmSchemaProposal(proposal, options = {}) {
    if (!activeLedger) {
      activeLedger = createEmptyLedger({ boundChatId: getContext()?.chatId || '' });
    }
    const res = applySchemaProposal(activeLedger, proposal, options);
    activeLedger.staticPrefixSnapshot = null;
    await persistLedger(activeLedger, { immediate: true });
    emitStatusChange();
    return res;
  }

  function getOneClickRecommendation() {
    const ctx = getContext();
    const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
    const tableCount = Object.keys(activeLedger?.customTables || {}).length;
    const pendingCount = runtimeStatus.pendingFloors?.length || 0;
    const archivedFloor = activeLedger?.lastArchivedFloor ?? -1;
    const hasStaticSnapshot = Boolean(activeLedger?.staticPrefixSnapshot);
    const abnormalPending = isPendingBacklogAbnormal(pendingCount);
    // 1 floor (opening greeting only) = New Card; multi-floor = Old Card
    if (chatLen <= 1) {
      if (tableCount > 0 && (archivedFloor >= 0 || hasStaticSnapshot)) {
        return { recommended: 'ready', chatLen, pendingCount, tableCount, archivedFloor, abnormalPending };
      }
      return { recommended: 'new', chatLen, pendingCount, tableCount, archivedFloor, abnormalPending };
    }
    if (archivedFloor < 0 || tableCount === 0 || abnormalPending) {
      return { recommended: 'takeover', chatLen, pendingCount, tableCount, archivedFloor, abnormalPending };
    }
    return { recommended: 'ready', chatLen, pendingCount, tableCount, archivedFloor, abnormalPending };
  }

  async function autoClassifyNewBlocksFromChat(chatRows, ledgerRef, { signal = null } = {}) {
    if (!ledgerRef || !Array.isArray(chatRows) || chatRows.length === 0) return [];
    const sampleTexts = chatRows
      .slice(-20)
      .map(m => String(m?.mes ?? (Array.isArray(m?.swipes) ? m.swipes[m.swipe_id ?? 0] : '') ?? ''))
      .filter(Boolean);
    if (sampleTexts.length === 0) return ledgerRef.blockRules || [];
    const scanned = scanMarkupBlocks(sampleTexts);
    if (scanned.length === 0) return ledgerRef.blockRules || [];
    const existingKeys = new Set((ledgerRef.blockRules || []).map(r => r?.key).filter(Boolean));
    const unseen = scanned.filter(b => !existingKeys.has(b.key));
    if (unseen.length === 0) return ledgerRef.blockRules || [];
    const apiCfg = getEffectiveApiConfig('write');
    const nextRules = await classifyScannedBlocks({
      scannedBlocks: unseen,
      existingRules: ledgerRef.blockRules || [],
      apiConfig: isApiConfigured(apiCfg) ? apiCfg : null,
      signal,
    });
    ledgerRef.blockRules = nextRules;
    ledgerRef.updatedAt = Date.now();
    return nextRules;
  }

  async function runOneClickSetup({ mode = 'auto', batchSize = 20, onProgress = null } = {}) {
    if (runtimeStatus.oneClickRunning || backfillRunning) {
      return { ok: false, error: '已有初始化或补档任务在运行中，请稍候。' };
    }
    const ctx = getContext();
    if (!ctx || ctx.groupId) {
      return { ok: false, error: '当前处于群聊休眠模式或无活跃聊天，仅支持单卡对话。' };
    }
    if (!activeLedger) {
      await onChatChanged();
    }
    if (!activeLedger) {
      return { ok: false, error: '未检测到活跃账本，请先打开一个角色对话。' };
    }
    if (!isApiConfigured(getEffectiveApiConfig('write'))) {
      return { ok: false, error: '尚未配置副 API（模型槽 1），请先在下方「模型路由与密钥配置」填入地址、密钥与模型。' };
    }

    const rec = getOneClickRecommendation();
    const effectiveMode = (mode === 'new' || mode === 'takeover')
      ? mode
      : (rec.recommended === 'takeover' ? 'takeover' : 'new');
    const totalSteps = effectiveMode === 'takeover' ? 6 : 5;
    const ledgerRef = activeLedger;
    const expectedSessionToken = ledgerRef.sessionToken;
    const expectedChatId = ctx.chatId;
    const isStale = () =>
      ledgerRef !== activeLedger ||
      ledgerRef.sessionToken !== expectedSessionToken ||
      (expectedChatId && getContext()?.chatId !== expectedChatId);

    const report = (current, label) => {
      runtimeStatus.oneClickProgress = { current, total: totalSteps };
      runtimeStatus.oneClickStep = label;
      emitStatusChange();
      try {
        onProgress?.({ current, total: totalSteps, label, mode: effectiveMode });
      } catch {
        // ignore UI progress callback errors
      }
    };

    const result = {
      ok: true,
      mode: effectiveMode,
      createdTables: 0,
      seededTables: 0,
      seededRows: 0,
      processedFloors: 0,
      addedRelations: 0,
      staticTokens: 0,
      worldbookSynced: false,
      warnings: [],
      summary: '',
    };

    runtimeStatus.oneClickRunning = true;
    emitStatusChange();

    try {
      // Step 1: Activate runtime switches & sync waterline
      report(1, '开启自动记账与快照刷新开关...');
      updateSettings({
        enabled: true,
        autoArchiveEnabled: true,
        autoRefreshStaticPrefix: true,
      });
      await syncWaterlineNow();
      if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };
      try {
        await autoClassifyNewBlocksFromChat(Array.isArray(ctx.chat) ? ctx.chat : [], ledgerRef);
      } catch {
        // Non-fatal: block classification failure never blocks setup
      }
      if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };

      // Step 2: Bootstrap card schemas & initial seeds if missing
      const existingTables = Object.keys(ledgerRef.customTables || {});
      const existingPeers = Object.values(ledgerRef.peers || {}).filter(p => p && p.status !== 'merged');
      if (existingTables.length === 0 || existingPeers.length === 0) {
        report(2, '正在读卡与世界书，自动建表并建立初始人物档案...');
        try {
          const proposal = await runCardSchemaBootstrap({ userRequest: '' });
          if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };
          const beforeTbl = Object.keys(ledgerRef.customTables || {}).length;
          await confirmSchemaProposal(proposal, { mode: 'append' });
          const afterTbl = Object.keys(ledgerRef.customTables || {}).length;
          result.createdTables = Math.max(0, afterTbl - beforeTbl);
        } catch (err) {
          result.warnings.push(`自动建表跳过：${err?.message || err}`);
        }
      } else {
        report(2, `已检测到 ${existingTables.length} 张表与 ${existingPeers.length} 位人物，跳过重复建表...`);
      }
      if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };

      // Step 3: Seed initial rows for any empty custom tables
      const emptyTableIds = Object.entries(ledgerRef.customTables || {})
        .filter(([, tbl]) => tbl?.schema && (!Array.isArray(tbl.rows) || tbl.rows.length === 0))
        .map(([tid]) => tid);
      if (emptyTableIds.length > 0) {
        for (let i = 0; i < emptyTableIds.length; i++) {
          if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };
          const tid = emptyTableIds[i];
          const tName = ledgerRef.customTables?.[tid]?.schema?.name || tid;
          report(3, `正在补齐空表初始行 (${i + 1}/${emptyTableIds.length})：${tName}...`);
          try {
            const seedRes = await seedTableInitialRows(tid);
            if (seedRes && !seedRes.stale && (seedRes.added || 0) > 0) {
              result.seededTables += 1;
              result.seededRows += seedRes.added;
            }
          } catch (err) {
            result.warnings.push(`补齐「${tName}」初始行失败：${err?.message || err}`);
          }
        }
      } else {
        report(3, '所有自定义表已有初始数据，跳过补行...');
      }
      if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };

      // Step 4: Backfill pending historical floors
      await syncWaterlineNow();
      const pendingNow = runtimeStatus.pendingFloors?.length || 0;
      if (pendingNow > 0) {
        report(4, `正在补填历史楼层（待归档 ${pendingNow} 楼）...`);
        const bfRes = await runBackfill({ batchSize });
        result.processedFloors = bfRes?.processedFloors?.length || 0;
        if (Array.isArray(bfRes?.errors) && bfRes.errors.length > 0) {
          result.warnings.push(`部分楼层补档出错（${bfRes.errors.length} 条）`);
        }
      } else {
        report(4, '暂无待补填的历史楼层...');
      }
      if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };

      // Step 5: Infer missing peer relations when sparse (both new card & takeover)
      {
        const activePeers = Object.values(ledgerRef.peers || {}).filter(p => p && p.status !== 'merged');
        const relCount = (ledgerRef.relations || []).length;
        const stepIdx = effectiveMode === 'takeover' ? 5 : 4;
        if (activePeers.length >= 2 && relCount < Math.max(1, activePeers.length - 1)) {
          report(stepIdx, '正在读世界书补全人物关系连线...');
          try {
            const relRes = await inferMissingRelations();
            result.addedRelations = relRes?.added || 0;
          } catch (err) {
            result.warnings.push(`关系连线补全跳过：${err?.message || err}`);
          }
        } else if (effectiveMode === 'takeover') {
          report(5, `关系网已有 ${relCount} 条连线，跳过补全...`);
        }
        if (isStale()) return { ok: false, stale: true, error: '聊天已切换，一键流程已取消。' };
      }

      // Final Step: Refresh static prefix & optional dynamic worldbook sync
      report(totalSteps, '正在编译静态宽前缀快照并注入酒馆...');
      const snap = await refreshStaticPrefix();
      result.staticTokens = snap?.tokenEstimate ?? snap?.tokenCount ?? 0;

      const parts = [];
      if (result.createdTables > 0) parts.push(`新建 ${result.createdTables} 张表`);
      if (result.seededRows > 0) parts.push(`补齐 ${result.seededRows} 行初始数据`);
      if (result.processedFloors > 0) parts.push(`归档 ${result.processedFloors} 楼`);
      if (result.addedRelations > 0) parts.push(`补全 ${result.addedRelations} 条关系`);
      parts.push(`静态快照 ${result.staticTokens}t 已注入`);
      if (result.worldbookSynced) parts.push('动态世界书已同步');
      const prefix = effectiveMode === 'takeover' ? '✅ 旧卡接管完成' : '✅ 新卡初始化完成';
      result.summary = `${prefix}（${parts.join(' · ')}）。现在直接正常聊天即可，后续每轮自动记账与召回。${result.warnings.length ? ` ⚠️ 提示：${result.warnings.join('；')}` : ''}`;
      diagLogger.log('oneclick', 'finish', {
        mode: effectiveMode,
        createdTables: result.createdTables,
        seededRows: result.seededRows,
        processedFloors: result.processedFloors,
        addedRelations: result.addedRelations,
        staticTokens: result.staticTokens,
        warnings: result.warnings,
      }, { level: result.warnings.length > 0 ? 'warn' : 'info' });
      return result;
    } finally {
      runtimeStatus.oneClickRunning = false;
      runtimeStatus.oneClickStep = '';
      runtimeStatus.oneClickProgress = { current: 0, total: 0 };
      emitStatusChange();
    }
  }

  function detectSelfExtensionInfo() {
    try {
      const urlPath = decodeURIComponent(new URL(import.meta.url).pathname || '');
      const thirdPartyMatch = urlPath.match(/\/scripts\/extensions\/third-party\/([^/]+)\//i);
      if (thirdPartyMatch?.[1]) {
        return { extensionName: thirdPartyMatch[1], global: false };
      }
      const genericMatch = urlPath.match(/\/([^/]+)\/index\.js$/i);
      if (genericMatch?.[1] && genericMatch[1] !== 'third-party' && genericMatch[1] !== 'extensions') {
        const isDirectGlobal = /\/scripts\/extensions\/[^/]+\/index\.js$/i.test(urlPath);
        return { extensionName: genericMatch[1], global: isDirectGlobal };
      }
    } catch {
      // ignore URL parsing errors in non-browser tests
    }
    return { extensionName: 'st-fox-folio', global: false };
  }

  let cachedDiscoveredExtInfo = null;
  async function resolveSelfExtensionInfo(doFetch, getHeaders) {
    if (cachedDiscoveredExtInfo) return cachedDiscoveredExtInfo;
    const guessed = detectSelfExtensionInfo();
    try {
      const resp = await doFetch('/api/extensions/discover', {
        method: 'GET',
        headers: getHeaders,
      });
      if (resp?.ok) {
        const list = await resp.json();
        if (Array.isArray(list)) {
          const folder = guessed.extensionName;
          const folderLower = folder.toLowerCase();
          const match = list.find(item => {
            const n = String(item?.name || '');
            const nl = n.toLowerCase();
            return nl === `third-party/${folderLower}` || nl === folderLower || nl.endsWith(`/${folderLower}`);
          });
          if (match) {
            const shortName = String(match.name || folder).replace(/^third-party\//i, '');
            cachedDiscoveredExtInfo = {
              extensionName: shortName,
              global: match.type === 'global',
              type: String(match.type || ''),
              discovered: true,
            };
            diagLogger.log('update', 'discover_ok', cachedDiscoveredExtInfo);
            return cachedDiscoveredExtInfo;
          }
          diagLogger.log('update', 'discover_miss', { folder, listCount: list.length });
          return { ...guessed, discovered: false, reason: 'not_in_discover_list' };
        }
      } else {
        diagLogger.log('update', 'discover_http_err', { status: resp?.status || 0 });
      }
    } catch (err) {
      diagLogger.log('update', 'discover_err', { message: err?.message || String(err) });
    }
    return { ...guessed, discovered: false, reason: 'discover_failed' };
  }

  async function checkForPluginUpdate({ force = false, throttleMs = 30 * 60 * 1000 } = {}) {
    if (runtimeStatus.updateChecking) {
      return runtimeStatus.updateInfo || { ok: false, error: '正在检查更新中...' };
    }
    const LAST_CHECK_KEY = 'arc_ledger_v2_last_update_check';
    if (!force) {
      try {
        const last = Number(localStorage.getItem(LAST_CHECK_KEY) || 0);
        if (last > 0 && Date.now() - last < throttleMs) {
          return runtimeStatus.updateInfo || {
            ok: true,
            skipped: true,
            throttled: true,
            hasUpdate: false,
            isUpToDate: true,
          };
        }
      } catch {
        // ignore storage errors
      }
    }
    const ctx = getContext();
    const doFetch = fetchImpl || globalThis?.fetch;
    if (typeof doFetch !== 'function') {
      return { ok: false, error: '当前环境不支持网络请求' };
    }
    const baseHeaders = typeof ctx?.getRequestHeaders === 'function'
      ? { ...ctx.getRequestHeaders() }
      : {};
    const headers = { ...baseHeaders, 'Content-Type': 'application/json' };
    let extInfo = await resolveSelfExtensionInfo(doFetch, baseHeaders);
    if (!extInfo.discovered && force) {
      await new Promise(r => setTimeout(r, 300));
      extInfo = await resolveSelfExtensionInfo(doFetch, baseHeaders);
    }
    if (!extInfo.discovered) {
      if (!force) {
        return { ok: false, skipped: true, hasUpdate: false, isUpToDate: true, extensionName: extInfo.extensionName };
      }
      const info = {
        ok: false,
        checkedAt: Date.now(),
        hasUpdate: false,
        isUpToDate: true,
        extensionName: extInfo.extensionName,
        error: extInfo.reason === 'discover_failed'
          ? '暂未能连接酒馆扩展列表（后端可能仍在启动，请稍后重试）'
          : `未在酒馆扩展列表中找到 ${extInfo.extensionName}`,
      };
      runtimeStatus.updateInfo = info;
      return info;
    }

    runtimeStatus.updateChecking = true;
    emitStatusChange();
    try {
      const resp = await doFetch('/api/extensions/version', {
        method: 'POST',
        headers,
        body: JSON.stringify({ extensionName: extInfo.extensionName, global: extInfo.global }),
      });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        const info = {
          ok: false,
          checkedAt: Date.now(),
          hasUpdate: false,
          isUpToDate: true,
          extensionName: extInfo.extensionName,
          error: `HTTP ${resp.status}${txt ? `: ${txt.slice(0, 120)}` : ''}`,
        };
        runtimeStatus.updateInfo = info;
        return info;
      }
      const data = await resp.json();
      const isUpToDate = data?.isUpToDate !== false;
      const info = {
        ok: true,
        checkedAt: Date.now(),
        isUpToDate,
        hasUpdate: !isUpToDate,
        justUpdated: false,
        currentCommitHash: String(data?.currentCommitHash || ''),
        currentBranchName: String(data?.currentBranchName || 'main'),
        remoteUrl: String(data?.remoteUrl || ''),
        extensionName: extInfo.extensionName,
        error: null,
      };
      runtimeStatus.updateInfo = info;
      try {
        localStorage.setItem(LAST_CHECK_KEY, String(info.checkedAt));
      } catch {
        // ignore
      }
      if (info.hasUpdate && getSettings().autoInstallUpdate === true) {
        await installPluginUpdate();
      }
      return runtimeStatus.updateInfo;
    } catch (err) {
      const info = {
        ok: false,
        checkedAt: Date.now(),
        hasUpdate: false,
        isUpToDate: true,
        extensionName: extInfo.extensionName,
        error: err?.message || String(err),
      };
      runtimeStatus.updateInfo = info;
      return info;
    } finally {
      runtimeStatus.updateChecking = false;
      emitStatusChange();
    }
  }

  async function installPluginUpdate() {
    if (runtimeStatus.updateInstalling) {
      return { ok: false, error: '正在拉取更新中，请稍候...' };
    }
    const ctx = getContext();
    const doFetch = fetchImpl || globalThis?.fetch;
    if (typeof doFetch !== 'function') {
      return { ok: false, error: '当前环境不支持网络请求' };
    }
    const baseHeaders = typeof ctx?.getRequestHeaders === 'function'
      ? { ...ctx.getRequestHeaders() }
      : {};
    const headers = { ...baseHeaders, 'Content-Type': 'application/json' };
    const extInfo = await resolveSelfExtensionInfo(doFetch, baseHeaders);
    if (!extInfo.discovered) {
      return { ok: false, error: '未能在酒馆扩展列表中定位本插件，请稍后重试或直接在酒馆扩展管理中更新' };
    }

    runtimeStatus.updateInstalling = true;
    emitStatusChange();
    try {
      const resp = await doFetch('/api/extensions/update', {
        method: 'POST',
        headers,
        body: JSON.stringify({ extensionName: extInfo.extensionName, global: extInfo.global }),
      });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        const errMsg = `更新失败 (HTTP ${resp.status})${txt ? `: ${txt.slice(0, 140)}` : ''}`;
        runtimeStatus.updateInfo = {
          ...(runtimeStatus.updateInfo || {}),
          ok: false,
          error: errMsg,
        };
        return { ok: false, error: errMsg };
      }
      const data = await resp.json().catch(() => ({}));
      const shortHash = String(data?.shortCommitHash || data?.currentCommitHash || '').slice(0, 7);
      const alreadyLatest = data?.isUpToDate === true;
      runtimeStatus.updateInfo = {
        ...(runtimeStatus.updateInfo || {}),
        ok: true,
        checkedAt: Date.now(),
        isUpToDate: true,
        hasUpdate: false,
        justUpdated: !alreadyLatest,
        currentCommitHash: shortHash || runtimeStatus.updateInfo?.currentCommitHash || '',
        extensionName: extInfo.extensionName,
        error: null,
      };
      return {
        ok: true,
        updated: !alreadyLatest,
        shortCommitHash: shortHash,
        message: alreadyLatest
          ? '当前已是最新版本，无需更新。'
          : `✅ 已拉取最新更新${shortHash ? ` (${shortHash})` : ''}，刷新酒馆页面即可生效！`,
      };
    } catch (err) {
      const errMsg = `更新请求出错：${err?.message || err}`;
      runtimeStatus.updateInfo = {
        ...(runtimeStatus.updateInfo || {}),
        ok: false,
        error: errMsg,
      };
      return { ok: false, error: errMsg };
    } finally {
      runtimeStatus.updateInstalling = false;
      emitStatusChange();
    }
  }

  function abortCurrentRecall() {
    if (currentRecallController) {
      try {
        currentRecallController.abort();
      } catch {
        // ignore
      }
      currentRecallController = null;
      runtimeStatus.recallInFlight = false;
      emitStatusChange();
      return true;
    }
    return false;
  }

  async function resolveConflict(choice = 'local') {
    if (!runtimeStatus.conflictState) return false;
    const chosen = choice === 'remote' ? runtimeStatus.conflictState.remoteLedger : runtimeStatus.conflictState.localLedger;
    if (!chosen) return false;
    activeLedger = cloneObj(chosen);
    activeLedger.sessionToken = generateShortUid('sess');
    activeLedger.updatedAt = Date.now();
    runtimeStatus.conflictState = null;
    clearRecallCache();
    await persistLedger(activeLedger, { immediate: true });
    emitStatusChange();
    return true;
  }

  async function purgeLegacyMetadata() {
    const ctx = getContext();
    if (!ctx?.chatMetadata) return false;
    const purged = storage.purgeLegacyM0Metadata(ctx.chatMetadata);
    if (purged) {
      if (typeof ctx.saveMetadata === 'function') await ctx.saveMetadata();
      else ctx.saveMetadataDebounced?.();
    }
    return purged;
  }

  async function runManualReflector({ onlyTouchedPeers = true } = {}) {
    if (getSettings().reflectorEnabled === false) {
      return { ran: false, disabled: true, error: '周期反思已关闭（可在「1. 控制台与配置」重新开启）' };
    }
    const ctx = getContext();
    if (!ctx || ctx.groupId || !activeLedger) return { ran: false, error: '无活跃账本' };
    const reflectApiCfg = getEffectiveApiConfig('reflect');
    if (!isApiConfigured(reflectApiCfg)) return { ran: false, error: '未配置反思模型 API' };
    const { decisionRouter } = buildEnhancementSlots();
    const ledgerRef = activeLedger;
    const expectedSessionToken = ledgerRef.sessionToken;
    const ctrl = new AbortController();
    inFlightWriteControllers.add(ctrl);
    try {
      const res = await runDialecticReflector({
        ledger: ledgerRef,
        currentFloor: Math.max(0, ledgerRef.lastArchivedFloor ?? 0),
        apiConfig: reflectApiCfg,
        epochApiConfig: getEffectiveApiConfig('epoch'),
        enableEpochCompaction: getSettings().epochCompactionEnabled !== false,
        decisionRouter,
        staticBudgetTokens: getStaticCompileOptions(ledgerRef).budgetTokens,
        expectedSessionToken,
        onlyTouchedPeers,
        billingMode: getSettings().reflectorBillingMode === 'request' ? 'request' : 'token',
        useSalienceGate: false,
        customSystemPrompt: getSettings().customPrompts?.reflector || '',
        customEpochPrompt: getSettings().customPrompts?.epochCompactor || '',
        signal: ctrl.signal,
      });
      if (Array.isArray(res?.errors) && res.errors.length > 0) {
        const firstErr = res.errors[0];
        recordVisibleError({
          slot: 'reflector',
          message: `反思异常 (${firstErr?.peerId || 'peer'}): ${firstErr?.message || String(firstErr)}`,
        });
      }
      if (res?.ran && ledgerRef === activeLedger && ledgerRef.sessionToken === expectedSessionToken && !ctrl.signal.aborted) {
        ledgerRef.lastReflectorFloor = ledgerRef.lastArchivedFloor;
        ledgerRef.staticPrefixSnapshot = null;
        await persistLedger(ledgerRef, { immediate: true });
        emitStatusChange();
      }
      return res;
    } catch (err) {
      if (
        err?.name !== 'AbortError' &&
        err?.message !== 'ABORTED_BY_USER' &&
        err?.message !== 'RACE_GUARD_ABORTED'
      ) {
        recordVisibleError({
          slot: 'reflector',
          message: err?.message || String(err),
        });
      }
      throw err;
    } finally {
      inFlightWriteControllers.delete(ctrl);
    }
  }

  async function runManualEpochCompaction({ dormancyThreshold = 40 } = {}) {
    const ctx = getContext();
    if (!ctx || ctx.groupId || !activeLedger) return { ran: false, error: '无活跃账本' };
    const epochApiCfg = getEffectiveApiConfig('epoch');
    if (!isApiConfigured(epochApiCfg)) return { ran: false, error: '未配置宏观压缩模型 API' };
    const ledgerRef = activeLedger;
    const expectedSessionToken = ledgerRef.sessionToken;
    const ctrl = new AbortController();
    inFlightWriteControllers.add(ctrl);
    try {
      const res = await runStandaloneEpochCompaction({
        ledger: ledgerRef,
        currentFloor: Math.max(0, ledgerRef.lastArchivedFloor ?? 0),
        apiConfig: epochApiCfg,
        staticBudgetTokens: getStaticCompileOptions(ledgerRef).budgetTokens,
        expectedSessionToken,
        customEpochPrompt: getSettings().customPrompts?.epochCompactor || '',
        dormancyThreshold,
        signal: ctrl.signal,
      });
      if (
        (res?.ran || (res?.promotedPeers?.length > 0) || (res?.dormantPeers?.length > 0)) &&
        ledgerRef === activeLedger &&
        ledgerRef.sessionToken === expectedSessionToken &&
        !ctrl.signal.aborted
      ) {
        await persistLedger(ledgerRef, { immediate: true });
        emitStatusChange();
      }
      return res;
    } catch (err) {
      if (
        err?.name !== 'AbortError' &&
        err?.message !== 'ABORTED_BY_USER' &&
        err?.message !== 'RACE_GUARD_ABORTED'
      ) {
        recordVisibleError({
          slot: 'epoch_compactor',
          message: err?.message || String(err),
        });
      }
      throw err;
    } finally {
      inFlightWriteControllers.delete(ctrl);
    }
  }

  async function testSlotConnection(slot = 'main') {
    const settings = getSettings();
    if (slot === 'decision_router') {
      const { decisionRouter } = buildEnhancementSlots();
      return decisionRouter.testConnection();
    }
    if (slot === 'embedding_recall') {
      const { embeddingRecall } = buildEnhancementSlots();
      return embeddingRecall.testConnection();
    }
    if (slot === 'reranker') {
      const { reranker } = buildEnhancementSlots();
      const t0 = Date.now();
      const res = await reranker.testConnection();
      return { ...res, latencyMs: Date.now() - t0 };
    }
    const kind = slot === 'epoch' ? 'epoch' : (slot === 'reflector' ? 'reflect' : (slot === 'observer' ? 'write' : 'read'));
    const cfg = getEffectiveApiConfig(kind);
    const t0 = Date.now();
    try {
      await callSecondaryLLM({
        role: 'retriever',
        systemPrompt: 'Reply with {"ok":true}',
        userPrompt: 'ping',
        apiConfig: { ...cfg, maxTokens: 32, maxRetries: 0 },
      });
      return { ok: true, latencyMs: Date.now() - t0 };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: err?.message || String(err) };
    }
  }

  async function fetchSlotModels(slot = 'main') {
    const settings = getSettings();
    let cfg = settings.apiConfig;
    if (slot === 'observer' && !settings.observerApiConfig?.useSameAsMain) cfg = settings.observerApiConfig;
    if (slot === 'reflector' && settings.reflectorApiConfig?.useSameAsObserver === false) cfg = settings.reflectorApiConfig;
    if (slot === 'epoch' && settings.epochApiConfig?.useSameAsReflector === false) cfg = settings.epochApiConfig;
    if (slot === 'decision_router') cfg = settings.decisionRouterConfig;
    if (slot === 'embedding_recall') cfg = settings.embeddingRecallConfig;
    if (slot === 'reranker') cfg = settings.rerankerConfig;
    try {
      const subType = slot === 'embedding_recall' ? 'embedding' : (slot === 'reranker' ? 'reranker' : '');
      const models = await fetchAvailableModels({
        baseUrl: cfg?.baseUrl,
        apiKey: cfg?.apiKey,
        provider: cfg?.provider,
        subType,
        fetchImpl,
      });
      if (
        slot === 'decision_router' &&
        (cfg?.provider === 'gemini' || /generativelanguage\.googleapis\.com/i.test(String(cfg?.baseUrl || '')))
      ) {
        const merged = Array.isArray(models) ? models.filter(m => m !== 'gemini-decision-1') : [];
        return ['gemini-decision-1', ...merged];
      }
      return models;
    } catch (err) {
      const msg = err?.message || String(err);
      if (/Failed to fetch|NetworkError|CORS|TypeError/i.test(msg)) {
        throw new Error(`${msg}（疑似浏览器 CORS 跨域拦截：建议通道改选「复用酒馆 Connection Profile」走酒馆后端免跨域，或手动输入模型名）`);
      }
      throw err;
    }
  }

  async function runHostSelfCheck() {
    const ctx = getContext();
    const checks = [];
    checks.push(`1. setExtensionPrompt 注入接口: ${typeof ctx?.setExtensionPrompt === 'function' ? '✅ 可用' : '⚠️ 缺失'}`);
    checks.push(`2. ConnectionManagerRequestService: ${ctx?.ConnectionManagerRequestService ? '✅ 可用' : 'ℹ️ 未启用（可使用独立直连）'}`);
    checks.push(`3. 原生 Function Calling (Mode 3): ${typeof ctx?.isToolCallingSupported === 'function' && ctx.isToolCallingSupported() && typeof ctx?.registerFunctionTool === 'function' ? '✅ 支持' : '⚠️ 当前未开启（将自动回退 Mode 2/1）'}`);
    const wbEntries = ctx ? await collectBoundWorldbookEntries(ctx) : [];
    const mvu = ctx ? await detectMVUEnvironment({ chat: ctx.chat, chatMetadata: ctx.chatMetadata, worldInfoEntries: wbEntries, characterCard: ctx.characters?.[ctx.characterId] || null }) : { detected: false };
    const topDomains = mvu.statData && typeof mvu.statData === 'object' ? Object.keys(mvu.statData).slice(0, 8).join(', ') : '';
    checks.push(`4. MVU 环境检测: ${mvu.detected ? `✅ 检测到 (${mvu.source}${topDomains ? ` · 顶层域: ${topDomains}` : ''})` : 'ℹ️ 未检测到（纯账本模式）'}`);
    const t0 = Date.now();
    let storageOk = false;
    try {
      if (activeLedger && ctx && !ctx.groupId) {
        await persistLedger(activeLedger, { immediate: false });
        storageOk = true;
      }
    } catch {
      storageOk = false;
    }
    checks.push(`5. v2 双写存储耗时: ${storageOk ? `✅ ${Date.now() - t0}ms` : 'ℹ️ 未写入（可能处于休眠或无活跃账本）'}`);
    return checks.join('\n');
  }

  function getActiveLedger() {
    return activeLedger;
  }

  function getRuntimeStatus() {
    return {
      ...runtimeStatus,
      dirtyFloors: [...runtimeStatus.dirtyFloors],
      pendingFloors: [...runtimeStatus.pendingFloors],
      backfillProgress: { ...runtimeStatus.backfillProgress },
    };
  }

  function getTraceLog() {
    return [...traceLog];
  }

  function getVisibleErrors() {
    return [...visibleErrors];
  }

  function clearVisibleErrors() {
    visibleErrors.length = 0;
    runtimeStatus.lastErrorSummary = null;
    if (runtimeStatus.state === 'error') {
      runtimeStatus.state = 'idle';
      runtimeStatus.label = '就绪';
    }
    emitStatusChange();
  }

  function dismissDirtyBanner() {
    runtimeStatus.dirtyBannerIgnored = true;
    emitStatusChange();
  }

  function getLastCompiledSnapshot() {
    return { ...lastCompiledSnapshot };
  }

  async function syncWaterlineNow() {
    const ctx = getContext();
    if (!ctx || ctx.groupId || !activeLedger || !Array.isArray(ctx.chat)) {
      return null;
    }
    await ensureNativeRegex();
    const cleaned = cleanChatRange(ctx.chat, 0, ctx.chat.length - 1, buildCleanerOptions());
    const water = syncWaterlineWithChat(activeLedger, cleaned, { skipLatestFloor: getArchiveOptions().skipLatestFloor, chatLength: ctx.chat.length });
    runtimeStatus.dirtyFloors = water.dirtyFloors || [];
    runtimeStatus.pendingFloors = water.pendingFloors || [];
    if (runtimeStatus.dirtyFloors.length === 0) {
      runtimeStatus.dirtyBannerIgnored = false;
    }
    runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
    if (water.truncated) {
      abortAllInFlightWrites();
      activeLedger.sessionToken = generateShortUid('sess');
      clearRecallCache();
      await persistLedger(activeLedger, { immediate: true });
    }
    emitStatusChange();
    return water;
  }

  async function onMessageReceived() {
    const ctx = getContext();
    const settings = getSettings();
    if (!settings.enabled || !ctx || ctx.groupId || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
      return null;
    }
    if (!activeLedger || (ctx.chatId && ctx.chatId !== activeChatId)) {
      await onChatChanged();
      if (runtimeStatus.sleeping || !activeLedger) return null;
    }
    await refreshMvuMirror(ctx, activeLedger);
    const latestMsg = ctx.chat[ctx.chat.length - 1];
    if (latestMsg && !latestMsg.is_user && settings.consistencyLinterEnabled !== false) {
      const rawReply = String(latestMsg.mes ?? (Array.isArray(latestMsg.swipes) ? latestMsg.swipes[latestMsg.swipe_id ?? 0] : '') ?? '');
      const driftAlerts = lintGeneratedReply({ ledger: activeLedger, replyText: rawReply, currentFloor: ctx.chat.length - 1 });
      runtimeStatus.postDriftAlerts = driftAlerts;
      if (driftAlerts.length > 0) {
        diagLogger.log('turn', 'post_generation_drift_alert', { floor: ctx.chat.length - 1, alerts: driftAlerts.map(a => a.message) }, { level: 'warn' });
      }
    } else {
      runtimeStatus.postDriftAlerts = [];
    }
    const water = await syncWaterlineNow();
    if (!water) return null;
    maybeScheduleAutoArchive(ctx, ctx.chat, water);
    return water;
  }

  async function refreshMvuNow() {
    const ctx = getContext();
    if (!ctx || !activeLedger) return null;
    const mirror = await refreshMvuMirror(ctx, activeLedger);
    emitStatusChange();
    return mirror;
  }

  function subscribeStatus(fn) {
    statusListeners.add(fn);
    return () => statusListeners.delete(fn);
  }

  return {
    getSettings,
    updateSettings,
    getEffectiveApiConfig,
    getActiveLedger,
    getRuntimeStatus,
    getTraceLog,
    getVisibleErrors,
    clearVisibleErrors,
    dismissDirtyBanner,
    dismissPostDriftAlerts: () => { runtimeStatus.postDriftAlerts = []; emitStatusChange(); },
    scanAndClassifyBlocks: async () => {
      const ctx = getContext();
      if (!activeLedger || !ctx || !Array.isArray(ctx.chat)) return { ok: false, rules: [], error: '当前无活跃对话' };
      const sampleTexts = ctx.chat.slice(-20).map(m => String(m?.mes ?? (Array.isArray(m?.swipes) ? m.swipes[m.swipe_id ?? 0] : '') ?? '')).filter(Boolean);
      const scanned = scanMarkupBlocks(sampleTexts);
      const apiCfg = getEffectiveApiConfig('write');
      const nextRules = await classifyScannedBlocks({
        scannedBlocks: scanned,
        existingRules: activeLedger.blockRules || [],
        apiConfig: isApiConfigured(apiCfg) ? apiCfg : null,
      });
      activeLedger.blockRules = nextRules;
      activeLedger.staticPrefixSnapshot = null;
      activeLedger.updatedAt = Date.now();
      await persistLedger(activeLedger, { immediate: true });
      emitStatusChange();
      return { ok: true, scannedCount: scanned.length, rules: nextRules };
    },
    updateBlockRule: async (key, role) => {
      if (!activeLedger || !key) return { ok: false };
      activeLedger.blockRules = mergeBlockRules(activeLedger.blockRules || [], [{ key, role, fromUser: true }]);
      activeLedger.staticPrefixSnapshot = null;
      activeLedger.updatedAt = Date.now();
      await persistLedger(activeLedger, { immediate: true });
      emitStatusChange();
      return { ok: true, rules: activeLedger.blockRules };
    },
    deleteBlockRule: async (key) => {
      if (!activeLedger || !key) return { ok: false };
      activeLedger.blockRules = (activeLedger.blockRules || []).filter(r => r && r.key !== key);
      activeLedger.staticPrefixSnapshot = null;
      activeLedger.updatedAt = Date.now();
      await persistLedger(activeLedger, { immediate: true });
      emitStatusChange();
      return { ok: true, rules: activeLedger.blockRules };
    },
    getLastCompiledSnapshot,
    onChatChanged,
    onGenerateInterceptor,
    onMessageReceived,
    syncWaterlineNow,
    refreshMvuNow,
    runBackfill,
    runManualReflector,
    runManualEpochCompaction,
    clearEmbeddingIndex: async () => {
      if (!activeLedger) return { ok: false, cleared: 0, error: '当前无活跃账本' };
      const prevIdx = activeLedger.embeddingIndex && typeof activeLedger.embeddingIndex === 'object'
        ? activeLedger.embeddingIndex
        : {};
      const cleared = Object.keys(prevIdx).filter(k => k !== '_meta').length;
      activeLedger.embeddingIndex = {};
      activeLedger.updatedAt = Date.now();
      await persistLedger(activeLedger, { immediate: true, skipAutoRefresh: true });
      emitStatusChange();
      return { ok: true, cleared };
    },
    rebuildEmbeddingIndex: async ({ force = false, configOverride = null } = {}) => {
      const ledgerRef = activeLedger;
      if (!ledgerRef) return { ok: false, indexed: 0, total: 0, error: '当前无活跃账本' };
      const expectedSessionToken = ledgerRef.sessionToken;
      const settings = getSettings();
      const embCfg = { ...(settings.embeddingRecallConfig || {}), ...(configOverride && typeof configOverride === 'object' ? configOverride : {}), enabled: true };
      if (!isApiConfigured(embCfg)) {
        return { ok: false, indexed: 0, total: 0, error: '请先填写 Embedding 接口地址与密钥' };
      }
      const records = collectEmbeddingIndexRecords(ledgerRef);
      if (records.length === 0) {
        return { ok: true, indexed: 0, total: 0, model: embCfg.model || '', dim: null };
      }
      const ctrl = new AbortController();
      inFlightWriteControllers.add(ctrl);
      try {
        const embeddingRecall = createEmbeddingRecall(embCfg, {
          fetchImpl,
          onError: diag => recordVisibleError(diag),
        });
        const existingStore = force ? {} : (ledgerRef.embeddingIndex || {});
        const nextStore = await embeddingRecall.indexRecords(records, {
          existingStore,
          isBackfill: true,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken) {
          return { ok: false, aborted: true, indexed: 0, total: records.length, error: '会话已切换或任务已中止' };
        }
        if (nextStore?.fallback) {
          const msg = nextStore?.error?.message || '向量提取失败';
          return { ok: false, indexed: 0, total: records.length, error: msg };
        }
        if (nextStore && typeof nextStore === 'object') {
          ledgerRef.embeddingIndex = nextStore;
          ledgerRef.updatedAt = Date.now();
          await persistLedger(ledgerRef, { immediate: true, skipAutoRefresh: true });
          emitStatusChange();
        }
        const indexed = Object.keys(nextStore || {}).filter(k => k !== '_meta').length;
        return {
          ok: true,
          indexed,
          total: records.length,
          model: nextStore?._meta?.model || embCfg.model || '',
          dim: nextStore?._meta?.dim || null,
        };
      } finally {
        inFlightWriteControllers.delete(ctrl);
      }
    },
    runKnotCleanup: async ({ onProgress } = {}) => {
      const ledgerRef = activeLedger;
      if (!ledgerRef) return { ok: false, error: '当前无活跃账本' };
      const expectedSessionToken = ledgerRef.sessionToken;
      const apiCfg = [getEffectiveApiConfig('reflect'), getEffectiveApiConfig('write'), getEffectiveApiConfig('read')]
        .find(cfg => isApiConfigured(cfg));
      if (!apiCfg) return { ok: false, error: '请先配置至少一个可用的模型 API' };
      const ctrl = new AbortController();
      inFlightWriteControllers.add(ctrl);
      try {
        const res = await runKnotCleanupBatch({ ledger: ledgerRef, apiConfig: apiCfg, expectedSessionToken, signal: ctrl.signal, onProgress });
        if (ctrl.signal.aborted || ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken) {
          return { ok: false, aborted: true, error: '会话已切换或任务已中止' };
        }
        if (res.resolved > 0 || res.merged > 0 || res.dropped > 0) {
          ledgerRef.staticPrefixSnapshot = null;
          ledgerRef.updatedAt = Date.now();
          await persistLedger(ledgerRef);
        }
        return res;
      } finally {
        inFlightWriteControllers.delete(ctrl);
      }
    },
    pauseBackfill,
    resumeBackfill,
    triggerTruncateRefill,
    undoLastDeleteTruncate,
    refreshStaticPrefix,
    syncDynamicWorldbookNow,
    runCardSchemaBootstrap,
    inferMissingRelations,
    seedTableInitialRows,
    confirmSchemaProposal,
    getOneClickRecommendation,
    runOneClickSetup,
    syncAutoHiddenFloors: () => syncAutoHiddenFloors(getContext(), activeLedger),
    unhideAllAutoHiddenFloors,
    getAutoHiddenFloorCount,
    isPendingBacklogAbnormal,
    detectSelfExtensionInfo,
    checkForPluginUpdate,
    installPluginUpdate,
    logDiagnostic: (cat, ev, data, opts) => diagLogger.log(cat, ev, data, opts),
    getDiagnosticEvents: (limit = null) => diagLogger.getEvents(limit),
    getDebugLlmExchanges: () => diagLogger.getLlmExchanges(),
    previewRegexClean: (sampleText, overrideOpts = {}) => {
      const opts = { ...buildCleanerOptions(), ...(overrideOpts || {}) };
      const res = cleanFloorText(String(sampleText || ''), opts);
      return {
        text: res.text,
        strippedTags: res.strippedTags,
        usedNativeRegex: res.usedNativeRegex,
        borrowedCount: Array.isArray(opts.hostStripScripts) ? opts.hostStripScripts.length : 0,
      };
    },
    getBorrowedHostStripRulesCount: () => collectSafeHostStripScripts(getContext()).length,
    getApiPresets: () => {
      const list = getSettings()?.apiPresets;
      return Array.isArray(list) ? list : [];
    },
    saveApiPreset: (input = {}) => {
      const name = String(input?.name || '').trim();
      if (!name) return { ok: false, error: '请输入方案名称' };
      const cur = Array.isArray(getSettings()?.apiPresets) ? getSettings().apiPresets.slice() : [];
      const existingIdx = cur.findIndex(p =>
        (input.id && p.id === input.id) ||
        (p.name && p.name.toLowerCase() === name.toLowerCase()),
      );
      const existing = existingIdx >= 0 ? cur[existingIdx] : null;
      const preset = {
        id: existing?.id || `ap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        channel: input.channel === 'profile' ? 'profile' : 'direct',
        baseUrl: String(input.baseUrl || '').trim(),
        apiKey: String(input.apiKey || '').trim(),
        model: String(input.model || '').trim(),
        profileId: String(input.profileId || '').trim(),
        provider: String(input.provider || 'auto').trim() || 'auto',
        stream: Boolean(input.stream),
        updatedAt: Date.now(),
      };
      if (existingIdx >= 0) cur[existingIdx] = preset;
      else cur.push(preset);
      updateSettings({ apiPresets: cur });
      return { ok: true, preset, updated: existingIdx >= 0 };
    },
    deleteApiPreset: (id) => {
      const targetId = String(id || '').trim();
      if (!targetId) return { ok: false, deleted: false };
      const cur = Array.isArray(getSettings()?.apiPresets) ? getSettings().apiPresets : [];
      const next = cur.filter(p => p && p.id !== targetId);
      if (next.length === cur.length) return { ok: false, deleted: false };
      updateSettings({ apiPresets: next });
      return { ok: true, deleted: true };
    },
    cleanActiveLedgerLeakedTags: async (overrideOpts = {}) => {
      if (!activeLedger) return { ok: false, cleanedFields: 0, error: '当前无活跃账本' };
      const opts = { ...buildCleanerOptions(), ...(overrideOpts || {}) };
      let cleanedFields = 0;
      const cleanOne = (obj, key) => {
        if (!obj || typeof obj[key] !== 'string' || !obj[key].trim()) return;
        const cleaned = stripLeakedMarkupTags(obj[key], opts);
        if (cleaned !== obj[key]) {
          obj[key] = cleaned;
          cleanedFields++;
        }
      };
      for (const obs of activeLedger.observations || []) {
        if (!obs) continue;
        cleanOne(obs, 'fact');
        if (Array.isArray(obs.verifiedQuotes)) {
          for (const q of obs.verifiedQuotes) cleanOne(q, 'text');
        }
      }
      for (const p of Object.values(activeLedger.peers || {})) {
        if (!p) continue;
        cleanOne(p, 'summary');
        cleanOne(p, 'appearance');
        cleanOne(p, 'currentMindset');
        if (Array.isArray(p.voiceSamples)) {
          for (const v of p.voiceSamples) cleanOne(v, 'text');
        }
      }
      for (const ep of activeLedger.epochs || []) cleanOne(ep, 'summary');
      for (const th of activeLedger.threads || []) cleanOne(th, 'detail');
      if (cleanedFields > 0) {
        activeLedger.staticPrefixSnapshot = null;
        activeLedger.updatedAt = Date.now();
        await persistLedger(activeLedger);
      }
      return { ok: true, cleanedFields };
    },
    clearDiagnosticLog: () => diagLogger.clear(),
    exportDiagnosticBundle: ({ buildId = '' } = {}) => diagLogger.buildExportBundle({
      buildId,
      settings: getSettings(),
      runtimeStatus: getRuntimeStatus(),
      compiledSnapshot: lastCompiledSnapshot,
      ledger: activeLedger,
      traceLog: getTraceLog(),
      visibleErrors: getVisibleErrors(),
    }),
    exportFullLedger: ({ buildId = '' } = {}) => {
      if (!activeLedger) return null;
      const clone = JSON.parse(JSON.stringify(activeLedger));
      delete clone.embeddingIndex;
      delete clone.undoBuffer;
      return {
        schema: 'foxfolio-ledger-export-v1',
        exportedAt: new Date().toISOString(),
        buildId,
        note: 'Full readable ledger snapshot (embeddingIndex vectors & undoBuffer omitted for readability/size).',
        ledger: clone,
      };
    },
    importFullLedger: async (rawPayload) => {
      try {
        const parsed = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
        const candidate = parsed?.ledger && typeof parsed.ledger === 'object' ? parsed.ledger : parsed;
        if (!candidate || typeof candidate !== 'object' || (!Array.isArray(candidate.observations) && !candidate.peers)) {
          return { ok: false, error: '无效的账本 JSON 结构（缺少 observations 或 peers）' };
        }
        const imported = JSON.parse(JSON.stringify(candidate));
        if (activeLedger?.ledgerId) imported.ledgerId = activeLedger.ledgerId;
        if (activeLedger?.boundChatId) imported.boundChatId = activeLedger.boundChatId;
        abortAllInFlightWrites();
        imported.sessionToken = generateShortUid('sess');
        imported.staticPrefixSnapshot = null;
        imported.updatedAt = Date.now();
        const report = diagnoseAndRepairLedger(imported);
        activeLedger = imported;
        clearRecallCache();
        await persistLedger(activeLedger, { immediate: true });
        await refreshStaticPrefix();
        emitStatusChange();
        return {
          ok: true,
          report,
          obsCount: Array.isArray(activeLedger.observations) ? activeLedger.observations.length : 0,
          peerCount: Object.keys(activeLedger.peers || {}).length,
        };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },
    runLedgerHealthRepair: async () => {
      if (!activeLedger) return { ok: false, error: '当前无活跃账本' };
      const report = diagnoseAndRepairLedger(activeLedger);
      if ((report.repairedCount || 0) > 0) {
        activeLedger.staticPrefixSnapshot = null;
        activeLedger.updatedAt = Date.now();
        await persistLedger(activeLedger, { immediate: true });
        await refreshStaticPrefix();
      }
      emitStatusChange();
      return { ok: true, report };
    },
    abortCurrentRecall,
    resolveConflict,
    purgeLegacyMetadata,
    saveActiveLedger: (opts = {}) => { if (activeLedger && opts?.skipStaticInvalidation !== true) { activeLedger.staticPrefixSnapshot = null; activeLedger.updatedAt = Date.now(); } return persistLedger(activeLedger, opts); },
    testSlotConnection,
    fetchSlotModels,
    runHostSelfCheck,
    subscribeStatus,
    storageAdapter: storage,
  };
}

/* ========================================================================== *
 * Browser-only SillyTavern Host Mounting & Modular UI Bootstrap (src/ui/*)   *
 * Strictly guarded so Node.js tests import `index.js` cleanly with zero DOM. *
 * ========================================================================== */

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const controller = createArcLedgerController();
  window.__arcLedgerController = controller;

  window.arcLedgerGenerateInterceptor = async function (chat, contextSize, abort, type) {
    return controller.onGenerateInterceptor(chat, contextSize, abort, type);
  };

  const UI_BUILD_ID = '20261228-v3-7';
  const PLUGIN_ASSET_FILES = [
    'manifest.json',
    'index.js',
    'style.css',
    'assets/ui-mascot-orb.jpg',
    'assets/ui-banner-ivory.jpg',
    'assets/ui-banner-midnight.jpg',
    'assets/ui-banner-sakura.jpg',
    'assets/theme-ink-bamboo.jpg',
    'assets/theme-cyber-nebula.jpg',
    'src/anti-slop.ts',
    'src/block-classifier.ts',
    'src/compiler.ts',
    'src/consistency-linter.ts',
    'src/context-plan.ts',
    'src/decision-router.ts',
    'src/diag-logger.ts',
    'src/embedding-recall.ts',
    'src/fold-engine.ts',
    'src/ledger-store.ts',
    'src/llm-agents.ts',
    'src/local-search.ts',
    'src/message-key.ts',
    'src/mvu-bridge.ts',
    'src/native-tools-bridge.ts',
    'src/read-tools.ts',
    'src/regex-cleaner.ts',
    'src/relation-graph.ts',
    'src/reranker.ts',
    'src/schema-bootstrap.ts',
    'src/storage-adapter.ts',
    'src/subagent-runner.ts',
    'src/voice-corpus.ts',
    'src/worldbook-sync.ts',
    'src/write-agents.ts',
    'src/ui/dialog-kit.js',
    'src/ui/floating-orb.js',
    'src/ui/modals-api.js',
    'src/ui/modals-tools.js',
    'src/ui/tab-hub.js',
    'src/ui/tab-memory.js',
    'src/ui/tab-peers.js',
    'src/ui/tab-world.js',
    'src/ui/themes.js',
    'src/ui/workbench.js',
  ];

  function getExtensionRootUrl() {
    try {
      return String(import.meta.url || '').replace(/\/(?:dist\/[^/?#]+|src\/[^?#]+|index\.js)(?:[?#].*)?$/, '/');
    } catch {
      return './';
    }
  }

  async function refreshPluginHttpCache() {
    if (typeof fetch !== 'function') return;
    const base = getExtensionRootUrl();
    const coreFiles = ['manifest.json', 'dist/index.js', 'style.css'];
    await Promise.allSettled(
      coreFiles.map(rel => fetch(new URL(rel, base).href, { cache: 'reload' })),
    );
  }

  async function hardReloadAfterUpdate() {
    await refreshPluginHttpCache();
    // Gentle native reload: do NOT wipe global TauriTavern CacheStorage or rewrite URL query params
    // (rewriting window.location with ?_foxf_r=... drops active chat restoration in TauriTavern).
    window.location?.reload?.();
  }

  async function detectAndHealStaleBundle() {
    if (typeof fetch !== 'function') return;
    try {
      const curUrl = new URL(window.location.href);
      if (curUrl.searchParams.has('_foxf_r')) {
        curUrl.searchParams.delete('_foxf_r');
        window.history?.replaceState?.(null, '', curUrl.pathname + curUrl.search + curUrl.hash);
      }
    } catch {
      // ignore
    }
    try {
      const manifestUrl = new URL('manifest.json', getExtensionRootUrl()).href;
      const resp = await fetch(manifestUrl, { cache: 'no-store' });
      if (!resp.ok) return;
      const diskManifest = await resp.json();
      const diskBuild = String(diskManifest?.build || '').trim();
      if (!diskBuild || diskBuild === UI_BUILD_ID) return;
      const HEAL_KEY = 'arc_ledger_v2_healed_build';
      try {
        if (sessionStorage.getItem(HEAL_KEY) === diskBuild) return;
        sessionStorage.setItem(HEAL_KEY, diskBuild);
      } catch {
        // ignore storage errors
      }
      await hardReloadAfterUpdate();
    } catch {
      // non-fatal
    }
  }

  function ensureFreshStylesheet() {
    try {
      const base = String(import.meta.url || '').replace(/\/(?:dist\/[^/?#]+|src\/[^?#]+|index\.js)(?:[?#].*)?$/, '/');
      const freshHref = new URL(`style.css?v=${UI_BUILD_ID}`, base || import.meta.url).href;
      const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
      const existing = links.find(
        l => /\/style\.css(\?|$)/i.test(l.getAttribute('href') || '')
          && (l.href || '').startsWith(new URL('./', import.meta.url).href),
      );
      if (existing) {
        if (!existing.href.includes(`v=${UI_BUILD_ID}`)) existing.href = freshHref;
      } else {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = freshHref;
        document.head.appendChild(link);
      }
    } catch {
      // ignore in non-browser contexts
    }
  }

  function bindHostEvents() {
    const ctx = globalThis?.SillyTavern?.getContext?.();
    if (!ctx?.eventSource || !ctx?.event_types) return;
    const ev = ctx.event_types;
    if (ev.CHAT_CHANGED) {
      ctx.eventSource.on(ev.CHAT_CHANGED, () => { void controller.onChatChanged(); });
    }
    if (ev.GENERATION_STOPPED) {
      ctx.eventSource.on(ev.GENERATION_STOPPED, () => { controller.abortCurrentRecall(); });
    }
    for (const evtName of [ev.MESSAGE_SWIPED, ev.MESSAGE_DELETED, ev.MESSAGE_EDITED]) {
      if (evtName) {
        ctx.eventSource.on(evtName, () => { void controller.syncWaterlineNow(); });
      }
    }
    if (ev.MESSAGE_RECEIVED) {
      ctx.eventSource.on(ev.MESSAGE_RECEIVED, (_msgId, type) => {
        if (type === 'first_message' || type === 'quiet' || type === 'impersonate') return;
        void controller.onMessageReceived();
      });
    }
  }

  function bindGlobalDiagnosticErrorCapture() {
    const isFoxFolioSource = str => /st-fox-folio|st-arc-ledger|arc-ledger|foxfolio/i.test(String(str || ''));
    window.addEventListener('error', ev => {
      const src = `${ev?.filename || ''} ${ev?.error?.stack || ''} ${ev?.message || ''}`;
      if (!isFoxFolioSource(src)) return;
      controller.logDiagnostic('runtime', 'window_error', {
        message: ev?.message || '',
        filename: ev?.filename || '',
        lineno: ev?.lineno || 0,
        colno: ev?.colno || 0,
        stack: String(ev?.error?.stack || '').slice(0, 400),
      }, { level: 'error' });
    });
    window.addEventListener('unhandledrejection', ev => {
      const reason = ev?.reason;
      const src = `${reason?.stack || ''} ${reason?.message || String(reason || '')}`;
      if (!isFoxFolioSource(src)) return;
      controller.logDiagnostic('runtime', 'unhandled_rejection', {
        message: reason?.message || String(reason || ''),
        stack: String(reason?.stack || '').slice(0, 400),
      }, { level: 'error' });
    });
  }

  let hostEntries = null;
  const openWorkbench = (opts = {}) => openWorkbenchModal({
    controller,
    buildId: UI_BUILD_ID,
    hardReloadAfterUpdate,
    onEntriesChanged: () => hostEntries?.syncEntryPointVisibility?.(),
    ...opts,
  });
  window.__openArcLedgerWorkbench = openWorkbench;

  const bootstrapBrowser = () => {
    void detectAndHealStaleBundle();
    ensureFreshStylesheet();
    applyUiTheme(getCurrentUiThemeId(controller));
    bindGlobalDiagnosticErrorCapture();
    controller.logDiagnostic('sys', 'boot', {
      buildId: UI_BUILD_ID,
      ext: controller.detectSelfExtensionInfo(),
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    });
    hostEntries = mountHostUiEntries({
      controller,
      buildId: UI_BUILD_ID,
      hardReloadAfterUpdate,
      openWorkbench,
    });
    bindHostEvents();
    void controller.onChatChanged();
    if (controller.getSettings().autoCheckUpdate !== false) {
      setTimeout(() => {
        void controller.checkForPluginUpdate({ force: false }).catch(() => {});
      }, 2500);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapBrowser, { once: true });
  } else {
    bootstrapBrowser();
  }
}
