/**
 * ArcLedger v2 SillyTavern Native Third-Party Extension Entry
 *
 * Pure Vanilla ES Module (zero build step, zero npm dependencies).
 * Direct drop-in to SillyTavern `scripts/extensions/third-party/st-arc-ledger/`.
 * All browser DOM code is guarded so `createArcLedgerController` imports cleanly in Node.js tests.
 */

import { cleanChatRange, loadNativeRegexEngine, stripLeakedMarkupTags } from './src/regex-cleaner.js';
import { createDiagnosticLogger } from './src/diag-logger.js';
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
import { generateShortUid } from './src/message-key.js';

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
    autoSyncDynamicWorldbook: false,
    showFloatingOrb: true,
    showWandMenuEntry: true,
    autoCheckUpdate: true,
    autoInstallUpdate: false,
    debugLlmCapture: false,
    uiTheme: 'ivory_jade',
    requestTimeoutSec: 600,
    useNativeRegex: true,
    customRegexPatterns: [],
    mvuDedup: true,
    rawFloorRecallEnabled: true,
    rawFloorRecallMaxFloors: 2,
    rawFloorRecallMaxChars: 18000,
    consistencyLinterEnabled: true,
    voiceAnchorsEnabled: true,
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
    return {
      useNativeRegex: Boolean(settings.useNativeRegex),
      nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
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
      recentWindow: Number(settings.recentWindow) || 12,
      mvuDedup,
      mvuMirror: mvuDedup ? (ledger?.mvuMirror || null) : null,
      progressClocksEnabled: settings.progressClocksEnabled === true,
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
      if (!loaded && typeof fetchImpl === 'function') {
        try {
          const headers = typeof ctx.getRequestHeaders === 'function'
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
          const resp = await fetchImpl('/api/worldinfo/get', {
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

    ledger.mvuMirror = {
      detected: Boolean(mvuEnv?.detected),
      source: mvuEnv?.source || 'none',
      statData: currStat || {},
      trackedKeys,
      recentDeltas: deltas,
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

  function syncAutoHiddenFloors(ctx, ledger) {
    const settings = getSettings();
    if (settings.autoHideArchivedFloors !== true || !ctx || ctx.groupId || !Array.isArray(ctx.chat) || !ledger) {
      return { hiddenCount: 0, restoredCount: 0 };
    }
    const keepRecent = Math.max(4, Math.min(100, Math.floor(Number(settings.keepRecentVisibleFloors) || 16)));
    const lastArchived = Number.isInteger(ledger.lastArchivedFloor) ? ledger.lastArchivedFloor : -1;
    const maxHideFloor = Math.min(lastArchived, ctx.chat.length - 1 - keepRecent);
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
    // 4. Strip leaked card XML/portrait tag shells (e.g. <img>, <ta_zh>, <ta_plan>) from legacy verifiedQuotes
    for (const obs of ledger.observations || []) {
      if (!obs || !Array.isArray(obs.verifiedQuotes)) continue;
      for (const q of obs.verifiedQuotes) {
        if (q && typeof q.text === 'string' && /<\/?(?:img|ta_plan|ta_zh|ta_time)\b/i.test(q.text)) {
          const cleaned = stripLeakedMarkupTags(q.text);
          if (cleaned !== q.text) {
            q.text = cleaned;
            changed = true;
          }
        }
      }
    }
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
    backfillRunning = false;
    runtimeStatus.backfillRunning = false;
    runtimeStatus.dirtyFloors = [];
    runtimeStatus.dirtyBannerIgnored = false;
    runtimeStatus.pendingFloors = [];
    runtimeStatus.conflictState = null;
    lastMvuStatData = null;

    const ctx = getContext();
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
    }
    runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
    await refreshMvuMirror(ctx, activeLedger);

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

    if (!activeLedger || (ctx.chatId && activeChatId && ctx.chatId !== activeChatId)) {
      await onChatChanged();
      if (runtimeStatus.sleeping) return;
    }
    if (!activeLedger) {
      activeLedger = createEmptyLedger({ boundChatId: ctx.chatId || '' });
    }

    const activeChat = Array.isArray(ctx.chat) && ctx.chat.length > 0 ? ctx.chat : (Array.isArray(chat) ? chat : []);
    await ensureNativeRegex();

    const mvuMirror = await refreshMvuMirror(ctx, activeLedger);
    const cleanedRows = cleanChatRange(activeChat, 0, activeChat.length - 1, buildCleanerOptions());
    const latestRow = cleanedRows[cleanedRows.length - 1];
    const latestUserText = latestRow?.text || '';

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
      const anchorFloor = anchorRow?.floor ?? -1;
      const anchorText = String(anchorRow?.text || '').trim();
      const archivedFloor = activeLedger?.lastArchivedFloor ?? -1;
      return `${chatKey}|f:${anchorFloor}|a:${archivedFloor}|l:${anchorText.length}|${anchorText.slice(0, 600)}`;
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
      if (!briefing || briefing.aborted) return;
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
    // Preserves cached subagentBriefing so swipe / regenerate / retry after 503 never loses recalled memories!
    if (type && type !== 'normal') {
      const staticRes = getOrRefreshStaticPrefix(activeLedger, getStaticCompileOptions(activeLedger));
      const dynRes = compileDynamicInjection({
        ledger: activeLedger,
        latestUserText,
        currentChatLength: activeChat.length,
        mode: runtimeStatus.effectiveReadMode || settings.readMode,
        subagentBriefing: cachedBriefing || null,
        mvuMirror,
        chat: activeChat,
        options: {
          recentWindow: settings.recentWindow ?? 12,
          enableRawFloorRecall: settings.rawFloorRecallEnabled !== false,
          enableConsistencyLinter: settings.consistencyLinterEnabled !== false,
          enableVoiceAnchors: settings.voiceAnchorsEnabled !== false,
          rawRecallMaxFloors: settings.rawFloorRecallMaxFloors ?? 2,
          rawRecallMaxChars: settings.rawFloorRecallMaxChars ?? 18000,
          cleanerOptions: buildCleanerOptions(),
          nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
        },
      });
      injectPrompts(ctx, staticRes.snapshot.text, dynRes.text, settings.injectionDepth ?? 1);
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
    const water = syncWaterlineWithChat(activeLedger, cleanedRows, { skipLatestFloor });
    runtimeStatus.dirtyFloors = water.dirtyFloors || [];
    runtimeStatus.pendingFloors = water.pendingFloors || [];
    if (water.dirtyFloors.length === 0) {
      runtimeStatus.dirtyBannerIgnored = false;
    }
    if (water.truncated) {
      runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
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

    // Step 4: Frozen Static Prefix (byte-identical between Reflector cycles)
    const staticOpts = getStaticCompileOptions(activeLedger);
    const { snapshot } = getOrRefreshStaticPrefix(activeLedger, staticOpts);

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

        if (decisionRouter.isEnabled() && settings.subagentGateMode === 'auto') {
          const routingRes = await decisionRouter.evaluateTurnRouting({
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

          currentRecallController = new AbortController();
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
            itemsCount: Array.isArray(subRes?.items) ? subRes.items.length : 0,
            degradedToSingleShot: Boolean(subRes?.degradedToSingleShot),
            aborted: Boolean(subRes?.aborted),
            steps: Array.isArray(subRes?.trace) ? subRes.trace : [],
          });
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
        if (!isUserAbort) {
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
    }

    if (settings.autoHideArchivedFloors === true) {
      syncAutoHiddenFloors(ctx, activeLedger);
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
        recordRecalls: true,
        recentWindow: settings.recentWindow ?? 12,
        enableRawFloorRecall: settings.rawFloorRecallEnabled !== false,
        enableConsistencyLinter: settings.consistencyLinterEnabled !== false,
        enableVoiceAnchors: settings.voiceAnchorsEnabled !== false,
        rawRecallMaxFloors: settings.rawFloorRecallMaxFloors ?? 2,
        rawRecallMaxChars: settings.rawFloorRecallMaxChars ?? 18000,
        cleanerOptions: buildCleanerOptions(),
        nativeRegex: settings.useNativeRegex ? nativeRegexEngine : null,
      },
    });

    injectPrompts(ctx, snapshot.text, dynamicRes.text, settings.injectionDepth ?? 1);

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

        if (ctrl.signal.aborted || ledgerRef !== activeLedger || ledgerRef.sessionToken !== expectedSessionToken) {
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
      const models = await fetchAvailableModels({
        baseUrl: cfg?.baseUrl,
        apiKey: cfg?.apiKey,
        provider: cfg?.provider,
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
    const water = syncWaterlineWithChat(activeLedger, cleaned, { skipLatestFloor: getArchiveOptions().skipLatestFloor });
    runtimeStatus.dirtyFloors = water.dirtyFloors || [];
    runtimeStatus.pendingFloors = water.pendingFloors || [];
    if (runtimeStatus.dirtyFloors.length === 0) {
      runtimeStatus.dirtyBannerIgnored = false;
    }
    runtimeStatus.hasDeleteUndo = Boolean(activeLedger.undoBuffer?.snapshot);
    if (water.truncated) {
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
    if (!activeLedger) {
      await onChatChanged();
      if (runtimeStatus.sleeping || !activeLedger) return null;
    }
    await refreshMvuMirror(ctx, activeLedger);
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
    getLastCompiledSnapshot,
    onChatChanged,
    onGenerateInterceptor,
    onMessageReceived,
    syncWaterlineNow,
    refreshMvuNow,
    runBackfill,
    runManualReflector,
    runManualEpochCompaction,
    runKnotCleanup: async ({ onProgress } = {}) => {
      if (!activeLedger) return { ok: false, error: '当前无活跃账本' };
      const apiCfg = [getEffectiveApiConfig('reflect'), getEffectiveApiConfig('write'), getEffectiveApiConfig('read')]
        .find(cfg => isApiConfigured(cfg));
      if (!apiCfg) return { ok: false, error: '请先配置至少一个可用的模型 API' };
      const res = await runKnotCleanupBatch({ ledger: activeLedger, apiConfig: apiCfg, onProgress });
      if (res.resolved > 0 || res.merged > 0 || res.dropped > 0) {
        await persistLedger(activeLedger);
      }
      return res;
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
    abortCurrentRecall,
    resolveConflict,
    purgeLegacyMetadata,
    saveActiveLedger: (opts = {}) => persistLedger(activeLedger, opts),
    testSlotConnection,
    fetchSlotModels,
    runHostSelfCheck,
    subscribeStatus,
    storageAdapter: storage,
  };
}

/* ========================================================================== *
 * Browser-only SillyTavern Host Mounting & 6-Tab Visual Workbench UI         *
 * Strictly guarded so Node.js tests import `index.js` cleanly with zero DOM. *
 * ========================================================================== */

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const controller = createArcLedgerController();
  window.__arcLedgerController = controller;

  window.arcLedgerGenerateInterceptor = async function (chat, contextSize, abort, type) {
    return controller.onGenerateInterceptor(chat, contextSize, abort, type);
  };

  function updateTopbarBadge(status) {
    const el = document.getElementById('arc-ledger-topbar-badge');
    if (!el) return;
    const isDragging = el.classList.contains('dragging');
    const settings = controller.getSettings();
    const isHidden = settings.showFloatingOrb === false;
    const isPaused = settings.enabled === false;
    const hasUpdate = Boolean(status.updateInfo?.hasUpdate);
    el.className = [
      (status.sleeping || isPaused) ? 'sleeping' : (status.state === 'busy' ? 'busy' : (status.state === 'error' ? 'error' : '')),
      isDragging ? 'dragging' : '',
      isHidden ? 'arc-hidden' : '',
      hasUpdate ? 'has-update' : '',
    ].filter(Boolean).join(' ');
    const isPendingAbnormal = controller.isPendingBacklogAbnormal(status.pendingFloors?.length || 0);
    const fullLabel = isPaused
      ? '狐影笺 0.1测试版 · 未接管（已暂停）'
      : `狐影笺 0.1测试版 · ${status.label || '就绪'}${isPendingAbnormal ? ` · 待归档 ${status.pendingFloors.length} 楼` : ''}${hasUpdate ? ' · 有新版本可用' : ''}`;
    el.title = `${fullLabel}（单击打开快捷菜单，拖动可移动位置）`;
    const textSpan = el.querySelector('.arc-badge-text');
    if (textSpan) {
      textSpan.textContent = fullLabel;
    }
  }

  controller.subscribeStatus(updateTopbarBadge);

  const UI_THEME_STORAGE_KEY = 'arc_ledger_v2_ui_theme';
  const UI_THEMES = [
    {
      id: 'ivory_jade',
      name: '玉狐仙笺',
      mode: '浅色',
      desc: '宣纸青玉金箔 · 经典仙侠卷轴',
      banner: './assets/theme-header-banner.jpg',
    },
    {
      id: 'ink_bamboo',
      name: '墨竹水韵',
      mode: '浅色',
      desc: '宋韵青瓷烟雨 · 极简护眼水墨',
      banner: './assets/theme-ink-bamboo.jpg',
    },
    {
      id: 'midnight_star',
      name: '玄夜星笺',
      mode: '深色',
      desc: '幽蓝星海金箔 · 夜间沉浸首选',
      banner: './assets/theme-midnight-star.jpg',
    },
    {
      id: 'crimson_sakura',
      name: '绯樱暮雪',
      mode: '深色',
      desc: '绛紫漆器金缮 · 暖灯暮樱和风',
      banner: './assets/theme-crimson-sakura.jpg',
    },
    {
      id: 'cyber_nebula',
      name: '星辉秘境',
      mode: '深色',
      desc: '青紫极光玻璃 · 现代科幻终端',
      banner: './assets/theme-cyber-nebula.jpg',
    },
  ];
  const resolveUiThemeId = raw => {
    const id = String(raw || '').trim();
    return UI_THEMES.some(t => t.id === id) ? id : 'ivory_jade';
  };
  const getCurrentUiThemeId = () => {
    const fromSettings = controller.getSettings()?.uiTheme;
    if (fromSettings && UI_THEMES.some(t => t.id === fromSettings)) return fromSettings;
    try {
      const cached = localStorage.getItem(UI_THEME_STORAGE_KEY);
      if (cached && UI_THEMES.some(t => t.id === cached)) return cached;
    } catch {
      // ignore
    }
    return 'ivory_jade';
  };
  const applyUiTheme = themeId => {
    const valid = resolveUiThemeId(themeId);
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset.arcTheme = valid;
    }
    try {
      localStorage.setItem(UI_THEME_STORAGE_KEY, valid);
    } catch {
      // ignore
    }
    return valid;
  };
  const setUiTheme = themeId => {
    const valid = applyUiTheme(themeId);
    controller.updateSettings({ uiTheme: valid });
    return valid;
  };

  async function openWorkbenchModal() {
    applyUiTheme(getCurrentUiThemeId());
    document.getElementById('arc-ledger-modal')?.remove();
    if (!controller.getActiveLedger() && !controller.getRuntimeStatus().sleeping) {
      await controller.onChatChanged();
    } else if (!controller.getRuntimeStatus().sleeping) {
      await controller.refreshMvuNow();
    }
    if (!controller.getRuntimeStatus().sleeping) {
      await controller.syncWaterlineNow();
    }

    const TAB_PERSIST_KEY = 'arc_ledger_v2_last_tab';
    let activeTab = 'overview';
    let worldSubTab = 'locations';
    let knotCleanupStatusMsg = '';
    try {
      const savedTab = localStorage.getItem(TAB_PERSIST_KEY);
      if (['overview', 'observations', 'peers', 'threads', 'world', 'trace'].includes(savedTab)) {
        activeTab = savedTab;
      }
    } catch {
      // ignore
    }
    let apiPanelOpen = !isApiConfigured(controller.getSettings().apiConfig);
    let promptPanelOpen = false;
    const collapsedTables = new Set();
    let dossierPeerId = null;
    let isClosingModal = false;
    let pointerDownOutsideModal = false;
    let activeCloseModal = () => {
      if (isClosingModal) return;
      isClosingModal = true;
      if (typeof backdrop.close === 'function' && backdrop.open) {
        backdrop.close();
      } else {
        backdrop.remove();
      }
    };
    const onModalKeyDown = e => {
      if (e.key === 'Escape' && document.body.contains(backdrop)) {
        if (dossierPeerId) {
          e.preventDefault();
          dossierPeerId = null;
          render();
        } else if (typeof backdrop.showModal !== 'function') {
          activeCloseModal();
        }
      }
    };
    let obsFloorFilter = '';
    let obsCatFilter = 'ALL';
    let obsFrameFilter = 'ALL';
    let obsKnownFilter = '';
    let schemaProposalDraft = null;
    let schemaWizardStatus = '';
    let hostCheckOutput = '';
    let wbSyncStatusMsg = '';
    let oneClickStatusMsg = '';
    let updateStatusMsg = '';
    let diagStatusMsg = '';
    let activeApiSubTab = 'main'; // 'main' | 'observer' | 'reflector' | 'epoch' | 'enhance'
    let fetchedMainModels = [];
    let fetchedObsModels = [];
    let fetchedReflModels = [];
    let fetchedEpochModels = [];
    let fetchedDrModels = [];
    let fetchedEmbModels = [];
    let fetchedRrModels = [];
    let promptStatusMsg = '';
    const DEFAULT_PROMPT_MAP = {
      observer: buildObserverSystemPrompt(true),
      reflector: buildReflectorSystemPrompt(),
      epochCompactor: buildEpochCompactorSystemPrompt(),
      subagent: buildSubagentSystemPrompt(),
      schemaBootstrap: DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
      tableSeed: DEFAULT_TABLE_SEED_PROMPT,
      relationInfer: DEFAULT_RELATION_INFER_PROMPT,
      decisionRouting: DEFAULT_DECISION_ROUTING_PROMPT,
      decisionAudit: DEFAULT_DECISION_AUDIT_PROMPT,
      decisionRerank: DEFAULT_DECISION_RERANK_PROMPT,
    };
    const PROMPT_ITEMS = [
      { key: 'observer', label: '1. 写档观察员（Observer：日常填表提取事实、人物、关系、伏笔与自定义表）' },
      { key: 'reflector', label: '2. 周期反思器（Reflector：按角色视角复盘心境、表里态度、心结与演变脉络）' },
      { key: 'epochCompactor', label: '3. 宏观篇章压缩器（Epoch Compactor：长局将早期观察折叠成阶段卷宗）' },
      { key: 'subagent', label: '4. 查档子代理（Subagent：模式 2 检索工具调用与记忆简报汇总）' },
      { key: 'schemaBootstrap', label: '5. AI 读卡建表向导（Schema Bootstrap：建表结构与初始行生成）' },
      { key: 'tableSeed', label: '6. 自定义表初始行补齐（Table Seed：一键补齐单张表初始数据）' },
      { key: 'relationInfer', label: '7. 人物关系连线推演（Relation Infer：一键 AI 补全关系连线）' },
      { key: 'decisionRouting', id: 'arc-prompt-dr-routing', label: '8. 决策路由提示词（Decision Router：是否深度查档、场景切换与候选初排）' },
      { key: 'decisionAudit', id: 'arc-prompt-dr-audit', label: '9. 写档审核提示词（Decision Audit：写档草稿认知一致性与叙事框架审核）' },
      { key: 'decisionRerank', id: 'arc-prompt-dr-rerank', label: '10. 候选重排提示词（Decision Rerank：归档候选记忆相关性重排）' },
    ];
    let mainApiStatusMsg = '';
    let obsStatusMsg = '';
    let reflStatusMsg = '';
    let epochStatusMsg = '';
    let drStatusMsg = '';
    let embStatusMsg = '';
    let rrStatusMsg = '';
    let peersViewMode = 'graph'; // 'graph' | 'list'
    let graphSelectedPeerId = 'user';
    let graphSearchQuery = '';
    let graphFactionFilter = 'ALL';
    let graphHideTransient = false;
    let graphZoom = 1;
    let graphPanX = 0;
    let graphPanY = 0;

    const backdrop = document.createElement('dialog');
    backdrop.id = 'arc-ledger-modal';
    backdrop.className = 'arc-modal-dialog';
    backdrop.setAttribute('closedby', 'any');
    backdrop.setAttribute('aria-labelledby', 'arc-modal-title-text');

    backdrop.addEventListener('pointerdown', e => {
      const win = backdrop.querySelector('.arc-modal-window');
      if (!win) {
        pointerDownOutsideModal = false;
        return;
      }
      const r = win.getBoundingClientRect();
      pointerDownOutsideModal =
        e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    });
    backdrop.addEventListener('pointerup', e => {
      if (!pointerDownOutsideModal) return;
      pointerDownOutsideModal = false;
      if ('closedBy' in backdrop) return; // native closedby="any" handles light-dismiss
      const win = backdrop.querySelector('.arc-modal-window');
      if (!win) return;
      const r = win.getBoundingClientRect();
      const outside =
        e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      if (outside) activeCloseModal();
    });
    backdrop.addEventListener('cancel', e => {
      if (dossierPeerId) {
        e.preventDefault();
        dossierPeerId = null;
        render();
        return;
      }
      backdrop.onbeforecloseHook?.();
    });
    backdrop.addEventListener('close', () => {
      document.removeEventListener('keydown', onModalKeyDown);
      setTimeout(() => {
        if (!backdrop.open) backdrop.remove();
      }, 240);
    });

    const renderBanners = (status, ctx) => {
      const banners = [];
      const curSettings = controller.getSettings();
      if (curSettings.enabled === false) {
        banners.push(`
          <div class="arc-banner warn">
            <span>⏸️ 狐影笺当前未接管对话（零注入、零自动填表、不干预回复）。</span>
            <button type="button" class="arc-btn primary" id="arc-banner-enable-takeover">▶️ 开启插件接管</button>
          </div>
        `);
      }
      if (status.updateInfo?.justUpdated) {
        banners.push(`
          <div class="arc-banner info">
            <span>✅ 狐影笺已拉取最新更新${status.updateInfo.currentCommitHash ? ` (${escapeHtml(status.updateInfo.currentCommitHash.slice(0, 7))})` : ''}，刷新酒馆页面即可生效。</span>
            <button type="button" class="arc-btn primary" id="arc-banner-reload-page">🔄 立即刷新页面</button>
          </div>
        `);
      } else if (status.updateInfo?.hasUpdate) {
        banners.push(`
          <div class="arc-banner info">
            <span>🆕 检测到狐影笺新版本（分支 ${escapeHtml(status.updateInfo.currentBranchName || 'main')}），点击一键拉取更新。</span>
            <button type="button" class="arc-btn primary" id="arc-banner-install-update" ${status.updateInstalling ? 'disabled' : ''}>${status.updateInstalling ? '⏳ 更新中...' : '⬇️ 一键更新'}</button>
          </div>
        `);
      }
      if (status.sleeping) {
        banners.push(`
          <div class="arc-banner sleep">
            <span>💤 当前处于酒馆原生群聊模式，ArcLedger v2 仅支持单卡（含单卡多NPC），已自动休眠（零注入、零写入、已卸载原生工具）。</span>
            <span class="arc-tag muted">${escapeHtml(status.sleepingReason)}</span>
          </div>
        `);
      }
      if (status.conflictState) {
        banners.push(`
          <div class="arc-banner warn">
            <span>⚠️ 检测到 PC ↔ 手机多端账本分歧，请选择保留版本：</span>
            <div style="display:flex;gap:6px;">
              <button class="arc-btn warn" id="arc-conflict-local">保留本机版本</button>
              <button class="arc-btn primary" id="arc-conflict-remote">使用云端版本</button>
            </div>
          </div>
        `);
      }
      if (status.dirtyFloors.length > 0 && !status.dirtyBannerIgnored) {
        const minDirty = status.dirtyFloors[0];
        banners.push(`
          <div class="arc-banner warn">
            <span>⚠️ 检测到第 ${status.dirtyFloors.join(', ')} 楼正文被修改或切换 Swipe，与已归档水位不一致。</span>
            <div style="display:flex;gap:6px;">
              <button class="arc-btn warn" id="arc-dirty-refill" data-floor="${minDirty}">✂️ 从第 ${minDirty} 楼砍头重填</button>
              <button class="arc-btn" id="arc-dirty-ignore">忽略</button>
            </div>
          </div>
        `);
      }
      if (status.hasDeleteUndo) {
        banners.push(`
          <div class="arc-banner info">
            <span>ℹ️ 上次删楼已自动截断后续水位线。若为误删可一键恢复：</span>
            <button class="arc-btn primary" id="arc-undo-delete">↩️ 撤销上次删楼截断</button>
          </div>
        `);
      }
      if (status.nativeToolsFallbackReason) {
        banners.push(`
          <div class="arc-banner info">
            <span>ℹ️ Mode 3 原生工具已自动回退至 ${escapeHtml(status.effectiveReadMode)}：${escapeHtml(status.nativeToolsFallbackReason)}</span>
          </div>
        `);
      }
      const errs = controller.getVisibleErrors();
      if (errs.length > 0) {
        const latest = errs[errs.length - 1];
        banners.push(`
          <div class="arc-banner error">
            <span>🚨 增强槽诊断报错 [${escapeHtml(latest.slot)}] ${latest.httpStatus ? `HTTP ${latest.httpStatus}` : ''} (${escapeHtml(latest.category)}): ${escapeHtml(latest.message)} ${latest.rawSnippet ? `| ${escapeHtml(latest.rawSnippet.slice(0, 120))}` : ''}</span>
            <div style="display:flex;gap:6px;">
              <button class="arc-btn" id="arc-copy-err-json">📋 复制错误 JSON</button>
              <button class="arc-btn danger" id="arc-clear-errs">清除报错</button>
            </div>
          </div>
        `);
      }
      if (ctx?.chatMetadata?.arcLedger) {
        banners.push(`
          <div class="arc-banner info">
            <span>🧹 检测到旧版 M0 聊天元数据 (chatMetadata.arcLedger)，v2 已隔离不迁移。</span>
            <button class="arc-btn" id="arc-purge-m0">一键清理旧版 M0 数据</button>
          </div>
        `);
      }
      return banners.join('');
    };

    const render = ({ resetScroll = false } = {}) => {
      const prevScrollTop = resetScroll ? 0 : (backdrop.querySelector('#arc-tab-content')?.scrollTop || 0);
      const ctx = globalThis?.SillyTavern?.getContext?.() || null;
      const settings = controller.getSettings();
      const status = controller.getRuntimeStatus();
      const ledger = controller.getActiveLedger() || createEmptyLedger();
      const compiled = controller.getLastCompiledSnapshot();
      const peersArr = Object.values(ledger.peers || {}).filter(p => p && p.status !== 'merged');
      const normThreadStatus = rawSt => {
        const s = String(rawSt || '').trim().toLowerCase();
        if (s === 'open' || s === 'armed' || s === 'dormant' || s === 'resolved' || s === 'dropped') return s;
        if (['active', 'pending', 'ongoing', 'in_progress', 'unresolved'].includes(s)) return 'open';
        if (['ready', 'triggered', 'imminent'].includes(s)) return 'armed';
        if (['paused', 'inactive'].includes(s)) return 'dormant';
        if (['closed', 'done', 'completed', 'settled'].includes(s)) return 'resolved';
        if (['cancelled', 'canceled', 'abandoned'].includes(s)) return 'dropped';
        return 'open';
      };
      const THREAD_STATUS_ZH = {
        open: '进行中',
        armed: '待触发',
        dormant: '休眠中',
        resolved: '已回收',
        dropped: '已放弃',
      };
      const THREAD_TYPE_ZH = {
        plot_mystery: '剧情悬念',
        promise: '约定承诺',
        unfinished_action: '未完之事',
        interrupted_talk: '中断对话',
        emotional_knot: '情感心结',
        secret: '隐秘线索',
        conflict: '矛盾冲突',
        debt: '欠账人情',
        mystery: '剧情悬念',
      };
      const INTENSITY_ZH = { high: '高张力', medium: '中张力', low: '低张力' };
      const OBS_CAT_ZH = {
        event: '事件',
        interaction: '互动',
        promise: '承诺',
        secret: '秘密',
        state: '状态',
        dialogue: '对话',
        vision: '幻象',
        conflict: '冲突',
      };
      const FRAME_ZH = {
        present: '主线现实',
        flashback: '回忆闪回',
        dream: '梦境',
        hypothetical: '假设推演',
        ooc: '场外',
      };
      const TIER_ZH = { core: '核心人物', recurring: '常驻人物', transient: '初登场' };
      const READ_MODE_ZH = {
        pure_wide_prefix: '模式 1：纯宽前缀缓存',
        hybrid_subagent: '模式 2：宽前缀 + 查档子代理',
        native_main_tools: '模式 3：主模型原生工具',
      };
      const userDisplayName = String(ctx?.name1 || '').trim() || '主角';
      const displayPeerName = pid => (pid === 'user' ? userDisplayName : (ledger.peers?.[pid]?.name || pid));
      const openThreads = (ledger.threads || []).filter(t => {
        const st = normThreadStatus(t.status);
        return st === 'open' || st === 'armed';
      }).length;

      const emblemUrl = new URL('./assets/theme-mascot-avatar.jpg', import.meta.url).href;
      const staticRatioPct = compiled.budgetTokens > 0
        ? Math.min(100, Math.round((compiled.staticTokens / compiled.budgetTokens) * 100))
        : 0;
      const tabDefs = [
        { id: 'overview', icon: '⚙️', label: '控制台', badge: '' },
        { id: 'observations', icon: '📜', label: '观察卷宗', badge: String(ledger.observations.length) },
        { id: 'peers', icon: '💞', label: '人物关系', badge: String(peersArr.length) },
        { id: 'threads', icon: '🧵', label: '伏笔心结', badge: openThreads > 0 ? String(openThreads) : '' },
        { id: 'world', icon: '🗺️', label: '世界与表', badge: String(Object.keys(ledger.customTables || {}).length) },
        { id: 'trace', icon: '🔍', label: '轨迹预览', badge: '' },
      ];
      backdrop.innerHTML = `
        <div class="arc-modal-window">
          <header class="arc-modal-header">
            <div class="arc-modal-title">
              <img class="arc-header-emblem" src="${escapeHtml(emblemUrl)}" alt="狐影笺"/>
              <div class="arc-title-stack">
                <div class="arc-title-row">
                  <span id="arc-modal-title-text" class="arc-brand-name">狐影笺 · FoxFolio</span>
                  <span class="arc-version-pill">0.1测试版 · ${escapeHtml(UI_BUILD_ID.slice(-6))}</span>
                  <span class="arc-tag ok">水位 #${ledger.lastArchivedFloor}</span>
                </div>
                <div class="arc-kpi-strip">
                  <span class="arc-kpi-chip">静态快照 <strong>${compiled.staticTokens}</strong> / ${compiled.budgetTokens}t (${staticRatioPct}%)</span>
                  <span class="arc-kpi-chip">模式 <strong>${escapeHtml(settings.readMode === 'pure_wide_prefix' ? '1·宽前缀' : settings.readMode === 'native_main_tools' ? '3·原生工具' : '2·混合查档')}</strong></span>
                </div>
              </div>
            </div>
            <div class="arc-header-actions">
              <select class="arc-select arc-header-theme-select" id="arc-hdr-theme" title="切换界面主题皮肤" aria-label="切换界面主题皮肤">
                ${UI_THEMES.map(t => `<option value="${t.id}" ${getCurrentUiThemeId() === t.id ? 'selected' : ''}>🎨 ${escapeHtml(t.name)}</option>`).join('')}
              </select>
              <button type="button" class="arc-btn ${controller.isPendingBacklogAbnormal(status.pendingFloors.length) ? 'primary' : ''}" id="arc-hdr-backfill" ${status.backfillRunning ? 'disabled' : ''} title="一键归档所有待填楼层">▶️ 补档${controller.isPendingBacklogAbnormal(status.pendingFloors.length) ? ` (${status.pendingFloors.length})` : ''}</button>
              <button type="button" class="arc-btn" id="arc-hdr-refresh-static" title="立即重编并注入静态宽前缀快照">🔄 刷新快照</button>
              ${status.recallInFlight ? `<button type="button" class="arc-btn danger" id="arc-abort-recall">⏭️ 跳过查档</button>` : ''}
              <button type="button" class="arc-btn arc-btn-close" id="arc-close-modal" title="关闭工作台 (Esc)" aria-label="关闭工作台">✕</button>
            </div>
          </header>

          ${renderBanners(status, ctx)}

          <div class="arc-tabs" role="tablist" aria-label="狐影笺工作台页签">
            ${tabDefs.map(t => {
              const isSel = activeTab === t.id;
              return `<button type="button" role="tab" id="arc-tab-${t.id}" aria-selected="${isSel ? 'true' : 'false'}" aria-controls="arc-tab-content" tabindex="${isSel ? '0' : '-1'}" class="arc-tab-btn ${isSel ? 'active' : ''}" data-tab="${t.id}"><span class="arc-tab-icon">${t.icon}</span><span>${t.label}</span>${t.badge ? `<span class="arc-tab-count">${escapeHtml(t.badge)}</span>` : ''}</button>`;
            }).join('')}
          </div>

          <div class="arc-modal-body" id="arc-tab-content" role="tabpanel" aria-labelledby="arc-tab-${escapeHtml(activeTab)}"></div>
        </div>
      `;

      const body = backdrop.querySelector('#arc-tab-content');

      if (activeTab === 'overview') {
        const readModelLabel = settings.apiConfig.channel === 'profile'
          ? (settings.apiConfig.profileId || '未选预设')
          : (settings.apiConfig.model || '未填模型');
        const writeModelLabel = settings.observerApiConfig.useSameAsMain
          ? '同查档'
          : `${settings.observerApiConfig.model || '未填'}${settings.observerApiConfig.stream ? ' · SSE' : ''}`;
        const reflModelLabel = settings.reflectorEnabled === false
          ? '已关闭'
          : (settings.reflectorApiConfig?.useSameAsObserver !== false
            ? '同写档'
            : (settings.reflectorApiConfig?.model || '未填'));
        const epochModelLabel = settings.epochCompactionEnabled === false
          ? '已关闭'
          : (settings.epochApiConfig?.useSameAsReflector !== false
            ? (settings.reflectorEnabled === false ? '同写档' : '同反思')
            : (settings.epochApiConfig?.model || '未填'));
        const apiSummaryText = `查档: ${readModelLabel} · 写档: ${writeModelLabel} · 反思: ${reflModelLabel} · 压缩: ${epochModelLabel}${settings.decisionRouterConfig.enabled ? ' · 决策槽开' : ''}${settings.embeddingRecallConfig.enabled ? ' · 向量槽开' : ''}${settings.rerankerConfig?.enabled ? ' · 精排槽开' : ''}`;

        const rec = controller.getOneClickRecommendation();
        const isOneClickBusy = Boolean(status.oneClickRunning || status.backfillRunning);
        const recBannerText = rec.recommended === 'new'
          ? '🆕 检测到新对话：点一下「一键开新卡」，完成后直接正常聊天即可'
          : rec.recommended === 'takeover'
            ? `📚 检测到已有 ${rec.chatLen} 楼对话（待归档 ${rec.pendingCount} 楼）：点一下「一键接管旧卡」自动初始化并补齐前文`
            : '✅ 当前对话已就绪：直接正常聊天即可，后台会自动记账、更新表格并按需召回';
        const ocPct = status.oneClickRunning && status.oneClickProgress?.total > 0
          ? Math.round((status.oneClickProgress.current / status.oneClickProgress.total) * 100)
          : 0;

        body.innerHTML = `
          <div class="arc-card arc-oneclick-deck">
            <div class="arc-card-title">
              <span>✨ 一键全自动流程（开局 / 接管旧卡）</span>
              <span class="arc-tag ${rec.recommended === 'ready' ? 'ok' : 'warn'}">${escapeHtml(recBannerText)}</span>
            </div>
            <div class="arc-oneclick-grid">
              <button type="button" class="arc-oneclick-card ${rec.recommended === 'new' ? 'recommended' : ''}" id="arc-oneclick-new" ${isOneClickBusy ? 'disabled' : ''}>
                <div class="arc-oneclick-head">
                  <strong>🚀 一键开新卡</strong>
                  ${rec.recommended === 'new' ? '<span class="arc-tag ok" style="margin:0;">推荐</span>' : '<span class="arc-tag muted" style="margin:0;">新开局</span>'}
                </div>
                <small>开启自动记账 → 读卡自动建表与人物 → 补齐空表初始行 → 刷新静态快照并注入，点完直接正常玩。</small>
              </button>
              <button type="button" class="arc-oneclick-card ${rec.recommended === 'takeover' ? 'recommended' : ''}" id="arc-oneclick-takeover" ${isOneClickBusy ? 'disabled' : ''}>
                <div class="arc-oneclick-head">
                  <strong>⚡ 一键接管旧卡${rec.pendingCount > 0 ? `（补 ${rec.pendingCount} 楼）` : ''}</strong>
                  ${rec.recommended === 'takeover' ? '<span class="arc-tag warn" style="margin:0;">推荐</span>' : '<span class="arc-tag muted" style="margin:0;">中途启用</span>'}
                </div>
                <small>自动初始化建表与空表初始行 → 全量补填前面所有历史楼层 → 补全人物关系网 → 刷新静态快照注入。</small>
              </button>
            </div>
            ${status.oneClickRunning ? `
              <div class="arc-oneclick-progress-wrap">
                <div class="arc-oneclick-progress-bar"><span style="width:${ocPct}%;"></span></div>
                <div class="arc-muted">⏳ [${status.oneClickProgress.current}/${status.oneClickProgress.total}] ${escapeHtml(status.oneClickStep || '处理中...')}</div>
              </div>
            ` : (oneClickStatusMsg ? `<div class="arc-oneclick-msg">${escapeHtml(oneClickStatusMsg)}</div>` : '')}
          </div>

          <div class="arc-card arc-command-deck">
            <div class="arc-command-top">
              <label class="arc-master-toggle">
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-enabled" ${settings.enabled ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
                <span class="arc-master-label">
                  <strong>狐影笺插件接管总开关</strong>
                  <span class="arc-muted">${settings.enabled ? (settings.autoArchiveEnabled !== false ? `已接管 · 每 ${Math.max(1, Number(settings.archiveEveryNFloors) || 1)} 楼自动归档 · ${settings.skipLatestFloor !== false ? '跳过最新楼' : '含最新楼'}` : '已接管 · 仅手动补档') : '未接管 · 已关闭注入与后台归档（不干预对话）'}</span>
                </span>
              </label>
              <div class="arc-danger-zone">
                <span class="arc-muted" style="font-weight:600;color:var(--arc-cinnabar);">回退重填：从第</span>
                <input class="arc-input" type="number" id="arc-refill-floor" style="width:64px;padding:4px 6px;" value="0" min="0" aria-label="回退起始楼层"/>
                <span class="arc-muted" style="color:var(--arc-cinnabar);">楼起</span>
                <button type="button" class="arc-btn danger" id="arc-do-refill">✂️ 砍头重填</button>
              </div>
            </div>
            <div class="arc-action-group" style="margin-top:10px;">
              <button type="button" class="arc-btn primary" id="arc-run-backfill" ${status.backfillRunning ? 'disabled' : ''}>▶️ 立即补档 (${status.pendingFloors.length} 待归档)</button>
              <button type="button" class="arc-btn" id="arc-run-manual-reflector" ${settings.reflectorEnabled === false ? 'disabled title="周期反思已关闭（可在下方重新开启）"' : ''}>🧠 手动反思</button>
              <button type="button" class="arc-btn" id="arc-manual-epoch-compact">📦 手动压缩篇章</button>
              <button type="button" class="arc-btn warn" id="arc-toggle-pause">${status.backfillPaused ? '▶️ 恢复补档' : '⏸️ 暂停补档'}</button>
              <button type="button" class="arc-btn ${status.updateInfo?.hasUpdate ? 'primary' : ''}" id="arc-check-update-btn" ${(status.updateChecking || status.updateInstalling) ? 'disabled' : ''}>${status.updateInstalling ? '⏳ 更新中...' : (status.updateChecking ? '⏳ 检查中...' : (status.updateInfo?.hasUpdate ? '⬇️ 一键更新插件' : '🔄 检查更新'))}</button>
              <button type="button" class="arc-btn" id="arc-run-selfcheck">🧪 宿主自检</button>
            </div>
            ${updateStatusMsg ? `<div class="arc-muted" style="margin-top:8px;">${escapeHtml(updateStatusMsg)}</div>` : ''}
            ${wbSyncStatusMsg ? `<div class="arc-muted" style="margin-top:8px;">${escapeHtml(wbSyncStatusMsg)}</div>` : ''}
            ${hostCheckOutput ? `<pre class="arc-pre" style="margin-top:10px;">${escapeHtml(hostCheckOutput)}</pre>` : ''}
          </div>

          <div class="arc-grid-3 arc-toggle-groups">
            <section class="arc-card arc-toggle-group">
              <div class="arc-card-title"><span>📝 记账与压缩节拍</span></div>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>后台自动归档填表</strong><small>对话推进时按设定间隔自动提取</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-auto-archive" ${settings.autoArchiveEnabled !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>跳过最新楼</strong><small>方便反复刷 Swipe 不污染账本</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-skip-latest" ${settings.skipLatestFloor !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>改动后自动刷新快照</strong><small>编辑或补档后即时重建静态前缀</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-auto-refresh-static" ${settings.autoRefreshStaticPrefix !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row" title="启用周期反思 (Reflector)（可关闭，不影响宏观篇章压缩）">
                <span class="arc-toggle-text"><strong>周期反思 (Reflector)</strong><small>可关闭，不影响宏观篇章压缩</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-reflector-enabled" ${settings.reflectorEnabled !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row" title="启用宏观篇章自动压缩 (Epoch Compactor)">
                <span class="arc-toggle-text"><strong>宏观篇章自动压缩 (Epoch)</strong><small>长局自动折叠早期观察为卷宗</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-epoch-enabled" ${settings.epochCompactionEnabled !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
            </section>

            <section class="arc-card arc-toggle-group">
              <div class="arc-card-title"><span>🎯 智能召回与防吃设定</span></div>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>命中旧事直传原楼正文</strong><small>进 @D1 动态区，不破坏前缀缓存</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-raw-recall" ${settings.rawFloorRecallEnabled !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>本地防吃设定巡检 (0ms)</strong><small>已故/异地/物品归属/逾期约定纠偏</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-consistency-linter-enabled" ${settings.consistencyLinterEnabled !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>角色原声锚点防 OOC (0ms)</strong><small>在 @D1 聚光灯附带 1~2 句已核验代表原话稳住角色语感</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-voice-anchors-enabled" ${settings.voiceAnchorsEnabled !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>查档失败时阻断正文生成</strong><small>防止子代理报错后主模型无记忆盲写（手动跳过除外）</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-halt-subagent-err" ${settings.haltOnSubagentError !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>MVU 变化自动触发查档</strong><small>MVU 高频变动卡可关闭，减少无意义查档</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-mvu-gate" ${settings.subagentMvuGate !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>自动隐藏已归档远楼层</strong><small>酒馆 /hide 机制省上下文（保留最近 N 楼与第 0 楼，可一键恢复）</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-auto-hide" ${settings.autoHideArchivedFloors === true ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>酒馆原生正则清洗</strong><small>归档前优先走酒馆正则净化正文</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-native-regex" ${settings.useNativeRegex ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
            </section>

            <section class="arc-card arc-toggle-group">
              <div class="arc-card-title"><span>📚 世界书、更新与入口</span></div>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>出场角色世界书初始化</strong><small>填表/重填时附带角色原始设定</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-observer-wb-init" ${settings.observerWorldbookInit === true ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>⏳ 离线势力进度钟（暗线推演）</strong><small>默认关闭；开启后复用归档调用自动推进不在场势力进度条</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-progress-clocks" ${settings.progressClocksEnabled === true ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>启动时自动检查更新</strong><small>走酒馆原生扩展接口，每30分钟至多检查1次</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-auto-check-update" ${settings.autoCheckUpdate !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>发现更新时自动拉取</strong><small>静默拉取最新代码，刷新酒馆即可生效</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-auto-install-update" ${settings.autoInstallUpdate === true ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>显示悬浮玉狐球入口</strong><small>可拖拽，点击呼出快捷操作菜单</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-show-orb" ${settings.showFloatingOrb !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
              <label class="arc-toggle-row">
                <span class="arc-toggle-text"><strong>魔法棒菜单入口</strong><small>与悬浮球至少保留一项入口</small></span>
                <input type="checkbox" class="arc-toggle-input" id="arc-cfg-show-wand" ${settings.showWandMenuEntry !== false ? 'checked' : ''}/>
                <span class="arc-toggle-track" aria-hidden="true"></span>
              </label>
            </section>
          </div>

          <div class="arc-card">
            <div class="arc-card-title">
              <span>🎨 界面主题皮肤（5 套专属原画 · 点击即时切换）</span>
              <span class="arc-muted">当前：${escapeHtml(UI_THEMES.find(t => t.id === getCurrentUiThemeId())?.name || '玉狐仙笺')}</span>
            </div>
            <div class="arc-theme-grid" role="group" aria-label="主题皮肤选择">
              ${UI_THEMES.map(t => {
                const isCur = getCurrentUiThemeId() === t.id;
                const imgUrl = new URL(t.banner, import.meta.url).href;
                return `
                  <button type="button" class="arc-theme-card" data-theme-id="${t.id}" aria-pressed="${isCur ? 'true' : 'false'}">
                    <div class="arc-theme-preview" style="background-image:url('${escapeHtml(imgUrl)}');">
                      ${isCur ? '<span class="arc-theme-badge-active">使用中</span>' : ''}
                    </div>
                    <div class="arc-theme-meta">
                      <strong><span>${escapeHtml(t.name)}</span><span class="arc-tag muted" style="margin:0;font-size:10px;">${escapeHtml(t.mode)}</span></strong>
                      <small>${escapeHtml(t.desc)}</small>
                    </div>
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="arc-card">
            <div class="arc-card-title">
              <span>🎛️ 读取策略、预算与节拍参数</span>
              <button class="arc-btn primary" id="arc-save-all-cfg">💾 保存全部配置</button>
            </div>
            <div class="arc-grid-3">
              <label class="arc-field">
                <span>读取模式（1 / 2 / 3）</span>
                <select class="arc-select" id="arc-cfg-readmode">
                  <option value="pure_wide_prefix" ${settings.readMode === 'pure_wide_prefix' ? 'selected' : ''}>模式 1：纯宽前缀缓存（0ms 零等待）</option>
                  <option value="hybrid_subagent" ${settings.readMode === 'hybrid_subagent' ? 'selected' : ''}>模式 2：宽前缀 + 隔离查档子代理（推荐）</option>
                  <option value="native_main_tools" ${settings.readMode === 'native_main_tools' ? 'selected' : ''}>模式 3：主模型原生工具调用</option>
                </select>
              </label>
              <label class="arc-field">
                <span>前缀预算档位（缓存冻结区）</span>
                <select class="arc-select" id="arc-cfg-budget">
                  <option value="light" ${settings.budgetPreset === 'light' ? 'selected' : ''}>轻盈 6,000 词元</option>
                  <option value="standard" ${settings.budgetPreset === 'standard' ? 'selected' : ''}>标准 18,000 词元（推荐）</option>
                  <option value="deep_sandbox" ${settings.budgetPreset === 'deep_sandbox' ? 'selected' : ''}>深度沙盒 45,000 词元</option>
                  <option value="custom" ${settings.budgetPreset === 'custom' ? 'selected' : ''}>自定义预算</option>
                </select>
              </label>
              <label class="arc-field">
                <span>模式 2 查档触发策略</span>
                <select class="arc-select" id="arc-cfg-gate">
                  <option value="auto" ${settings.subagentGateMode === 'auto' ? 'selected' : ''}>自动触发（组合门控）</option>
                  <option value="always" ${settings.subagentGateMode === 'always' ? 'selected' : ''}>每轮必查</option>
                  <option value="manual" ${settings.subagentGateMode === 'manual' ? 'selected' : ''}>仅手动</option>
                </select>
              </label>
            </div>
            <div class="arc-grid-3" style="margin-top:8px;">
              <label class="arc-field">
                <span>几楼一填（待归档达到此楼数触发）</span>
                <input class="arc-input" type="number" id="arc-cfg-archive-every" min="1" max="50" value="${escapeHtml(Math.max(1, Number(settings.archiveEveryNFloors) || 1))}"/>
              </label>
              <label class="arc-field">
                <span>周期反思间隔（仅间隔模式生效；0 = 关闭）</span>
                <input class="arc-input" type="number" id="arc-cfg-reflector-interval" min="0" max="100" value="${escapeHtml(Number.isFinite(Number(settings.reflectorInterval)) ? Math.max(0, Number(settings.reflectorInterval)) : 0)}"/>
              </label>
              <label class="arc-field">
                <span>全局请求超时（秒，默认 600s）${settings.budgetPreset === 'custom' ? ' / 自定义预算' : ''}</span>
                <div style="display:flex;gap:6px;">
                  <input class="arc-input" type="number" id="arc-cfg-timeout-sec" min="10" max="3600" style="flex:1;" value="${escapeHtml(Math.max(10, Math.round((Number(settings.requestTimeoutSec) || Math.round((Number(settings.observerApiConfig?.timeoutMs) || 600000) / 1000)))))}"/>
                  <input class="arc-input" type="number" id="arc-cfg-custom-budget" style="flex:1;${settings.budgetPreset === 'custom' ? '' : 'display:none;'}" title="自定义预算词元数" value="${escapeHtml(settings.customBudgetTokens)}"/>
                </div>
              </label>
            </div>
            <div class="arc-grid-2" style="margin-top:8px;">
              <label class="arc-field">
                <span>反思计费优化模式（100% 物理反全知 · 无人数上限）</span>
                <select class="arc-select" id="arc-cfg-reflector-billing">
                  <option value="token" ${settings.reflectorBillingMode !== 'request' ? 'selected' : ''}>按量模式（Token 优先 · 极限瘦身增量输入 · 灵敏阈值 1.2）</option>
                  <option value="request" ${settings.reflectorBillingMode === 'request' ? 'selected' : ''}>按次模式（次数优先 · 高门槛攒批深吃 · 阈值 2.4，建议配几楼一填=2~4）</option>
                </select>
              </label>
              <label class="arc-field">
                <span>反思自动触发方式</span>
                <select class="arc-select" id="arc-cfg-reflector-trigger">
                  <option value="interval" ${settings.reflectorTriggerMode !== 'salience' ? 'selected' : ''}>按固定楼层间隔（0 = 仅手动反思）</option>
                  <option value="salience" ${settings.reflectorTriggerMode === 'salience' ? 'selected' : ''}>显著度事件驱动（平淡期 0 次，大事自动触发）</option>
                </select>
              </label>
            </div>
            <div class="arc-grid-3" style="margin-top:8px;">
              <label class="arc-field">
                <span>旧楼原文回捞上限楼数（1~4 楼）</span>
                <input class="arc-input" type="number" id="arc-cfg-raw-recall-floors" min="1" max="4" value="${escapeHtml(Math.max(1, Math.min(4, Math.floor(Number(settings.rawFloorRecallMaxFloors) || 2))))}"/>
              </label>
              <label class="arc-field">
                <span>单次回捞原文总字数上限（4000~40000 字）</span>
                <input class="arc-input" type="number" id="arc-cfg-raw-recall-chars" min="4000" max="40000" step="1000" value="${escapeHtml(Math.max(4000, Math.min(40000, Math.floor(Number(settings.rawFloorRecallMaxChars) || 18000))))}"/>
              </label>
              <label class="arc-field">
                <span>@D1 动态块注入角色（兼容缓存优先插件）</span>
                <select class="arc-select" id="arc-cfg-dynamic-role">
                  <option value="user" ${settings.dynamicInjectionRole !== 'system' ? 'selected' : ''}>user（推荐 · 防止双马尾等缓存拓扑误提至顶部）</option>
                  <option value="system" ${settings.dynamicInjectionRole === 'system' ? 'selected' : ''}>system（经典系统角色）</option>
                </select>
              </label>
            </div>
            <div class="arc-grid-3" style="margin-top:8px;">
              <label class="arc-field">
                <span>模式 2 查档最大轮数（已自带未归档原文）</span>
                <select class="arc-select" id="arc-cfg-subagent-turns">
                  <option value="1" ${Number(settings.subagentMaxTurns) === 1 ? 'selected' : ''}>1 轮：本地目录 + 未归档原文直出</option>
                  <option value="2" ${(Number(settings.subagentMaxTurns) || 2) === 2 ? 'selected' : ''}>2 轮：AI 精准搜远古 + 简报（推荐）</option>
                  <option value="3" ${Number(settings.subagentMaxTurns) === 3 ? 'selected' : ''}>3 轮：深度多轮探索</option>
                </select>
              </label>
              <label class="arc-field">
                <span>查档附带未归档原文上限（4千~20万字）</span>
                <input class="arc-input" type="number" id="arc-cfg-subagent-unarchived-chars" min="4000" max="200000" step="2000" value="${escapeHtml(Math.max(4000, Math.min(200000, Math.floor(Number(settings.subagentUnarchivedMaxChars) || 60000))))}"/>
              </label>
              <label class="arc-field">
                <span>自动隐藏远楼层保留最近楼数（4~100 楼）</span>
                <div style="display:flex;gap:6px;align-items:center;">
                  <input class="arc-input" type="number" id="arc-cfg-keep-recent-floors" min="4" max="100" style="flex:1;" value="${escapeHtml(Math.max(4, Math.min(100, Math.floor(Number(settings.keepRecentVisibleFloors) || 16))))}"/>
                  <button type="button" class="arc-btn" id="arc-unhide-all-floors" title="一键恢复全部由狐影笺自动隐藏的楼层">👁️ 恢复 (${controller.getAutoHiddenFloorCount()})</button>
                </div>
              </label>
            </div>
          </div>

          <div class="arc-card">
            <details id="arc-api-details" ${apiPanelOpen ? 'open' : ''}>
              <summary class="arc-card-title arc-collapsible-summary">
                <span><span class="arc-summary-chevron">▸</span>🔌 模型路由与密钥配置（分角色槽位配置）</span>
                <span class="arc-muted" style="font-weight:400;">${escapeHtml(apiSummaryText)}</span>
              </summary>

              <div class="arc-api-subtabs" role="tablist" aria-label="模型槽位切换">
                <button type="button" class="arc-api-subtab ${activeApiSubTab === 'main' ? 'active' : ''}" data-api-tab="main">
                  <span>🔎 主副 API（查档·必填）</span>
                  <span class="arc-tag ${isApiConfigured(settings.apiConfig) ? 'ok' : 'warn'}" style="margin:0;">${isApiConfigured(settings.apiConfig) ? '已填' : '待填'}</span>
                </button>
                <button type="button" class="arc-api-subtab ${activeApiSubTab === 'observer' ? 'active' : ''}" data-api-tab="observer">
                  <span>✍️ 写档 Observer</span>
                  <span class="arc-tag ${settings.observerApiConfig.useSameAsMain ? 'muted' : 'ok'}" style="margin:0;">${settings.observerApiConfig.useSameAsMain ? '复用主副' : '独立'}</span>
                </button>
                <button type="button" class="arc-api-subtab ${activeApiSubTab === 'reflector' ? 'active' : ''}" data-api-tab="reflector">
                  <span>🧠 周期反思</span>
                  <span class="arc-tag ${settings.reflectorEnabled === false ? 'muted' : (settings.reflectorApiConfig?.useSameAsObserver !== false ? 'muted' : 'ok')}" style="margin:0;">${settings.reflectorEnabled === false ? '已关' : (settings.reflectorApiConfig?.useSameAsObserver !== false ? '复用写档' : '独立')}</span>
                </button>
                <button type="button" class="arc-api-subtab ${activeApiSubTab === 'epoch' ? 'active' : ''}" data-api-tab="epoch">
                  <span>📦 宏观压缩</span>
                  <span class="arc-tag ${settings.epochCompactionEnabled === false ? 'muted' : (settings.epochApiConfig?.useSameAsReflector !== false ? 'muted' : 'ok')}" style="margin:0;">${settings.epochCompactionEnabled === false ? '已关' : (settings.epochApiConfig?.useSameAsReflector !== false ? '复用上层' : '独立')}</span>
                </button>
                <button type="button" class="arc-api-subtab ${activeApiSubTab === 'enhance' ? 'active' : ''}" data-api-tab="enhance">
                  <span>⚡ 增强槽（决策 / 向量）</span>
                  <span class="arc-tag ${(settings.decisionRouterConfig.enabled || settings.embeddingRecallConfig.enabled || settings.rerankerConfig?.enabled) ? 'ok' : 'muted'}" style="margin:0;">${(settings.decisionRouterConfig.enabled ? 1 : 0) + (settings.embeddingRecallConfig.enabled ? 1 : 0) + (settings.rerankerConfig?.enabled ? 1 : 0)}/3开</span>
                </button>
              </div>

              ${activeApiSubTab === 'main' ? `
                <div class="arc-api-pane">
                  <div class="arc-card-title">
                    <span>🔎 主副 API（默认同时用于查档、写档与建表；只需填这里就能开玩）</span>
                    <button type="button" class="arc-btn primary" id="arc-save-main-key">💾 保存配置</button>
                  </div>
                  <div class="arc-grid-2">
                    <label class="arc-field">
                      <span>通道模式</span>
                      <select class="arc-select" id="arc-api-channel">
                        <option value="direct" ${settings.apiConfig.channel === 'direct' ? 'selected' : ''}>独立 OpenAI 兼容直连</option>
                        <option value="profile" ${settings.apiConfig.channel === 'profile' ? 'selected' : ''}>复用酒馆 Connection Profile（免跨域推荐）</option>
                      </select>
                    </label>
                    <label class="arc-field">
                      <span>${settings.apiConfig.channel === 'profile' ? '酒馆连接预设 ID' : '模型名称'}</span>
                      <input class="arc-input" id="arc-api-model" list="arc-main-model-datalist" placeholder="${settings.apiConfig.channel === 'profile' ? '选择或输入预设 ID' : '如 gemini-2.5-flash / gpt-4o-mini'}" value="${escapeHtml(settings.apiConfig.channel === 'profile' ? settings.apiConfig.profileId : settings.apiConfig.model)}"/>
                      <datalist id="arc-main-model-datalist">
                        ${settings.apiConfig.channel === 'profile'
                          ? (ctx?.extensionSettings?.connectionManager?.profiles || []).map(p => `<option value="${escapeHtml(p.id || p.name || '')}">${escapeHtml(p.name || p.id || '')}</option>`).join('')
                          : fetchedMainModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                      </datalist>
                    </label>
                    <label class="arc-field">
                      <span>接口地址（Base URL）</span>
                      <input class="arc-input" id="arc-api-url" placeholder="https://api.example.com/v1" value="${escapeHtml(settings.apiConfig.baseUrl)}"/>
                    </label>
                    <label class="arc-field">
                      <span>API 密钥</span>
                      <input class="arc-input" type="password" id="arc-api-key" placeholder="sk-..." value="${escapeHtml(settings.apiConfig.apiKey)}"/>
                    </label>
                  </div>
                  ${fetchedMainModels.length > 0 && settings.apiConfig.channel !== 'profile' ? `
                    <div class="arc-toolbar" style="margin-top:8px;">
                      <span class="arc-muted">已拉取 ${fetchedMainModels.length} 个模型：</span>
                      <select class="arc-select" id="arc-fetched-model-pick">
                        <option value="">-- 快速选择模型 --</option>
                        ${fetchedMainModels.map(m => `<option value="${escapeHtml(m)}" ${settings.apiConfig.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                      </select>
                    </div>
                  ` : ''}
                  <div class="arc-toolbar" style="margin-top:8px;margin-bottom:0;">
                    <button type="button" class="arc-btn" id="arc-fetch-models">📥 拉取 /models</button>
                    <button type="button" class="arc-btn" id="arc-test-main-api">🧪 测试连接</button>
                    <span id="arc-main-api-msg" class="arc-muted">${escapeHtml(mainApiStatusMsg)}</span>
                  </div>
                </div>
              ` : ''}

              ${activeApiSubTab === 'observer' ? `
                <div class="arc-api-pane">
                  <div class="arc-api-mode-bar">
                    <div class="arc-mode-seg" role="group" aria-label="写档模型来源">
                      <button type="button" class="arc-mode-seg-btn ${settings.observerApiConfig.useSameAsMain ? 'active' : ''}" data-slot-mode="observer:inherit">🔗 复用主副 API（推荐）</button>
                      <button type="button" class="arc-mode-seg-btn ${!settings.observerApiConfig.useSameAsMain ? 'active' : ''}" data-slot-mode="observer:custom">🎛️ 单独配置写档模型</button>
                    </div>
                    ${!settings.observerApiConfig.useSameAsMain ? `<button type="button" class="arc-btn primary" id="arc-save-main-key">💾 保存写档配置</button>` : ''}
                  </div>
                  ${settings.observerApiConfig.useSameAsMain ? `
                    <div class="arc-api-inherit-hint">
                      当前写档观察员（Observer）自动复用主副 API：<strong>${escapeHtml(readModelLabel)}</strong>。<br/>
                      如需让「查档用快模型、写档填表用更强模型」或开启 SSE 流式防超时，点上方「🎛️ 单独配置写档模型」即可。
                    </div>
                  ` : `
                    <div class="arc-grid-2">
                      <label class="arc-field">
                        <span>接口地址（Base URL）</span>
                        <input class="arc-input" id="arc-obs-url" placeholder="https://api.example.com/v1" value="${escapeHtml(settings.observerApiConfig.baseUrl)}"/>
                      </label>
                      <label class="arc-field">
                        <span>API 密钥</span>
                        <input class="arc-input" type="password" id="arc-obs-key" placeholder="sk-..." value="${escapeHtml(settings.observerApiConfig.apiKey)}"/>
                      </label>
                      <label class="arc-field">
                        <span>写档模型名称</span>
                        <input class="arc-input" id="arc-obs-model" list="arc-obs-model-datalist" placeholder="Observer Model" value="${escapeHtml(settings.observerApiConfig.model)}"/>
                        <datalist id="arc-obs-model-datalist">
                          ${fetchedObsModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                        </datalist>
                      </label>
                      <label class="arc-field" style="justify-content:flex-end;">
                        <span style="display:flex;align-items:center;gap:6px;padding:6px 0;">
                          <input type="checkbox" id="arc-obs-stream" ${settings.observerApiConfig?.stream === true ? 'checked' : ''}/>
                          <span>流式传输 SSE（防中转 100s~120s 网关超时）</span>
                        </span>
                      </label>
                    </div>
                    <div class="arc-toolbar" style="margin-top:8px;margin-bottom:0;">
                      <button type="button" class="arc-btn" id="arc-fetch-obs-models">📥 拉取 /models</button>
                      <button type="button" class="arc-btn" id="arc-test-obs-api">🧪 测试连接</button>
                      ${fetchedObsModels.length > 0 ? `
                        <select class="arc-select" id="arc-fetched-obs-pick">
                          <option value="">-- 选择写档模型 (${fetchedObsModels.length}) --</option>
                          ${fetchedObsModels.map(m => `<option value="${escapeHtml(m)}" ${settings.observerApiConfig.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                        </select>
                      ` : ''}
                      <span id="arc-obs-api-msg" class="arc-muted">${escapeHtml(obsStatusMsg)}</span>
                    </div>
                  `}
                </div>
              ` : ''}

              ${activeApiSubTab === 'reflector' ? `
                <div class="arc-api-pane">
                  <div class="arc-api-mode-bar">
                    <div class="arc-mode-seg" role="group" aria-label="反思模型来源">
                      <button type="button" class="arc-mode-seg-btn ${settings.reflectorApiConfig?.useSameAsObserver !== false ? 'active' : ''}" data-slot-mode="reflector:inherit">🔗 复用写档模型（推荐）</button>
                      <button type="button" class="arc-mode-seg-btn ${settings.reflectorApiConfig?.useSameAsObserver === false ? 'active' : ''}" data-slot-mode="reflector:custom">🎛️ 单独配置反思模型</button>
                    </div>
                    ${settings.reflectorApiConfig?.useSameAsObserver === false ? `<button type="button" class="arc-btn primary" id="arc-save-refl-key">💾 保存反思模型</button>` : ''}
                  </div>
                  ${settings.reflectorApiConfig?.useSameAsObserver !== false ? `
                    <div class="arc-api-inherit-hint">
                      当前周期反思（Reflector）自动复用写档模型：<strong>${escapeHtml(settings.observerApiConfig.useSameAsMain ? readModelLabel : (settings.observerApiConfig.model || '未填'))}</strong>。${settings.reflectorEnabled === false ? '<br/>（当前已在上方开关卡片中关闭周期反思，设为 0 次调用）' : ''}
                    </div>
                  ` : `
                    <div class="arc-grid-3">
                      <label class="arc-field">
                        <span>接口地址（Base URL）</span>
                        <input class="arc-input" id="arc-refl-url" placeholder="https://api.example.com/v1" value="${escapeHtml(settings.reflectorApiConfig?.baseUrl || '')}"/>
                      </label>
                      <label class="arc-field">
                        <span>API 密钥</span>
                        <input class="arc-input" type="password" id="arc-refl-key" placeholder="sk-..." value="${escapeHtml(settings.reflectorApiConfig?.apiKey || '')}"/>
                      </label>
                      <label class="arc-field">
                        <span>反思模型名称</span>
                        <input class="arc-input" id="arc-refl-model" list="arc-refl-model-datalist" placeholder="Reflector 模型名" value="${escapeHtml(settings.reflectorApiConfig?.model || '')}"/>
                        <datalist id="arc-refl-model-datalist">
                          ${fetchedReflModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                        </datalist>
                      </label>
                    </div>
                    <div class="arc-toolbar" style="margin-top:8px;margin-bottom:0;">
                      <button type="button" class="arc-btn" id="arc-fetch-refl-models">📥 拉取 /models</button>
                      <button type="button" class="arc-btn" id="arc-test-refl-api">🧪 测试连接</button>
                      ${fetchedReflModels.length > 0 ? `
                        <select class="arc-select" id="arc-fetched-refl-pick">
                          <option value="">-- 选择反思模型 (${fetchedReflModels.length}) --</option>
                          ${fetchedReflModels.map(m => `<option value="${escapeHtml(m)}" ${settings.reflectorApiConfig?.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                        </select>
                      ` : ''}
                      <span id="arc-refl-api-msg" class="arc-muted">${escapeHtml(reflStatusMsg)}</span>
                    </div>
                  `}
                </div>
              ` : ''}

              ${activeApiSubTab === 'epoch' ? `
                <div class="arc-api-pane">
                  <div class="arc-api-mode-bar">
                    <div class="arc-mode-seg" role="group" aria-label="宏观压缩模型来源">
                      <button type="button" class="arc-mode-seg-btn ${settings.epochApiConfig?.useSameAsReflector !== false ? 'active' : ''}" data-slot-mode="epoch:inherit">🔗 复用上层模型（推荐）</button>
                      <button type="button" class="arc-mode-seg-btn ${settings.epochApiConfig?.useSameAsReflector === false ? 'active' : ''}" data-slot-mode="epoch:custom">🎛️ 单独指定高质量压缩模型</button>
                    </div>
                    ${settings.epochApiConfig?.useSameAsReflector === false ? `<button type="button" class="arc-btn primary" id="arc-save-epoch-key">💾 保存压缩模型</button>` : ''}
                  </div>
                  ${settings.epochApiConfig?.useSameAsReflector !== false ? `
                    <div class="arc-api-inherit-hint">
                      当前宏观篇章压缩（Epoch Compactor）自动复用上层模型（反思关闭时自动回退写档模型）。<br/>
                      长局几十楼才触发一次，如需单独指定高质量长上下文大模型，点上方「🎛️ 单独指定高质量压缩模型」即可。
                    </div>
                  ` : `
                    <div class="arc-grid-3">
                      <label class="arc-field">
                        <span>接口地址（Base URL）</span>
                        <input class="arc-input" id="arc-epoch-url" placeholder="https://api.example.com/v1" value="${escapeHtml(settings.epochApiConfig?.baseUrl || '')}"/>
                      </label>
                      <label class="arc-field">
                        <span>API 密钥</span>
                        <input class="arc-input" type="password" id="arc-epoch-key" placeholder="sk-..." value="${escapeHtml(settings.epochApiConfig?.apiKey || '')}"/>
                      </label>
                      <label class="arc-field">
                        <span>压缩模型名称</span>
                        <input class="arc-input" id="arc-epoch-model" list="arc-epoch-model-datalist" placeholder="推荐高质量大模型" value="${escapeHtml(settings.epochApiConfig?.model || '')}"/>
                        <datalist id="arc-epoch-model-datalist">
                          ${fetchedEpochModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                        </datalist>
                      </label>
                    </div>
                    <div class="arc-toolbar" style="margin-top:8px;margin-bottom:0;">
                      <button type="button" class="arc-btn" id="arc-fetch-epoch-models">📥 拉取 /models</button>
                      <button type="button" class="arc-btn" id="arc-test-epoch-api">🧪 测试连接</button>
                      ${fetchedEpochModels.length > 0 ? `
                        <select class="arc-select" id="arc-fetched-epoch-pick">
                          <option value="">-- 选择压缩模型 (${fetchedEpochModels.length}) --</option>
                          ${fetchedEpochModels.map(m => `<option value="${escapeHtml(m)}" ${settings.epochApiConfig?.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                        </select>
                      ` : ''}
                      <span id="arc-epoch-api-msg" class="arc-muted">${escapeHtml(epochStatusMsg)}</span>
                    </div>
                  `}
                </div>
              ` : ''}

              ${activeApiSubTab === 'enhance' ? `
                <div class="arc-grid-2">
                  <div class="arc-api-pane">
                    <div class="arc-card-title">
                      <span>⚡ 模型槽 2（可选）：快速决策路由</span>
                      <button type="button" class="arc-btn" id="arc-save-dr-key">💾 保存密钥</button>
                    </div>
                    <div class="arc-toolbar">
                      <label><input type="checkbox" id="arc-dr-enabled" ${settings.decisionRouterConfig.enabled ? 'checked' : ''}/> 启用决策路由</label>
                      <label><input type="checkbox" id="arc-dr-strict" ${settings.decisionRouterConfig.strictHaltOnError ? 'checked' : ''}/> 严格报错中断</label>
                      <select class="arc-select" id="arc-dr-provider">
                        <option value="auto" ${(settings.decisionRouterConfig.provider || 'auto') === 'auto' ? 'selected' : ''}>协议：自动</option>
                        <option value="gemini" ${settings.decisionRouterConfig.provider === 'gemini' ? 'selected' : ''}>协议：Gemini</option>
                        <option value="openai" ${settings.decisionRouterConfig.provider === 'openai' ? 'selected' : ''}>协议：OpenAI</option>
                      </select>
                    </div>
                    <div class="arc-toolbar" style="margin-top:4px;">
                      <label><input type="checkbox" id="arc-dr-send-floor-text" ${settings.decisionRouterConfig.sendFloorTextInAudit ? 'checked' : ''}/> 审核时附带原始楼层正文（默认关，防误触）</label>
                    </div>
                    <div class="arc-grid-2">
                      <input class="arc-input" id="arc-dr-url" placeholder="Base URL" value="${escapeHtml(settings.decisionRouterConfig.baseUrl || '')}"/>
                      <input class="arc-input" id="arc-dr-model" list="arc-dr-model-datalist" placeholder="Model" value="${escapeHtml(settings.decisionRouterConfig.model || '')}"/>
                      <datalist id="arc-dr-model-datalist">
                        ${fetchedDrModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                      </datalist>
                      <input class="arc-input" type="password" id="arc-dr-key" placeholder="API Key" value="${escapeHtml(settings.decisionRouterConfig.apiKey || '')}"/>
                      <div class="arc-toolbar" style="margin:0;">
                        <button type="button" class="arc-btn" id="arc-fetch-dr-models">📥 拉取</button>
                        <button type="button" class="arc-btn" id="arc-test-dr">🧪 测试</button>
                      </div>
                    </div>
                    ${fetchedDrModels.length > 0 ? `
                      <div class="arc-toolbar" style="margin-top:6px;">
                        <select class="arc-select" id="arc-fetched-dr-pick">
                          <option value="">-- 选择决策模型 (${fetchedDrModels.length}) --</option>
                          ${fetchedDrModels.map(m => `<option value="${escapeHtml(m)}" ${settings.decisionRouterConfig.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                        </select>
                      </div>
                    ` : ''}
                    ${drStatusMsg ? `<div class="arc-muted" style="margin-top:6px;">${escapeHtml(drStatusMsg)}</div>` : ''}
                  </div>

                  <div class="arc-api-pane">
                    <div class="arc-card-title">
                      <span>🧲 模型槽 3（可选）：Embedding 向量召回</span>
                      <button type="button" class="arc-btn" id="arc-save-emb-key">💾 保存密钥</button>
                    </div>
                    <div class="arc-toolbar">
                      <label><input type="checkbox" id="arc-emb-enabled" ${settings.embeddingRecallConfig.enabled ? 'checked' : ''}/> 启用向量召回</label>
                      <label><input type="checkbox" id="arc-emb-strict" ${settings.embeddingRecallConfig.strictHaltOnError ? 'checked' : ''}/> 严格报错中断</label>
                      <select class="arc-select" id="arc-emb-provider">
                        <option value="auto" ${(settings.embeddingRecallConfig.provider || 'gemini') === 'auto' ? 'selected' : ''}>协议：自动</option>
                        <option value="gemini" ${(settings.embeddingRecallConfig.provider || 'gemini') === 'gemini' ? 'selected' : ''}>协议：Gemini</option>
                        <option value="openai" ${settings.embeddingRecallConfig.provider === 'openai' ? 'selected' : ''}>协议：OpenAI</option>
                      </select>
                    </div>
                    <div class="arc-grid-2">
                      <input class="arc-input" id="arc-emb-url" placeholder="Base URL" value="${escapeHtml(settings.embeddingRecallConfig.baseUrl || '')}"/>
                      <input class="arc-input" id="arc-emb-model" list="arc-emb-model-datalist" placeholder="Embedding Model" value="${escapeHtml(settings.embeddingRecallConfig.model || '')}"/>
                      <datalist id="arc-emb-model-datalist">
                        ${fetchedEmbModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                      </datalist>
                      <input class="arc-input" type="password" id="arc-emb-key" placeholder="API Key" value="${escapeHtml(settings.embeddingRecallConfig.apiKey || '')}"/>
                      <div class="arc-toolbar" style="margin:0;">
                        <button type="button" class="arc-btn" id="arc-fetch-emb-models">📥 拉取</button>
                        <button type="button" class="arc-btn" id="arc-test-emb">🧪 测试</button>
                      </div>
                    </div>
                    ${fetchedEmbModels.length > 0 ? `
                      <div class="arc-toolbar" style="margin-top:6px;">
                        <select class="arc-select" id="arc-fetched-emb-pick">
                          <option value="">-- 选择 Embedding 模型 (${fetchedEmbModels.length}) --</option>
                          ${fetchedEmbModels.map(m => `<option value="${escapeHtml(m)}" ${settings.embeddingRecallConfig.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                        </select>
                      </div>
                    ` : ''}
                    ${embStatusMsg ? `<div class="arc-muted" style="margin-top:6px;">${escapeHtml(embStatusMsg)}</div>` : ''}
                  </div>

                  <div class="arc-api-pane">
                    <div class="arc-card-title">
                      <span>🎯 模型槽 4（可选）：Cross-Encoder Reranker 精排</span>
                      <button type="button" class="arc-btn" id="arc-save-rr-key">💾 保存密钥</button>
                    </div>
                    <div class="arc-toolbar">
                      <label><input type="checkbox" id="arc-rr-enabled" ${settings.rerankerConfig?.enabled ? 'checked' : ''}/> 启用 Cross-Encoder 精排</label>
                      <label><input type="checkbox" id="arc-rr-strict" ${settings.rerankerConfig?.strictHaltOnError ? 'checked' : ''}/> 严格报错中断</label>
                    </div>
                    <div class="arc-grid-2">
                      <input class="arc-input" id="arc-rr-url" placeholder="Base URL（如 https://api.siliconflow.cn/v1）" value="${escapeHtml(settings.rerankerConfig?.baseUrl || '')}"/>
                      <input class="arc-input" id="arc-rr-model" list="arc-rr-model-datalist" placeholder="Rerank Model（如 BAAI/bge-reranker-v2-m3）" value="${escapeHtml(settings.rerankerConfig?.model || 'BAAI/bge-reranker-v2-m3')}"/>
                      <datalist id="arc-rr-model-datalist">
                        ${fetchedRrModels.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                      </datalist>
                      <input class="arc-input" type="password" id="arc-rr-key" placeholder="API Key" value="${escapeHtml(settings.rerankerConfig?.apiKey || '')}"/>
                      <div class="arc-toolbar" style="margin:0;">
                        <button type="button" class="arc-btn" id="arc-fetch-rr-models">📥 拉取</button>
                        <button type="button" class="arc-btn" id="arc-test-rr">🧪 测试</button>
                      </div>
                    </div>
                    ${fetchedRrModels.length > 0 ? `
                      <div class="arc-toolbar" style="margin-top:6px;">
                        <select class="arc-select" id="arc-fetched-rr-pick">
                          <option value="">-- 选择 Reranker 模型 (${fetchedRrModels.length}) --</option>
                          ${fetchedRrModels.map(m => `<option value="${escapeHtml(m)}" ${settings.rerankerConfig?.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
                        </select>
                      </div>
                    ` : ''}
                    ${rrStatusMsg ? `<div class="arc-muted" style="margin-top:6px;">${escapeHtml(rrStatusMsg)}</div>` : ''}
                  </div>
                </div>
              ` : ''}
            </details>
          </div>

          <div class="arc-card">
            <details id="arc-prompt-details" ${promptPanelOpen ? 'open' : ''}>
              <summary class="arc-card-title arc-collapsible-summary">
                <span><span class="arc-summary-chevron">▸</span>📝 提示词自定义中心（全部 ${PROMPT_ITEMS.length} 个 AI 系统提示词）</span>
                <span class="arc-muted" style="font-weight:400;">${Object.values(settings.customPrompts || {}).filter(v => String(v || '').trim()).length} / ${PROMPT_ITEMS.length} 已自定义</span>
              </summary>
              <div class="arc-muted" style="margin:8px 0;">留空或与默认一致时自动使用内置提示词；修改后点下方「💾 保存全部提示词」即时生效，建议保留 JSON 输出结构说明以免解析失败。</div>
              ${PROMPT_ITEMS.map(item => {
                const customVal = String(settings.customPrompts?.[item.key] || '').trim();
                const shownVal = customVal || DEFAULT_PROMPT_MAP[item.key] || '';
                return `
                  <div style="margin-bottom:10px;padding-top:8px;border-top:1px dashed rgba(196,152,74,0.28);">
                    <div class="arc-toolbar" style="margin-bottom:4px;justify-content:space-between;">
                      <strong style="font-size:12.5px;">${escapeHtml(item.label)} ${customVal ? '<span class="arc-tag warn">已自定义</span>' : '<span class="arc-tag muted">默认</span>'}</strong>
                      <button class="arc-btn arc-prompt-reset" data-pkey="${escapeHtml(item.key)}" style="padding:2px 8px;font-size:11px;">↩️ 恢复默认</button>
                    </div>
                    <textarea class="arc-input arc-prompt-ta" ${item.id ? `id="${escapeHtml(item.id)}" ` : ''}data-pkey="${escapeHtml(item.key)}" placeholder="${escapeHtml(DEFAULT_PROMPT_MAP[item.key] || '')}" rows="5" style="width:100%;font-family:monospace;font-size:12px;line-height:1.45;resize:vertical;">${escapeHtml(shownVal)}</textarea>
                  </div>
                `;
              }).join('')}
              <div class="arc-toolbar" style="margin-top:8px;">
                <button class="arc-btn primary" id="arc-save-prompts">💾 保存全部提示词</button>
                <button class="arc-btn warn" id="arc-reset-all-prompts">↩️ 全部恢复默认</button>
                <span class="arc-muted">${escapeHtml(promptStatusMsg)}</span>
              </div>
            </details>
          </div>
        `;
      } else if (activeTab === 'observations') {
        const categories = [...new Set((ledger.observations || []).map(o => o.category).filter(Boolean))];
        const filteredObs = (ledger.observations || []).filter(o => {
          if (obsFloorFilter !== '' && String(o.sourceFloor) !== String(obsFloorFilter).trim()) return false;
          if (obsCatFilter !== 'ALL' && o.category !== obsCatFilter) return false;
          if (obsFrameFilter !== 'ALL' && (o.frame || 'present') !== obsFrameFilter) return false;
          if (obsKnownFilter.trim()) {
            const q = obsKnownFilter.trim().toLowerCase();
            if (!(o.knownBy || []).some(k => String(k).toLowerCase().includes(q))) return false;
          }
          return true;
        }).slice().sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

        body.innerHTML = `
          <div class="arc-toolbar">
            <input class="arc-input" id="arc-obs-floor" style="width:90px;" placeholder="楼层 #" value="${escapeHtml(obsFloorFilter)}"/>
            <select class="arc-select" id="arc-obs-cat">
              <option value="ALL">全部分类</option>
              ${categories.map(c => `<option value="${escapeHtml(c)}" ${obsCatFilter === c ? 'selected' : ''}>${escapeHtml(OBS_CAT_ZH[c] || c)}</option>`).join('')}
            </select>
            <select class="arc-select" id="arc-obs-frame">
              <option value="ALL">全部叙述框架</option>
              <option value="present" ${obsFrameFilter === 'present' ? 'selected' : ''}>主线现实</option>
              <option value="flashback" ${obsFrameFilter === 'flashback' ? 'selected' : ''}>回忆闪回</option>
              <option value="dream" ${obsFrameFilter === 'dream' ? 'selected' : ''}>梦境</option>
              <option value="hypothetical" ${obsFrameFilter === 'hypothetical' ? 'selected' : ''}>假设推演</option>
              <option value="ooc" ${obsFrameFilter === 'ooc' ? 'selected' : ''}>场外</option>
            </select>
            <input class="arc-input" id="arc-obs-known" placeholder="按知情者筛选..." value="${escapeHtml(obsKnownFilter)}"/>
            <button class="arc-btn primary" id="arc-add-obs">＋ 新增观察</button>
          </div>
          <div tabindex="0" role="region" aria-label="观察记录表" class="arc-table-wrapper">
          <table class="arc-table arc-table-responsive">
            <thead><tr><th>编号 / 楼层</th><th>分类 / 框架</th><th>事实摘要 & 原话校验</th><th>知情者 / 状态</th><th>操作</th></tr></thead>
            <tbody>
              ${filteredObs.map(o => `
                <tr>
                  <td data-label="编号 / 楼层"><strong>${escapeHtml(o.id)}</strong><br/><span class="arc-tag">#${o.sourceFloor ?? 0}楼</span></td>
                  <td data-label="分类 / 框架">${escapeHtml(OBS_CAT_ZH[o.category] || o.category || '事件')}<br/><span class="arc-tag muted">${escapeHtml(FRAME_ZH[o.frame || 'present'] || o.frame || '主线现实')}</span></td>
                  <td data-label="事实摘要">
                    <textarea class="arc-input arc-obs-edit" data-id="${escapeHtml(o.id)}" rows="${Math.min(5, Math.max(2, Math.ceil((o.fact || '').length / 38)))}" style="width:100%;min-height:42px;line-height:1.45;resize:vertical;white-space:pre-wrap;">${escapeHtml(o.fact || '')}</textarea>
                    ${(o.verifiedQuotes || []).map((q, qIdx) => `
                      <div class="arc-quote" style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                        <span>${q.verified !== false ? '<span class="arc-tag ok">✓ 原文核验</span>' : '<span class="arc-tag warn">? 未匹配原文</span>'} 「${escapeHtml(q.text)}」</span>
                        <button type="button" class="arc-btn danger arc-del-quote" data-obs-id="${escapeHtml(o.id)}" data-qidx="${qIdx}" data-qtext="${escapeHtml(q.text || '')}" style="padding:1px 6px;font-size:11px;flex-shrink:0;" title="从语料库删除该句原话">🗑️</button>
                      </div>
                    `).join('')}
                  </td>
                  <td data-label="知情者 / 状态">
                    <div class="arc-muted">知情: ${escapeHtml((o.knownBy || []).map(displayPeerName).join('、') || '全员')}</div>
                    ${o.pinned ? '<span class="arc-tag ok">📌 置顶</span>' : ''}
                    ${o.userLocked ? '<span class="arc-tag warn">🔒 P0锁</span>' : ''}
                  </td>
                  <td data-label="操作" class="arc-cell-actions">
                    <button type="button" class="arc-btn arc-obs-pin" data-id="${escapeHtml(o.id)}">${o.pinned ? '取消置顶' : '📌置顶'}</button>
                    <button type="button" class="arc-btn arc-obs-lock" data-id="${escapeHtml(o.id)}">${o.userLocked ? '解锁' : '🔒P0锁'}</button>
                    <button type="button" class="arc-btn danger arc-obs-refill" data-floor="${o.sourceFloor ?? 0}">✂️从此楼重填</button>
                  </td>
                </tr>
              `).join('') || '<tr><td colspan="5" style="text-align:center;" class="arc-muted">暂无观察记录</td></tr>'}
            </tbody>
          </table>
          </div>
          <div class="arc-card" style="margin-top:12px;">
            <div class="arc-card-title"><span>📚 Epoch 阶段卷宗 (${(ledger.epochs || []).length})</span></div>
            ${(ledger.epochs || []).map(ep => `
              <div style="margin-bottom:6px;font-size:12px;">
                <span class="arc-tag">${escapeHtml(ep.id)}</span>
                <span class="arc-tag muted">#${ep.startFloor}~#${ep.endFloor}</span>
                ${escapeHtml(ep.summary || '')}
              </div>
            `).join('') || '<div class="arc-muted">暂无阶段卷宗（随对话推进由 Reflector 自动压缩生成）。</div>'}
          </div>
        `;
      } else if (activeTab === 'peers') {
        const activeTiers = ['core', 'recurring', 'transient'];
        const activePeers = peersArr.filter(p => p.status !== 'dormant' && p.status !== 'deceased' && p.status !== 'merged');
        const dormantPeers = peersArr.filter(p => p.status === 'dormant');
        const deceasedPeers = peersArr.filter(p => p.status === 'deceased');
        const peerNameOf = pid => {
          if (pid === 'user') return userDisplayName;
          return ledger.peers?.[pid]?.name || pid;
        };
        const collectPeerDossier = pid => {
          const isUser = pid === 'user';
          const peerObj = isUser
            ? { id: 'user', name: userDisplayName, aliases: [], tier: 'core', status: 'active', summary: '主角本人', currentMindset: '' }
            : (ledger.peers?.[pid] || { id: pid, name: pid, aliases: [], tier: 'recurring', status: 'active' });
          const pName = peerObj.name || pid;
          const ROW_META = new Set(['sourceFloor', 'updatedFloor', 'lockedFields', 'fieldLockFloors', 'userLocked', 'updatedAt', '_fieldBackups']);

          const memories = (Array.isArray(ledger.observations) ? ledger.observations : [])
            .filter(o => o && o.fact && Array.isArray(o.knownBy) && o.knownBy.includes(pid))
            .slice()
            .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

          const tableBlocks = [];
          for (const tbl of Object.values(ledger.customTables || {})) {
            const schema = tbl?.schema;
            if (!schema || !Array.isArray(tbl.rows) || tbl.rows.length === 0) continue;
            const pk = schema.primaryKey || schema.columns?.[0]?.key || 'id';
            const cols = Array.isArray(schema.columns) ? schema.columns : [];
            const colLabelMap = new Map(cols.map(c => [c.key, c.label || c.key]));
            const matchedRows = tbl.rows.filter(r => {
              if (!r || typeof r !== 'object') return false;
              const pkVal = String(r[pk] ?? '').trim();
              const nameVal = String(r.name ?? '').trim();
              return pkVal === pid || (pName && (pkVal === pName || nameVal === pName));
            });
            for (const row of matchedRows) {
              const fields = cols
                .filter(c => c.key !== pk && c.key !== 'name' && !ROW_META.has(c.key))
                .map(c => {
                  const v = row[c.key];
                  const str = Array.isArray(v) ? v.join('、') : (v !== undefined && v !== null ? String(v).trim() : '');
                  return str ? { key: c.key, label: c.label || c.key, value: str } : null;
                })
                .filter(Boolean);
              const backups = Array.isArray(row._fieldBackups)
                ? [...row._fieldBackups]
                    .filter(b => b && Number.isFinite(b.floor))
                    .sort((a, b) => a.floor - b.floor)
                    .map(b => ({
                      floor: b.floor,
                      label: colLabelMap.get(b.field) || b.field,
                      prevValue: Array.isArray(b.prevValue) ? b.prevValue.join('、') : String(b.prevValue ?? '(空)'),
                    }))
                : [];
              if (fields.length > 0 || backups.length > 0) {
                tableBlocks.push({
                  tableId: schema.tableId,
                  tableName: schema.name || schema.tableId,
                  fields,
                  backups,
                });
              }
            }
          }

          const allRels = Array.isArray(ledger.relations) ? ledger.relations : [];
          const outRels = allRels.filter(r => r && r.fromId === pid);
          const inRels = allRels.filter(r => r && r.toId === pid);

          const peerThreads = (Array.isArray(ledger.threads) ? ledger.threads : [])
            .filter(t => {
              if (!t || !t.title) return false;
              const kb = Array.isArray(t.knownBy) ? t.knownBy : [];
              const inv = Array.isArray(t.involvedPeers) ? t.involvedPeers : [];
              return kb.includes(pid) || inv.includes(pid);
            });

          return { peer: peerObj, memories, tableBlocks, outRels, inRels, peerThreads };
        };

        const renderPeerCard = p => {
          const dSummary = collectPeerDossier(p.id);
          return `
          <div style="border-top:1px solid rgba(196,152,74,0.22);padding-top:8px;margin-top:8px;">
            <div class="arc-toolbar">
              <strong>${escapeHtml(p.name)}</strong>
              <span class="arc-tag muted">${escapeHtml(p.id)}</span>
              ${p.status === 'deceased' ? '<span class="arc-tag danger">已故</span>' : ''}
              ${p.status === 'dormant' ? '<span class="arc-tag muted">已休眠</span>' : ''}
              <span class="arc-tag">${escapeHtml((p.aliases || []).join(' / ') || '无别名')}</span>
              <button class="arc-btn primary arc-open-dossier" data-peer-id="${escapeHtml(p.id)}">📜 角色档案（经历 ${dSummary.memories.length} · 表 ${dSummary.tableBlocks.length}）</button>
              <select class="arc-select arc-peer-tier" data-id="${escapeHtml(p.id)}">
                ${activeTiers.map(t => `<option value="${t}" ${(p.tier || 'recurring') === t ? 'selected' : ''}>${TIER_ZH[t] || t}</option>`).join('')}
              </select>
              <button class="arc-btn arc-peer-lock" data-id="${escapeHtml(p.id)}">${p.userLocked ? '🔓 解除锁定' : '🔒 锁定档案'}</button>
            </div>
            <div class="arc-grid-2">
              <input class="arc-input arc-peer-summary" data-id="${escapeHtml(p.id)}" placeholder="人物概述" value="${escapeHtml(p.summary || '')}"/>
              <input class="arc-input arc-peer-mindset" data-id="${escapeHtml(p.id)}" placeholder="当前心态" value="${escapeHtml(p.currentMindset || '')}"/>
            </div>
            <div class="arc-muted" style="margin-top:4px;">
              认知边界：${(p.epistemicNotes || []).map(n => escapeHtml(n.text || n)).join(' ； ') || '暂无特殊认知盲区'}
            </div>
          </div>
        `;
        };

        const viewSwitchBar = `
          <div class="arc-toolbar" style="margin-bottom:10px;">
            <button class="arc-btn ${peersViewMode === 'graph' ? 'primary' : ''}" id="arc-peers-mode-graph">🕸️ 关系图谱</button>
            <button class="arc-btn ${peersViewMode === 'list' ? 'primary' : ''}" id="arc-peers-mode-list">📋 列表表格视图</button>
            ${peersViewMode === 'graph' ? `
              <input class="arc-input" id="arc-graph-search" style="flex:1;min-width:180px;" placeholder="输入人名、别名、阵营、身份搜索..." value="${escapeHtml(graphSearchQuery)}"/>
              <label style="display:flex;align-items:center;gap:4px;font-size:12px;white-space:nowrap;"><input type="checkbox" id="arc-graph-hide-transient" ${graphHideTransient ? 'checked' : ''}/> 仅看核心与常驻</label>
              <button class="arc-btn primary" id="arc-graph-infer-rels">✨ AI 补全关系连线</button>
              <button class="arc-btn" id="arc-graph-center-user">🎯 回到${escapeHtml(userDisplayName)}</button>
              <button class="arc-btn" id="arc-graph-reset-zoom">🔄 重置缩放</button>
            ` : ''}
          </div>
        `;

        if (peersViewMode === 'graph') {
          const graph = buildRelationGraphView({
            ledger,
            selectedPeerId: graphSelectedPeerId,
            userName: userDisplayName,
            searchQuery: graphSearchQuery,
            activeFactionFilter: graphFactionFilter,
            hideTransientAndDormant: graphHideTransient,
          });
          graphSelectedPeerId = graph.centerId;

          const focusPeer = graphSelectedPeerId === 'user' ? null : ledger.peers?.[graphSelectedPeerId];
          const allRels = Array.isArray(ledger.relations) ? ledger.relations : [];
          const outRels = allRels.filter(r => r.fromId === graphSelectedPeerId);
          const inRels = allRels.filter(r => r.toId === graphSelectedPeerId);

          const renderDirRelCard = (r, isOutgoing) => {
            const otherId = isOutgoing ? r.toId : r.fromId;
            const openKnots = (r.openKnots || []).filter(k => (k?.status || 'open') === 'open');
            const secrets = Array.isArray(r.secretsWithheld) ? r.secretsWithheld : [];
            return `
              <div class="arc-rel-dir-card ${openKnots.length > 0 ? 'has-knot' : ''}">
                <div class="arc-toolbar" style="margin-bottom:6px;">
                  <button class="arc-btn arc-graph-jump" data-peer-id="${escapeHtml(otherId)}" style="padding:2px 8px;font-size:12px;">
                    ${isOutgoing ? `➔ ${escapeHtml(peerNameOf(otherId))}` : `${escapeHtml(peerNameOf(otherId))} ➔`}
                  </button>
                  <input class="arc-input arc-rel-label" data-id="${escapeHtml(r.id)}" style="flex:1;min-width:110px;" placeholder="关系标签" value="${escapeHtml(r.label || '')}"/>
                  <button class="arc-btn arc-rel-lock" data-id="${escapeHtml(r.id)}" style="padding:2px 8px;font-size:11px;">${r.userLocked ? '🔓解锁' : '🔒P0锁'}</button>
                </div>
                <div class="arc-grid-2" style="gap:6px;">
                  <input class="arc-input arc-rel-surface" data-id="${escapeHtml(r.id)}" placeholder="表面态度" value="${escapeHtml(r.surfaceAttitude || '')}"/>
                  <input class="arc-input arc-rel-inner" data-id="${escapeHtml(r.id)}" placeholder="内心真实态度" value="${escapeHtml(r.innerAttitude || '')}"/>
                </div>
                <div style="margin-top:5px;">
                  <input class="arc-input arc-rel-arc" data-id="${escapeHtml(r.id)}" style="width:100%;" placeholder="情感演变弧光（按既有关系与真实剧情演变记录）" value="${escapeHtml(r.emotionalArc || '')}"/>
                </div>
                ${Array.isArray(r.attitudeHistory) && r.attitudeHistory.length > 0 ? `
                  <details style="margin-top:4px;">
                    <summary class="arc-muted" style="cursor:pointer;">🕰️ 过往态度演变轨迹 (${r.attitudeHistory.length} 条)</summary>
                    <div class="arc-muted" style="padding:4px 0 0 8px;line-height:1.6;">
                      ${r.attitudeHistory.map(h => `<div>#${h.floor ?? 0}楼：表「${escapeHtml(h.surfaceAttitude || '-')}」 / 里「${escapeHtml(h.innerAttitude || '-')}」</div>`).join('')}
                    </div>
                  </details>
                ` : ''}
                ${openKnots.length > 0 ? `<div class="arc-muted" style="color:#9e2a2b;margin-top:4px;font-weight:500;">🔥 未解心结: ${openKnots.map(k => escapeHtml(typeof k === 'string' ? k : (k?.desc || ''))).filter(Boolean).join('；')}</div>` : ''}
                ${secrets.length > 0 ? `<div class="arc-muted" style="color:#5c3c8c;margin-top:4px;font-weight:500;">🤫 隐瞒秘密: ${secrets.map(s => escapeHtml(typeof s === 'string' ? s : s.desc || '')).join('；')}</div>` : ''}
              </div>
            `;
          };

          body.innerHTML = `
            ${viewSwitchBar}
            <div class="arc-card">
              <div class="arc-graph-legend">
                <span class="arc-legend-pill ${graphFactionFilter === 'ALL' ? 'active' : ''}" data-faction="ALL">全部 (${graph.nodeCount})</span>
                ${graph.legendItems.map(item => `
                  <span class="arc-legend-pill ${graphFactionFilter === item.key ? 'active' : ''}" data-faction="${escapeHtml(item.key)}">
                    <span class="arc-legend-dot" style="background:${item.color};"></span>
                    ${escapeHtml(item.label)}
                  </span>
                `).join('')}
              </div>
              <div class="arc-graph-stage" id="arc-graph-stage">
                ${graph.svgHtml}
                <div class="arc-graph-hint">点击节点聚焦并查看有向关系 · 滚轮缩放 · 拖拽平移（红线=心结 · 紫虚线=隐瞒秘密）</div>
              </div>
            </div>

            <div class="arc-card">
              <div class="arc-card-title">
                <span>👤 当前聚焦：${escapeHtml(peerNameOf(graphSelectedPeerId))}</span>
                <div class="arc-action-group">
                  <button class="arc-btn primary arc-open-dossier" data-peer-id="${escapeHtml(graphSelectedPeerId)}">📜 查看 TA 的角色档案</button>
                  <button class="arc-btn" id="arc-graph-add-rel">＋ 新增从 TA 出发的有向关系</button>
                </div>
              </div>
              ${focusPeer ? renderPeerCard(focusPeer) : `<div class="arc-muted" style="margin-bottom:8px;">当前聚焦为 ${escapeHtml(userDisplayName)}（user），点击图中任意人物节点可切换中心并查看/编辑其心智档案与双向态度。</div>`}
              <div class="arc-grid-2" style="margin-top:10px;">
                <div>
                  <div style="font-weight:600;margin-bottom:6px;font-size:12.5px;">➡️ ${escapeHtml(peerNameOf(graphSelectedPeerId))} 对他人的态度（出边 · ${outRels.length}）</div>
                  ${outRels.map(r => renderDirRelCard(r, true)).join('') || '<div class="arc-muted">暂无出边关系</div>'}
                </div>
                <div>
                  <div style="font-weight:600;margin-bottom:6px;font-size:12.5px;">⬅️ 他人对 ${escapeHtml(peerNameOf(graphSelectedPeerId))} 的态度（入边 · ${inRels.length}）</div>
                  ${inRels.map(r => renderDirRelCard(r, false)).join('') || '<div class="arc-muted">暂无入边关系</div>'}
                </div>
              </div>
            </div>
          `;
        } else {
          const peerSectionsHtml = [
            ...activeTiers.map(tier => {
              const list = activePeers.filter(p => (p.tier || 'recurring') === tier);
              if (list.length === 0) return '';
              return `
                <div class="arc-card">
                  <div class="arc-card-title"><span>人物分层：${TIER_ZH[tier] || tier} (${list.length})</span></div>
                  ${list.map(renderPeerCard).join('')}
                </div>
              `;
            }),
            dormantPeers.length > 0 ? `
              <div class="arc-card">
                <div class="arc-card-title"><span>休眠人物 (${dormantPeers.length})</span></div>
                ${dormantPeers.map(renderPeerCard).join('')}
              </div>
            ` : '',
            deceasedPeers.length > 0 ? `
              <div class="arc-card">
                <div class="arc-card-title"><span>已故人物 (${deceasedPeers.length})</span></div>
                ${deceasedPeers.map(renderPeerCard).join('')}
              </div>
            ` : '',
          ].filter(Boolean).join('');

          body.innerHTML = `
            ${viewSwitchBar}
            <div class="arc-card">
              <div class="arc-card-title"><span>🔀 一键合并别名角色 (Peer Alias Merge)</span></div>
              <div class="arc-toolbar">
                <select class="arc-select" id="arc-merge-src">
                  <option value="">选择被合并角色...</option>
                  ${peersArr.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)})</option>`).join('')}
                </select>
                <span>➔ 合并入</span>
                <select class="arc-select" id="arc-merge-dst">
                  <option value="">选择目标主角色...</option>
                  ${peersArr.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)})</option>`).join('')}
                </select>
                <button class="arc-btn primary" id="arc-do-merge-peer">确认合并</button>
              </div>
            </div>

            ${peerSectionsHtml || '<div class="arc-card arc-muted">暂无人物档案。</div>'}

            <div class="arc-card">
              <div class="arc-card-title"><span>🕸️ 有向关系网 (User↔NPC & NPC↔NPC · ${(ledger.relations || []).length})</span></div>
              <table class="arc-table">
                <thead><tr><th>有向边</th><th>关系标签</th><th>表层 / 内心态度</th><th>心结 / 锁定</th></tr></thead>
                <tbody>
                  ${(ledger.relations || []).map(r => `
                    <tr>
                      <td><strong>${escapeHtml(peerNameOf(r.fromId))} ➔ ${escapeHtml(peerNameOf(r.toId))}</strong></td>
                      <td><input class="arc-input arc-rel-label" data-id="${escapeHtml(r.id)}" value="${escapeHtml(r.label || '')}"/></td>
                      <td>
                        <div class="arc-muted">表: ${escapeHtml(r.surfaceAttitude || '-')}</div>
                        <div class="arc-muted">里: ${escapeHtml(r.innerAttitude || '-')}</div>
                      </td>
                      <td>
                        <div class="arc-muted">心结: ${(r.openKnots || []).filter(k => (typeof k === 'string' ? 'open' : (k?.status || 'open')) === 'open').map(k => escapeHtml(typeof k === 'string' ? k : (k?.desc || ''))).filter(Boolean).join('；') || '无'}</div>
                        <button class="arc-btn arc-rel-lock" data-id="${escapeHtml(r.id)}">${r.userLocked ? '🔓解锁' : '🔒锁定'}</button>
                      </td>
                    </tr>
                  `).join('') || '<tr><td colspan="4" class="arc-muted" style="text-align:center;">暂无有向关系边</td></tr>'}
                </tbody>
              </table>
            </div>
          `;
        }
        if (dossierPeerId) {
          const d = collectPeerDossier(dossierPeerId);
          const p = d.peer;
          const facNames = (Array.isArray(p.factionIds) ? p.factionIds : [])
            .map(fid => (ledger.worldState?.factions || []).find(f => f.id === fid)?.name || fid)
            .filter(Boolean);
          const locName = p.currentLocationId
            ? ((ledger.worldState?.locations || []).find(l => l.id === p.currentLocationId)?.name || p.currentLocationId)
            : '';

          const dossierHtml = `
            <dialog class="arc-dossier-dialog" id="arc-dossier-backdrop" closedby="any" aria-labelledby="arc-dossier-title-text">
              <div class="arc-dossier-window">
                <div class="arc-dossier-header">
                  <div class="arc-modal-title">
                    <span id="arc-dossier-title-text">📜 角色档案 · ${escapeHtml(p.name || dossierPeerId)}</span>
                    <span class="arc-tag ok">经历 ${d.memories.length}</span>
                    <span class="arc-tag">体态/表 ${d.tableBlocks.length}</span>
                    <span class="arc-tag">关系 ${d.outRels.length + d.inRels.length}</span>
                    <span class="arc-tag warn">伏笔 ${d.peerThreads.length}</span>
                  </div>
                  <div class="arc-header-actions">
                    <button type="button" class="arc-btn primary" id="arc-dossier-add-mem" data-peer-id="${escapeHtml(dossierPeerId)}">＋ 记录专属回忆</button>
                    <button type="button" class="arc-btn" id="arc-close-dossier">← 返回</button>
                  </div>
                </div>
                <div class="arc-dossier-body">
                  <div class="arc-card">
                    <div class="arc-card-title">
                      <span>👤 基本档案与当前心境</span>
                      <span class="arc-tag muted">${escapeHtml(TIER_ZH[p.tier] || p.tier || '常驻')} · ${escapeHtml(p.id)}</span>
                    </div>
                    <div class="arc-dossier-kv"><strong>别称：</strong>${escapeHtml((p.aliases || []).join('、') || '无')}${facNames.length ? ` ｜ <strong>所属势力：</strong>${escapeHtml(facNames.join('、'))}` : ''}${locName ? ` ｜ <strong>当前位置：</strong>${escapeHtml(locName)}` : ''}</div>
                    ${p.summary ? `<div class="arc-dossier-kv"><strong>角色概要：</strong>${escapeHtml(p.summary)}</div>` : ''}
                    ${p.currentMindset ? `<div class="arc-dossier-kv"><strong>当前心境：</strong>${escapeHtml(p.currentMindset)}</div>` : ''}
                  </div>

                  <div class="arc-card">
                    <div class="arc-card-title">
                      <span>✨ 内置外貌、衣着与体态档案（不依赖建表 · 自动记录历史变化）</span>
                      <span class="arc-muted">${Array.isArray(p.appearanceHistory) && p.appearanceHistory.length > 0 ? `${p.appearanceHistory.length} 条历史演变` : '直接编辑自动加 P0 锁'}</span>
                    </div>
                    ${dossierPeerId !== 'user' ? `
                      <textarea class="arc-textarea" id="arc-dossier-appearance" data-peer-id="${escapeHtml(dossierPeerId)}" rows="${Math.min(10, Math.max(3, Math.ceil(String(p.appearance || '').length / 36)))}" placeholder="暂未记录该角色的外貌、衣着、饰物与体态特征（可在此手动填写，或随开局读世界书/后续剧情变化自动记录）...">${escapeHtml(p.appearance || '')}</textarea>
                      ${Array.isArray(p.appearanceHistory) && p.appearanceHistory.length > 0 ? `
                        <div class="arc-dossier-history">
                          <strong>🕰️ 内置体态历史演变（按楼层）：</strong>
                          ${p.appearanceHistory.slice().sort((a, b) => (a.floor ?? 0) - (b.floor ?? 0)).map(h => `<div>· #${h.floor ?? 0}楼前曾为：${escapeHtml(h.prevValue || '(空)')}</div>`).join('')}
                        </div>
                      ` : ''}
                    ` : '<div class="arc-muted">主角外貌与状态由角色卡设定及下方自定义表维护。</div>'}
                  </div>

                  <div class="arc-card">
                    <div class="arc-card-title">
                      <span>🎙️ 角色原声语料库（Voice Anchors · 防 OOC 语感参考）</span>
                      ${(() => {
                        const corpus = dossierPeerId !== 'user' ? listPeerVoiceCorpus(ledger, dossierPeerId, { activeCount: 2 }) : [];
                        return `<span class="arc-muted">共 ${corpus.length} 条原话 · 前 2 条⭐自动作为 @D1 原声锚点</span>`;
                      })()}
                    </div>
                    ${(() => {
                      if (dossierPeerId === 'user') {
                        return '<div class="arc-muted">主角不注入角色原声锚点。</div>';
                      }
                      const corpus = listPeerVoiceCorpus(ledger, dossierPeerId, { activeCount: 2 });
                      if (corpus.length === 0) {
                        return '<div class="arc-muted">暂无该角色的已核验原话语料（归档带有原文核验台词的楼层后自动收录）。</div>';
                      }
                      return corpus.map(item => `
                        <div class="arc-quote" style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
                          <span>
                            ${item.isActiveAnchor ? '<span class="arc-tag ok">⭐ 当前锚点</span>' : '<span class="arc-tag muted">候选</span>'}
                            ${Number.isFinite(item.floor) ? `<span class="arc-tag">#${item.floor}楼</span>` : ''}
                            ${item.archived ? '<span class="arc-tag muted">已归档</span>' : ''}
                            「${escapeHtml(item.fullText)}」
                          </span>
                          <button type="button" class="arc-btn danger arc-del-quote" data-obs-id="${escapeHtml(item.obsId)}" data-qidx="${item.quoteIndex}" data-qtext="${escapeHtml(item.fullText)}" style="padding:2px 8px;font-size:11px;flex-shrink:0;" title="删除该句语料（防八股）">🗑️ 删除</button>
                        </div>
                      `).join('');
                    })()}
                  </div>

                  <div class="arc-card">
                    <div class="arc-card-title">
                      <span>📋 关联自定义表汇总（含字段历史变更轨迹）</span>
                      <span class="arc-muted">${d.tableBlocks.length} 项关联记录</span>
                    </div>
                    ${d.tableBlocks.length > 0 ? d.tableBlocks.map(tb => `
                      <div style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid rgba(196,152,74,0.22);">
                        <div style="font-weight:700;font-size:12.5px;color:var(--arc-jade-deep);margin-bottom:4px;">📋 ${escapeHtml(tb.tableName)}</div>
                        ${tb.fields.map(f => `<div class="arc-dossier-kv"><strong>${escapeHtml(f.label)}：</strong>${escapeHtml(f.value)}</div>`).join('')}
                        ${tb.backups.length > 0 ? `
                          <div class="arc-dossier-history">
                            <strong>🕰️ 历史变化记录（按楼层）：</strong>
                            ${tb.backups.map(b => `<div>· #${b.floor}楼前 [${escapeHtml(b.label)}] 曾为：${escapeHtml(b.prevValue)}</div>`).join('')}
                          </div>
                        ` : ''}
                      </div>
                    `).join('') : '<div class="arc-muted">暂无该角色的体态/外貌或自定义表记录（可在 Tab 5 补齐初始行或随剧情自动记录）。</div>'}
                  </div>

                  <div class="arc-card">
                    <div class="arc-card-title">
                      <span>📜 专属个人记忆与经历时间线（仅含该角色亲历/知晓之事）</span>
                      <span class="arc-muted">共 ${d.memories.length} 条</span>
                    </div>
                    ${d.memories.length > 0 ? `
                      <div class="arc-timeline">
                        ${d.memories.map(o => `
                          <div class="arc-timeline-item">
                            <div class="arc-toolbar" style="margin-bottom:4px;">
                              <span class="arc-tag ok">#${o.sourceFloor ?? 0}楼</span>
                              <span class="arc-tag muted">${escapeHtml(OBS_CAT_ZH[o.category] || o.category || '事件')}</span>
                              ${o.frame && o.frame !== 'present' ? `<span class="arc-tag warn">${escapeHtml(FRAME_ZH[o.frame] || o.frame)}</span>` : ''}
                              ${o.pinned ? '<span class="arc-tag ok">📌 置顶</span>' : ''}
                              ${o.userLocked ? '<span class="arc-tag warn">🔒 P0锁</span>' : ''}
                              <span class="arc-muted">知情：${escapeHtml((o.knownBy || []).map(displayPeerName).join('、'))}</span>
                            </div>
                            <div style="font-size:13px;line-height:1.55;white-space:pre-wrap;">${escapeHtml(o.fact || '')}</div>
                            ${(o.verifiedQuotes || []).map((q, qIdx) => `
                              <div class="arc-quote" style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                                <span>${q.verified !== false ? '<span class="arc-tag ok">✓ 原文核验</span>' : '<span class="arc-tag warn">? 未匹配原文</span>'} 「${escapeHtml(q.text)}」</span>
                                <button type="button" class="arc-btn danger arc-del-quote" data-obs-id="${escapeHtml(o.id)}" data-qidx="${qIdx}" data-qtext="${escapeHtml(q.text || '')}" style="padding:1px 6px;font-size:11px;flex-shrink:0;" title="从语料库删除该句原话">🗑️</button>
                              </div>
                            `).join('')}
                          </div>
                        `).join('')}
                      </div>
                    ` : '<div class="arc-muted">该角色暂无独立楼层经历记录（点击右上角「＋ 记录专属回忆」可手动补充，或随剧情归档自动积累）。</div>'}
                  </div>

                  <div class="arc-grid-2">
                    <div class="arc-card" style="margin-bottom:0;">
                      <div class="arc-card-title"><span>💞 关系脉络与态度演变 (${d.outRels.length + d.inRels.length})</span></div>
                      ${[...d.outRels.map(r => ({ r, dir: 'out' })), ...d.inRels.map(r => ({ r, dir: 'in' }))].map(({ r, dir }) => {
                        const title = dir === 'out'
                          ? `${peerNameOf(r.fromId)} ➔ ${peerNameOf(r.toId)}`
                          : `${peerNameOf(r.fromId)} ➔ ${peerNameOf(r.toId)}`;
                        const knots = (r.openKnots || []).filter(k => (k?.status || 'open') === 'open');
                        return `
                          <div class="arc-rel-dir-card ${knots.length ? 'has-knot' : ''}">
                            <div style="font-weight:700;font-size:12.5px;margin-bottom:3px;">${escapeHtml(title)} <span class="arc-tag">${escapeHtml(r.label || '关联')}</span></div>
                            ${r.surfaceAttitude ? `<div class="arc-muted">表面态度：${escapeHtml(r.surfaceAttitude)}</div>` : ''}
                            ${r.innerAttitude ? `<div class="arc-muted">内心态度：${escapeHtml(r.innerAttitude)}</div>` : ''}
                            ${r.emotionalArc ? `<div class="arc-muted">情感弧光：${escapeHtml(r.emotionalArc)}</div>` : ''}
                            ${Array.isArray(r.attitudeHistory) && r.attitudeHistory.length > 0 ? `
                              <div class="arc-dossier-history">
                                <strong>历史态度演变：</strong>
                                ${r.attitudeHistory.map(h => `<div>· #${h.floor ?? 0}楼：表「${escapeHtml(h.surfaceAttitude || '-')}」/ 里「${escapeHtml(h.innerAttitude || '-')}」</div>`).join('')}
                              </div>
                            ` : ''}
                            ${knots.length ? `<div class="arc-muted" style="color:#9e2a2b;margin-top:3px;">🔥 心结：${knots.map(k => escapeHtml(typeof k === 'string' ? k : k.desc || '')).join('；')}</div>` : ''}
                          </div>
                        `;
                      }).join('') || '<div class="arc-muted">暂无关系记录</div>'}
                    </div>

                    <div class="arc-card" style="margin-bottom:0;">
                      <div class="arc-card-title"><span>🧵 关联伏笔与未完之事 (${d.peerThreads.length})</span></div>
                      ${d.peerThreads.map(t => {
                        const st = normThreadStatus(t.status);
                        return `
                          <div class="arc-rel-dir-card">
                            <div style="font-weight:600;font-size:12.5px;">
                              <span class="arc-tag ${st === 'open' || st === 'armed' ? 'warn' : 'muted'}">${escapeHtml(THREAD_STATUS_ZH[st] || st)}</span>
                              ${escapeHtml(t.title || t.id)}
                            </div>
                            ${t.detail ? `<div class="arc-muted" style="margin-top:3px;">${escapeHtml(t.detail)}</div>` : ''}
                          </div>
                        `;
                      }).join('') || '<div class="arc-muted">暂无关联伏笔</div>'}
                    </div>
                  </div>
                </div>
              </div>
            </dialog>
          `;
          body.insertAdjacentHTML('beforeend', dossierHtml);
          const dossierEl = body.querySelector('#arc-dossier-backdrop');
          if (dossierEl && typeof dossierEl.showModal === 'function' && !dossierEl.open) {
            try {
              dossierEl.showModal();
            } catch {
              dossierEl.setAttribute('open', '');
            }
          }
        }
      } else if (activeTab === 'threads') {
        const statuses = ['open', 'armed', 'dormant', 'resolved', 'dropped'];
        const peerNameOf = pid => (pid === 'user' ? userDisplayName : (ledger.peers?.[pid]?.name || pid));
        const activeKnots = [];
        const closedKnots = [];
        for (const r of ledger.relations || []) {
          for (const k of r.openKnots || []) {
            const desc = typeof k === 'string' ? k.trim() : String(k?.desc || '').trim();
            const st = typeof k === 'string' ? 'open' : (k?.status || 'open');
            if (!desc) continue;
            const entry = {
              relId: r.id,
              knotId: typeof k === 'object' ? (k.id || '') : '',
              fromName: peerNameOf(r.fromId),
              toName: peerNameOf(r.toId),
              desc,
              status: st,
              sinceFloor: typeof k === 'object' ? (k.sinceFloor ?? null) : null,
              resolvedFloor: typeof k === 'object' ? (k.resolvedFloor ?? null) : null,
              intensity: typeof k === 'object' ? (k.intensity || 'medium') : 'medium',
            };
            if (st === 'open') activeKnots.push(entry);
            else closedKnots.push(entry);
          }
        }
        body.innerHTML = `
          <div class="arc-toolbar">
            <button class="arc-btn primary" id="arc-add-thread">＋ 新增伏笔 / 心结</button>
          </div>
          <div class="arc-kanban">
            ${statuses.map(st => {
              const items = (ledger.threads || []).filter(t => normThreadStatus(t.status) === st);
              return `
                <div class="arc-kanban-col">
                  <div class="arc-kanban-hdr"><span>${THREAD_STATUS_ZH[st] || st}</span><span>${items.length}</span></div>
                  ${items.map(t => {
                    const title = t.title || t.summary || t.context || t.id;
                    const detail = t.detail || '';
                    const cues = Array.isArray(t.triggerCues) && t.triggerCues.length > 0
                      ? t.triggerCues.join('、')
                      : (t.triggerCondition || t.resolveCondition || '-');
                    const peersText = (t.involvedPeers || t.owners || []).map(displayPeerName).join('、');
                    const rawType = t.type || t.kind || 'plot_mystery';
                    return `
                    <div class="arc-card" style="padding:8px;margin-bottom:8px;">
                      <div style="font-size:12px;font-weight:600;margin-bottom:4px;">
                        <span class="arc-tag muted">${escapeHtml(THREAD_TYPE_ZH[rawType] || rawType)}</span>
                        ${escapeHtml(title)}
                      </div>
                      ${detail ? `<div class="arc-muted" style="margin-bottom:4px;">${escapeHtml(detail)}</div>` : ''}
                      <div class="arc-muted" style="margin-bottom:4px;">触发线索: ${escapeHtml(cues)}${peersText ? ` | 涉及: ${escapeHtml(peersText)}` : ''}</div>
                      <div style="display:flex;gap:4px;flex-wrap:wrap;">
                        <select class="arc-select arc-th-status" data-id="${escapeHtml(t.id)}" style="padding:2px 4px;font-size:11px;">
                          ${statuses.map(s => `<option value="${s}" ${st === s ? 'selected' : ''}>${THREAD_STATUS_ZH[s] || s}</option>`).join('')}
                        </select>
                        <button class="arc-btn arc-th-lock" data-id="${escapeHtml(t.id)}" style="padding:2px 6px;font-size:11px;">${t.userLocked ? '🔓解锁' : '🔒锁定'}</button>
                      </div>
                    </div>
                  `;
                  }).join('') || '<div class="arc-muted">空</div>'}
                </div>
              `;
            }).join('')}
          </div>
          <div class="arc-card" style="margin-top:12px;">
            <div class="arc-card-title arc-action-split">
              <span>🔥 角色关系未解心结汇总 (${activeKnots.length})</span>
              ${activeKnots.length > 0 ? '<button type="button" class="arc-btn primary" id="arc-knots-ai-cleanup" title="对照不可逆变更与纪元：已解开标为 resolved 留档、重复合并、日常待办移出">🧹 一键 AI 清理旧心结</button>' : ''}
            </div>
            ${knotCleanupStatusMsg ? `<div class="arc-muted" style="margin-bottom:8px;">${escapeHtml(knotCleanupStatusMsg)}</div>` : ''}
            ${activeKnots.length > 0 ? `
              <table class="arc-table">
                <thead><tr><th>关系方向</th><th>未解心结</th><th>张力</th><th>操作</th></tr></thead>
                <tbody>
                  ${activeKnots.map(k => `
                    <tr>
                      <td><strong>${escapeHtml(k.fromName)} ➔ ${escapeHtml(k.toName)}</strong></td>
                      <td>${escapeHtml(k.desc)}${k.sinceFloor != null ? ` <span class="arc-muted">(#${k.sinceFloor})</span>` : ''}</td>
                      <td><span class="arc-tag ${k.intensity === 'high' ? 'warn' : 'muted'}">${escapeHtml(INTENSITY_ZH[k.intensity] || k.intensity)}</span></td>
                      <td style="white-space:nowrap;">
                        <button type="button" class="arc-btn arc-knot-resolve" data-rel="${escapeHtml(k.relId)}" data-kid="${escapeHtml(k.knotId)}" data-desc="${escapeHtml(k.desc)}" style="padding:2px 6px;font-size:11px;" title="标记为已解开（保留在历史档案中）">✅解开</button>
                        <button type="button" class="arc-btn danger arc-knot-drop" data-rel="${escapeHtml(k.relId)}" data-kid="${escapeHtml(k.knotId)}" data-desc="${escapeHtml(k.desc)}" style="padding:2px 6px;font-size:11px;" title="非心结/日常待办，移出心结栏">🗑️移出</button>
                      </td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            ` : '<div class="arc-muted">当前暂无未解心结。</div>'}
            ${closedKnots.length > 0 ? `
              <details style="margin-top:10px;">
                <summary class="arc-muted" style="cursor:pointer;">📦 已解开 / 已移出心结 (${closedKnots.length})</summary>
                <table class="arc-table" style="margin-top:6px;">
                  <thead><tr><th>关系方向</th><th>内容</th><th>状态</th><th>操作</th></tr></thead>
                  <tbody>
                    ${closedKnots.slice().reverse().map(k => `
                      <tr>
                        <td class="arc-muted">${escapeHtml(k.fromName)} ➔ ${escapeHtml(k.toName)}</td>
                        <td class="arc-muted">${escapeHtml(k.desc)}</td>
                        <td><span class="arc-tag muted">${k.status === 'resolved' ? '已解开' : '已移出'}</span></td>
                        <td><button type="button" class="arc-btn arc-knot-reopen" data-rel="${escapeHtml(k.relId)}" data-kid="${escapeHtml(k.knotId)}" data-desc="${escapeHtml(k.desc)}" style="padding:2px 6px;font-size:11px;">↩️恢复</button></td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </details>
            ` : ''}
          </div>
        `;
      } else if (activeTab === 'world') {
        const ss = ledger.worldState?.sceneState || {};
        const locs = Array.isArray(ledger.worldState?.locations) ? ledger.worldState.locations : [];
        const facs = Array.isArray(ledger.worldState?.factions) ? ledger.worldState.factions : [];
        const itms = Array.isArray(ledger.worldState?.items) ? ledger.worldState.items : [];
        const ovrs = Array.isArray(ledger.worldState?.canonicalOverrides) ? ledger.worldState.canonicalOverrides : [];
        const clks = Array.isArray(ledger.worldState?.clocks) ? ledger.worldState.clocks : [];
        const epochs = Array.isArray(ledger.epochs) ? ledger.epochs : [];
        const tables = Object.values(ledger.customTables || {});
        const mvu = ledger.mvuMirror || {};
        const OVR_CAT_ZH = { death: '生死', faction: '势力', location: '地缘', status: '格局', rule: '法则' };
        const renderHistoryHtml = hist => {
          if (!Array.isArray(hist) || hist.length === 0) return '';
          return `
            <details style="margin-top:4px;">
              <summary class="arc-muted" style="cursor:pointer;font-size:11px;">📜 查看演变历史 (${hist.length} 次变更)</summary>
              <div style="margin-top:4px;padding-left:8px;border-left:2px solid var(--arc-border);font-size:11px;">
                ${hist.slice().reverse().map(h => {
                  const diffs = h?.changes && typeof h.changes === 'object'
                    ? Object.entries(h.changes).map(([k, v]) => `${k}: ${v?.from ?? '空'} → ${v?.to ?? '空'}`).join('；')
                    : `${h?.from ?? 0} → ${h?.to ?? 0}${h?.note ? ` (${h.note})` : ''}`;
                  return `<div class="arc-muted">#${h?.floor ?? 0}楼：${escapeHtml(diffs)}</div>`;
                }).join('')}
              </div>
            </details>
          `;
        };
        const renderWorldEntityList = (kind, list) => {
          if (!list.length) return '<div class="arc-muted">暂无记录，归档正文时自动收录，也可点右上角手动新增。</div>';
          return list.map(entry => {
            const metaParts = [];
            if (entry.status) metaParts.push(`状态: ${entry.status}`);
            if (entry.stance) metaParts.push(`立场: ${entry.stance}`);
            if (entry.currentActivity) metaParts.push(`动向: ${entry.currentActivity}`);
            if (entry.owner) metaParts.push(`持有者: ${displayPeerName(entry.owner)}`);
            if (entry.origin) metaParts.push(`来历: ${entry.origin}`);
            if (entry.relationsSummary) metaParts.push(`外交: ${entry.relationsSummary}`);
            return `
              <div class="arc-card" style="margin-bottom:8px;padding:10px 12px;">
                <div class="arc-action-split" style="align-items:flex-start;">
                  <div>
                    <strong>${escapeHtml(entry.name || entry.id)}</strong>
                    ${entry.userLocked ? '<span class="arc-tag gold">🔒已锁</span>' : ''}
                    ${entry.updatedFloor != null ? `<span class="arc-tag muted">#${entry.updatedFloor}楼</span>` : ''}
                    ${metaParts.length ? `<div class="arc-muted" style="margin-top:3px;">${escapeHtml(metaParts.join(' · '))}</div>` : ''}
                    ${entry.description ? `<div style="margin-top:4px;font-size:12px;">${escapeHtml(entry.description)}</div>` : ''}
                    ${renderHistoryHtml(entry.history)}
                  </div>
                  <div class="arc-action-group" style="flex-shrink:0;">
                    <button type="button" class="arc-btn arc-we-edit" data-kind="${kind}" data-id="${escapeHtml(entry.id)}" title="编辑">✏️</button>
                    <button type="button" class="arc-btn arc-we-lock" data-kind="${kind}" data-id="${escapeHtml(entry.id)}" title="切换锁定">${entry.userLocked ? '🔓' : '🔒'}</button>
                    <button type="button" class="arc-btn danger arc-we-del" data-kind="${kind}" data-id="${escapeHtml(entry.id)}" title="删除">🗑️</button>
                  </div>
                </div>
              </div>
            `;
          }).join('');
        };
        body.innerHTML = `
          <div class="arc-grid-2">
            <div class="arc-card">
              <div class="arc-card-title"><span>📍 当前场景与世界状态</span></div>
              <div class="arc-muted">时间: ${escapeHtml(ss.storyTime || '-')} | 地点: ${escapeHtml(ss.location || '-')} | 氛围: ${escapeHtml(ss.atmosphere || '-')}</div>
              <div class="arc-muted" style="margin-top:4px;">在场人物：${escapeHtml((ss.presentPeers || []).map(displayPeerName).join('、') || '-')}</div>
              <div class="arc-muted" style="margin-top:4px;">地点 (${locs.length}) · 势力 (${facs.length}) · 物品 (${itms.length}) · 既定变更 (${ovrs.length}) · 纪元 (${epochs.length})</div>
            </div>
            <div class="arc-card">
              <div class="arc-card-title"><span>📊 MVU 只读镜像（含 Delta 去重）</span></div>
              <div class="arc-muted">状态: ${mvu.detected ? `✅ 已接入 (${escapeHtml(mvu.source)}) · 已追踪 ${(mvu.trackedKeys || []).length} 个字段` : '未检测到 MVU'}</div>
              ${mvu.detected && mvu.statData && Object.keys(mvu.statData).length > 0 ? `
                <div class="arc-muted" style="margin-top:4px;">MVU 顶层域: ${Object.keys(mvu.statData).map(k => `<span class="arc-tag">${escapeHtml(k)}</span>`).join(' ')}</div>
                <details style="margin-top:6px;">
                  <summary class="arc-muted" style="cursor:pointer;">展开查看已读到的 MVU 初始/当前数据 (stat_data)</summary>
                  <pre class="arc-pre" style="max-height:180px;overflow:auto;margin-top:4px;">${escapeHtml(JSON.stringify(mvu.statData, null, 2).slice(0, 6000))}</pre>
                </details>
              ` : ''}
              <div class="arc-muted" style="margin-top:4px;">近期 Delta: ${escapeHtml((mvu.recentDeltas || []).slice(0, 4).map(d => (typeof d === 'string' ? d : (d?.formatted ?? (d?.path ? `${d.path}: ${d.before ?? ''} -> ${d.after ?? ''}` : JSON.stringify(d))))).join(' | ') || '无变化')}</div>
            </div>
          </div>

          <div class="arc-card">
            <div class="arc-card-title arc-action-split">
              <span>⚠️ 不可逆世界变更（硬覆盖开局世界书 · ${ovrs.length} 条）</span>
              <button type="button" class="arc-btn primary" id="arc-ovr-add">＋ 新增既定变更</button>
            </div>
            <div class="arc-muted" style="margin-bottom:6px;">此处条目会以最高优先级注入静态前缀顶部，明确告知写文 AI 这些现实变更已覆盖开局设定（如人物死亡、城池易主、势力覆灭）。</div>
            ${ovrs.length ? ovrs.map(o => `
              <div class="arc-action-split" style="padding:6px 8px;border-bottom:1px dashed var(--arc-border);align-items:center;">
                <div>
                  <span class="arc-tag warn">${escapeHtml(OVR_CAT_ZH[o.category] || o.category || '格局')}</span>
                  ${o.sourceFloor != null ? `<span class="arc-tag muted">#${o.sourceFloor}楼</span>` : ''}
                  <strong>${escapeHtml(o.subject || '')}</strong>：${escapeHtml(o.summary || '')}
                </div>
                <div class="arc-action-group" style="flex-shrink:0;">
                  <button type="button" class="arc-btn arc-ovr-edit" data-id="${escapeHtml(o.id)}">✏️</button>
                  <button type="button" class="arc-btn danger arc-ovr-del" data-id="${escapeHtml(o.id)}">🗑️</button>
                </div>
              </div>
            `).join('') : '<div class="arc-muted">暂无不可逆世界变更。归档重大转折时会自动提炼，也可手动添加。</div>'}
          </div>

          ${(settings.progressClocksEnabled === true || clks.length > 0) ? `
            <div class="arc-card">
              <div class="arc-card-title arc-action-split">
                <span>⏳ 离线势力进度钟（${settings.progressClocksEnabled === true ? '自动推进已开' : '自动推进已关 · 仅手动管理'} · ${clks.length} 个）</span>
                <button type="button" class="arc-btn primary" id="arc-clk-add">＋ 新建进度钟</button>
              </div>
              ${clks.length ? clks.map(c => {
                const max = Math.max(1, Number(c.max) || 4);
                const cur = Math.max(0, Math.min(max, Number(c.current) || 0));
                const pct = Math.round((cur / max) * 100);
                const statusBadge = c.status === 'triggered' ? '🔥已触发' : (c.status === 'paused' ? '⏸️暂停' : (c.status === 'cancelled' ? '✖️取消' : '推进中'));
                return `
                  <div class="arc-card" style="margin-bottom:8px;padding:10px 12px;">
                    <div class="arc-action-split" style="align-items:center;">
                      <div>
                        <strong>${escapeHtml(c.name || c.id)}</strong>
                        ${c.owner ? `<span class="arc-tag muted">${escapeHtml(c.owner)}</span>` : ''}
                        <span class="arc-tag ${c.status === 'triggered' ? 'warn' : ''}">${statusBadge} · ${cur}/${max}</span>
                      </div>
                      <div class="arc-action-group">
                        <button type="button" class="arc-btn arc-clk-step" data-id="${escapeHtml(c.id)}" data-delta="-1" title="回退1格">-1</button>
                        <button type="button" class="arc-btn primary arc-clk-step" data-id="${escapeHtml(c.id)}" data-delta="1" title="推进1格">+1</button>
                        <button type="button" class="arc-btn arc-clk-pause" data-id="${escapeHtml(c.id)}" title="暂停/恢复">${c.status === 'paused' ? '▶️' : '⏸️'}</button>
                        <button type="button" class="arc-btn danger arc-clk-del" data-id="${escapeHtml(c.id)}" title="删除">🗑️</button>
                      </div>
                    </div>
                    <div style="height:6px;background:var(--arc-border);border-radius:999px;overflow:hidden;margin:6px 0;">
                      <div style="width:${pct}%;height:100%;background:${c.status === 'triggered' ? 'var(--arc-danger)' : 'var(--arc-accent)'};transition:width .2s;"></div>
                    </div>
                    ${c.triggerEffect ? `<div class="arc-muted" style="font-size:12px;">满格后果：${escapeHtml(c.triggerEffect)}</div>` : ''}
                    ${renderHistoryHtml(c.history)}
                  </div>
                `;
              }).join('') : '<div class="arc-muted">暂无暗线进度钟。开启后归档时自动建立/推进，也可手动新建。</div>'}
            </div>
          ` : ''}

          <div class="arc-card">
            <div class="arc-card-title arc-action-split">
              <span>🌍 世界实体演化档案</span>
              ${worldSubTab !== 'epochs' ? `<button type="button" class="arc-btn primary" id="arc-we-add" data-kind="${worldSubTab}">＋ 新增${worldSubTab === 'locations' ? '地点' : (worldSubTab === 'factions' ? '势力' : '物品')}</button>` : ''}
            </div>
            <div class="arc-action-group" style="margin-bottom:10px;">
              <button type="button" class="arc-btn ${worldSubTab === 'locations' ? 'primary' : ''}" data-world-subtab="locations">🗺️ 地点 (${locs.length})</button>
              <button type="button" class="arc-btn ${worldSubTab === 'factions' ? 'primary' : ''}" data-world-subtab="factions">🏛️ 势力 (${facs.length})</button>
              <button type="button" class="arc-btn ${worldSubTab === 'items' ? 'primary' : ''}" data-world-subtab="items">🎒 物品 (${itms.length})</button>
              <button type="button" class="arc-btn ${worldSubTab === 'epochs' ? 'primary' : ''}" data-world-subtab="epochs">📜 纪元编年 (${epochs.length})</button>
            </div>
            ${worldSubTab === 'locations' ? renderWorldEntityList('locations', locs) : ''}
            ${worldSubTab === 'factions' ? renderWorldEntityList('factions', facs) : ''}
            ${worldSubTab === 'items' ? renderWorldEntityList('items', itms) : ''}
            ${worldSubTab === 'epochs' ? (epochs.length ? epochs.map(ep => `
              <div class="arc-card" style="margin-bottom:8px;padding:10px 12px;">
                <div><strong>${escapeHtml(ep.title || ep.id || '篇章')}</strong> <span class="arc-tag muted">#${ep.startFloor ?? 0}~${ep.endFloor ?? 0}楼</span></div>
                <div style="margin-top:4px;font-size:12px;">${escapeHtml(ep.summary || '')}</div>
                ${Array.isArray(ep.keyTurns) && ep.keyTurns.length ? `<div class="arc-muted" style="margin-top:3px;font-size:11px;">关键转折：${escapeHtml(ep.keyTurns.join('、'))}</div>` : ''}
                ${Array.isArray(ep.consequences) && ep.consequences.length ? `<div class="arc-muted" style="margin-top:2px;font-size:11px;">后续影响：${escapeHtml(ep.consequences.join('、'))}</div>` : ''}
              </div>
            `).join('') : '<div class="arc-muted">暂无纪元压缩篇章（当活跃观察超出预算阈值或手动压缩篇章后生成）。</div>') : ''}
          </div>

          <div class="arc-card">
            <div class="arc-card-title"><span>✨ AI 读卡建表向导（自然语言需求 + 两步预览确认）</span></div>
            <div class="arc-toolbar">
              <input class="arc-input" id="arc-wizard-req" style="flex:1;min-width:240px;" placeholder="例：帮我建一张宗门功法境界表和任务悬赏表，排除MVU已有的血量金币..."/>
              <button class="arc-btn primary" id="arc-wizard-propose">1️⃣ 生成建表提案</button>
              <button class="arc-btn" id="arc-tpl-export">📤 导出表模板</button>
              <button class="arc-btn" id="arc-tpl-import">📥 导入表模板</button>
              <button class="arc-btn" id="arc-add-table">＋ 新建空白自定义表</button>
            </div>
            ${schemaWizardStatus ? `<div class="arc-muted" style="margin-bottom:6px;">${escapeHtml(schemaWizardStatus)}</div>` : ''}
            ${schemaProposalDraft ? `
              <div class="arc-card" style="background:rgba(235, 244, 239, 0.88);">
                <div style="font-weight:600;margin-bottom:6px;">2️⃣ 提案预览（确认后写入账本）：</div>
                <pre class="arc-pre">${escapeHtml(JSON.stringify(schemaProposalDraft, null, 2))}</pre>
                <div class="arc-toolbar" style="margin-top:8px;">
                  <button class="arc-btn primary" id="arc-wizard-confirm-append">✅ 确认追加应用</button>
                  <button class="arc-btn warn" id="arc-wizard-confirm-replace">♻️ 替换同名表应用</button>
                  <button class="arc-btn" id="arc-wizard-cancel">取消</button>
                </div>
              </div>
            ` : ''}
          </div>

          ${tables.map(tbl => {
            const schema = tbl?.schema;
            if (!schema) return '';
            const tid = schema.tableId;
            const cols = Array.isArray(schema.columns) ? schema.columns : [];
            const pk = schema.primaryKey || cols[0]?.key || 'id';
            const rows = Array.isArray(tbl.rows) ? tbl.rows : [];
            const isCollapsed = collapsedTables.has(tid);
            return `
            <div class="arc-card">
              <div class="arc-card-title arc-action-split" style="margin-bottom:${isCollapsed ? '0' : '9px'};padding-bottom:${isCollapsed ? '0' : '6px'};border-bottom:${isCollapsed ? 'none' : ''};">
                <span class="arc-tbl-toggle" data-tid="${escapeHtml(tid)}" style="cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:6px;">
                  <span style="color:var(--arc-gold);font-size:12px;">${isCollapsed ? '▸' : '▾'}</span>
                  📋 ${escapeHtml(schema.name || tid)}
                  <span class="arc-tag muted">${rows.length} 行 · ${escapeHtml(tid)}</span>
                </span>
                <div class="arc-action-group">
                  <button class="arc-btn primary arc-tbl-ai-seed" data-tid="${escapeHtml(tid)}">✨ AI 补齐初始行</button>
                  <button class="arc-btn arc-tbl-add-row" data-tid="${escapeHtml(tid)}">＋ 加一行</button>
                  <button class="arc-btn arc-tbl-add-col" data-tid="${escapeHtml(tid)}">＋ 加一列</button>
                  <div class="arc-danger-zone">
                    <button class="arc-btn warn arc-tbl-clear-rows" data-tid="${escapeHtml(tid)}" style="padding:3px 8px;">🧹 清空行</button>
                    <button class="arc-btn danger arc-tbl-del" data-tid="${escapeHtml(tid)}" style="padding:3px 8px;">删除表</button>
                  </div>
                </div>
              </div>
              ${isCollapsed ? '' : `
              <div tabindex="0" role="region" aria-label="${escapeHtml(schema.name || tid)}" class="arc-table-wrapper">
              <table class="arc-table arc-table-responsive">
                <thead>
                  <tr>
                    ${cols.map(c => `<th>${escapeHtml(c.label || c.key)}${c.key !== pk ? ` <button type="button" class="arc-btn danger arc-tbl-del-col" data-tid="${escapeHtml(tid)}" data-col="${escapeHtml(c.key)}" style="padding:0 4px;font-size:10px;" title="删除此列">×</button>` : ''}</th>`).join('')}
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${rows.map((row, rowIdx) => {
                    const pkVal = String(row?.[pk] ?? '');
                    return `
                    <tr>
                      ${cols.map(c => {
                        const rawVal = row?.[c.key] ?? '';
                        const strVal = Array.isArray(rawVal) ? rawVal.join('、') : String(rawVal);
                        const colLabel = escapeHtml(c.label || c.key);
                        const isLongCol = c.key !== pk && (
                          strVal.length > 24 ||
                          strVal.includes('\n') ||
                          /外貌|体态|特征|描写|衣着|变化|记录|详情|备注|经历|detail|desc|appearance|note|record|history/i.test(`${c.key} ${c.label || ''}`)
                        );
                        if (isLongCol) {
                          const estRows = Math.min(10, Math.max(2, Math.ceil(strVal.length / 26)));
                          return `<td data-label="${colLabel}" style="min-width:240px;vertical-align:top;"><textarea class="arc-input arc-tbl-cell" data-tid="${escapeHtml(tid)}" data-pk="${escapeHtml(pkVal)}" data-col="${escapeHtml(c.key)}" rows="${estRows}" style="width:100%;min-height:48px;line-height:1.45;resize:vertical;white-space:pre-wrap;">${escapeHtml(strVal)}</textarea></td>`;
                        }
                        return `<td data-label="${colLabel}" style="vertical-align:top;"><input class="arc-input arc-tbl-cell" data-tid="${escapeHtml(tid)}" data-pk="${escapeHtml(pkVal)}" data-col="${escapeHtml(c.key)}" style="width:100%;min-width:72px;" value="${escapeHtml(strVal)}"/></td>`;
                      }).join('')}
                      <td data-label="操作" class="arc-cell-actions" style="vertical-align:top;white-space:nowrap;">
                        <button type="button" class="arc-btn arc-tbl-row-lock" data-tid="${escapeHtml(tid)}" data-pk="${escapeHtml(pkVal)}" title="${row.userLocked ? '解锁此行' : '锁定此行'}">${row.userLocked ? '🔓' : '🔒'}</button>
                        <button type="button" class="arc-btn danger arc-tbl-del-row" data-tid="${escapeHtml(tid)}" data-pk="${escapeHtml(pkVal)}" data-idx="${rowIdx}" title="删除此行">🗑️</button>
                      </td>
                    </tr>
                  `;
                  }).join('') || `<tr><td colspan="${cols.length + 1}" class="arc-muted" style="text-align:center;">暂无数据行</td></tr>`}
                </tbody>
              </table>
              </div>
              `}
            </div>
          `;
          }).join('') || '<div class="arc-card arc-muted">暂无自定义扩展表，可使用上方 AI 读卡建表向导或新建空白表。</div>'}
        `;
      } else if (activeTab === 'trace') {
        const traces = controller.getTraceLog();
        const errs = controller.getVisibleErrors();
        const diagEvents = controller.getDiagnosticEvents(25);
        const totalDiagCount = controller.getDiagnosticEvents().length;
        const debugExchanges = controller.getDebugLlmExchanges();
        body.innerHTML = `
          <div class="arc-card arc-command-deck">
            <div class="arc-card-title">
              <span>🐛 内测诊断黑匣子（自动脱敏密钥 · 导出发给开发者定位 Bug）</span>
              <span class="arc-tag">${totalDiagCount} 条事件 · ${errs.length} 条报错${debugExchanges.length ? ` · 抓包 ${debugExchanges.length} 次` : ''}</span>
            </div>
            <div class="arc-muted" style="margin-bottom:8px;">后台自动记录每次发消息拦截耗时、门控触发原因、模型调用状态与报错（跨刷新保留在本地，密钥自动脱敏）。</div>
            <label class="arc-toggle-row" style="margin-bottom:8px;padding:7px 9px;border:1px dashed var(--arc-gold-line);">
              <span class="arc-toggle-text">
                <strong>🔬 调试抓包模式（记录每次 AI 完整输入与原始回复）</strong>
                <small>仅内测调试用：开启后在内存中保留最近 20 次完整发给副 AI 的提示词与原始返回，导出 JSON 时一并打包（当前已抓包 ${debugExchanges.length} 次）</small>
              </span>
              <input type="checkbox" class="arc-toggle-input" id="arc-cfg-debug-llm" ${settings.debugLlmCapture === true ? 'checked' : ''}/>
              <span class="arc-toggle-track" aria-hidden="true"></span>
            </label>
            <div class="arc-action-group">
              <button type="button" class="arc-btn primary" id="arc-diag-download">📥 下载诊断包 (.json)</button>
              <button type="button" class="arc-btn" id="arc-diag-copy">📋 复制诊断 JSON（手机推荐）</button>
              <button type="button" class="arc-btn primary" id="arc-ledger-download" title="导出当前聊天的全部可读账本数据（角色/关系/心结/观察/世界状态/自定义表/纪元，已剔除向量数组）">💾 导出全量账本 (.json)</button>
              <button type="button" class="arc-btn" id="arc-ledger-copy" title="复制全量账本 JSON 到剪贴板">📋 复制全量账本</button>
              <button type="button" class="arc-btn" id="arc-export-wb-now" title="将当前世界与角色演化档案一次性导出为标准酒馆世界书（不自动绑定当前聊天，避免重复注入）">📚 导出为世界书副本</button>
              <button type="button" class="arc-btn danger" id="arc-diag-clear">🧹 清空历史日志</button>
            </div>
            ${diagStatusMsg ? `<div class="arc-muted" style="margin-top:8px;">${escapeHtml(diagStatusMsg)}</div>` : ''}
            ${wbSyncStatusMsg ? `<div class="arc-muted" style="margin-top:6px;">${escapeHtml(wbSyncStatusMsg)}</div>` : ''}
            <details style="margin-top:8px;">
              <summary class="arc-muted" style="cursor:pointer;">展开查看最近 ${diagEvents.length} 条黑匣子事件</summary>
              <pre class="arc-pre" style="margin-top:6px;">${escapeHtml(diagEvents.length ? JSON.stringify(diagEvents.slice().reverse(), null, 2) : '暂无黑匣子事件')}</pre>
            </details>
          </div>

          <div class="arc-card">
            <div class="arc-card-title">
              <span>🧊 静态前缀缓存状态 & 一键刷新</span>
              <button type="button" class="arc-btn primary" id="arc-refresh-static">🔄 立即刷新静态快照</button>
            </div>
            <div class="arc-stat-grid">
              <div class="arc-stat-tile">
                <span class="arc-stat-label">生效读取模式</span>
                <strong class="arc-stat-val">${escapeHtml(READ_MODE_ZH[compiled.effectiveReadMode] || compiled.effectiveReadMode)}</strong>
              </div>
              <div class="arc-stat-tile">
                <span class="arc-stat-label">冻结楼层</span>
                <strong class="arc-stat-val">#${compiled.frozenAtFloor}</strong>
              </div>
              <div class="arc-stat-tile">
                <span class="arc-stat-label">缓存复用轮数</span>
                <strong class="arc-stat-val">${compiled.reusedTurns} 轮</strong>
              </div>
              <div class="arc-stat-tile">
                <span class="arc-stat-label">静态 / 动态词元</span>
                <strong class="arc-stat-val">${compiled.staticTokens} / ${compiled.dynamicTokens}t <small class="arc-muted">(预算 ${compiled.budgetTokens})</small></strong>
              </div>
            </div>
          </div>

          <div class="arc-grid-2">
            <div class="arc-card">
              <div class="arc-card-title"><span>静态冻结宽前缀（主记忆区）</span></div>
              <pre class="arc-pre">${escapeHtml(compiled.staticText || '(空)')}</pre>
            </div>
            <div class="arc-card">
              <div class="arc-card-title"><span>动态实时注入（深度 @D${settings.injectionDepth}）</span></div>
              <pre class="arc-pre">${escapeHtml(compiled.dynamicText || '(空)')}</pre>
            </div>
          </div>

          <div class="arc-grid-2">
            <div class="arc-card">
              <div class="arc-card-title"><span>🛰️ 实时查档 / 决策路由 / 向量调用轨迹 (${traces.length})</span></div>
              <pre class="arc-pre">${escapeHtml(traces.length ? JSON.stringify(traces.slice(0, 15), null, 2) : '暂无查档轨迹')}</pre>
            </div>
            <div class="arc-card">
              <div class="arc-card-title">
                <span>🚨 显式错误诊断日志 (${errs.length})</span>
                ${errs.length ? '<button class="arc-btn" id="arc-copy-all-errs">📋 复制全部 JSON</button>' : ''}
              </div>
              <pre class="arc-pre">${escapeHtml(errs.length ? JSON.stringify(errs, null, 2) : '运行正常，无错误记录')}</pre>
            </div>
          </div>
        `;
      }

      if (prevScrollTop > 0 && body) {
        body.scrollTop = prevScrollTop;
      }

      // Bind common modal & banner handlers
      activeCloseModal = () => {
        if (isClosingModal) return;
        isClosingModal = true;
        if (activeTab === 'overview') saveOverviewForm();
        document.removeEventListener('keydown', onModalKeyDown);
        if (typeof backdrop.close === 'function' && backdrop.open) {
          backdrop.close();
        } else {
          backdrop.remove();
        }
      };
      backdrop.onbeforecloseHook = () => {
        if (activeTab === 'overview') saveOverviewForm();
      };
      backdrop.querySelector('#arc-close-modal')?.addEventListener('click', activeCloseModal);
      backdrop.querySelector('#arc-hdr-theme')?.addEventListener('change', e => {
        setUiTheme(e.target.value);
        render();
      });
      backdrop.querySelectorAll('.arc-theme-card').forEach(card => {
        card.addEventListener('click', () => {
          setUiTheme(card.dataset.themeId);
          render();
        });
      });
      backdrop.querySelector('#arc-hdr-backfill')?.addEventListener('click', async () => {
        if (activeTab === 'overview') saveOverviewForm();
        await controller.runBackfill({ batchSize: 20 });
        render();
      });
      backdrop.querySelector('#arc-hdr-refresh-static')?.addEventListener('click', async () => {
        if (activeTab === 'overview') saveOverviewForm();
        await controller.refreshStaticPrefix();
        render();
      });
      backdrop.querySelector('#arc-abort-recall')?.addEventListener('click', () => {
        controller.abortCurrentRecall();
        render();
      });
      const tabButtons = [...backdrop.querySelectorAll('.arc-tab-btn')];
      const activateTab = async (nextTab, { focusTab = false } = {}) => {
        if (!nextTab || nextTab === activeTab) return;
        if (activeTab === 'overview') saveOverviewForm();
        activeTab = nextTab;
        try {
          localStorage.setItem(TAB_PERSIST_KEY, activeTab);
        } catch {
          // ignore
        }
        const curLedger = controller.getActiveLedger();
        if (
          activeTab === 'trace' &&
          curLedger &&
          curLedger.staticPrefixSnapshot === null &&
          controller.getSettings().autoRefreshStaticPrefix !== false
        ) {
          await controller.refreshStaticPrefix();
        }
        render({ resetScroll: true });
        if (focusTab) {
          const activeBtn = backdrop.querySelector(`.arc-tab-btn[data-tab="${activeTab}"]`);
          activeBtn?.focus();
          activeBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
        }
      };
      tabButtons.forEach((btn, idx) => {
        btn.addEventListener('click', () => {
          void activateTab(btn.dataset.tab);
        });
        btn.addEventListener('keydown', e => {
          let targetIdx = null;
          if (e.key === 'ArrowRight') targetIdx = (idx + 1) % tabButtons.length;
          else if (e.key === 'ArrowLeft') targetIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
          else if (e.key === 'Home') targetIdx = 0;
          else if (e.key === 'End') targetIdx = tabButtons.length - 1;
          if (targetIdx !== null) {
            e.preventDefault();
            void activateTab(tabButtons[targetIdx].dataset.tab, { focusTab: true });
          }
        });
      });

      backdrop.querySelector('#arc-conflict-local')?.addEventListener('click', async () => {
        await controller.resolveConflict('local');
        render();
      });
      backdrop.querySelector('#arc-conflict-remote')?.addEventListener('click', async () => {
        await controller.resolveConflict('remote');
        render();
      });
      backdrop.querySelector('#arc-dirty-refill')?.addEventListener('click', async e => {
        await controller.triggerTruncateRefill(Number(e.currentTarget.dataset.floor || 0));
        render();
      });
      backdrop.querySelector('#arc-dirty-ignore')?.addEventListener('click', () => {
        controller.dismissDirtyBanner();
        render();
      });
      backdrop.querySelector('#arc-undo-delete')?.addEventListener('click', async () => {
        await controller.undoLastDeleteTruncate();
        render();
      });
      backdrop.querySelector('#arc-clear-errs')?.addEventListener('click', () => {
        controller.clearVisibleErrors();
        render();
      });
      backdrop.querySelector('#arc-copy-err-json')?.addEventListener('click', () => {
        const errs = controller.getVisibleErrors();
        navigator.clipboard?.writeText?.(JSON.stringify(errs[errs.length - 1], null, 2));
      });
      backdrop.querySelector('#arc-copy-all-errs')?.addEventListener('click', () => {
        navigator.clipboard?.writeText?.(JSON.stringify(controller.getVisibleErrors(), null, 2));
      });
      backdrop.querySelector('#arc-purge-m0')?.addEventListener('click', async () => {
        await controller.purgeLegacyMetadata();
        render();
      });
      backdrop.querySelector('#arc-banner-enable-takeover')?.addEventListener('click', async () => {
        controller.updateSettings({ enabled: true });
        syncEntryPointVisibility();
        await controller.syncWaterlineNow();
        render();
      });
      backdrop.querySelector('#arc-banner-reload-page')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        if (btn) {
          btn.disabled = true;
          btn.textContent = '⏳ 正在清理缓存并刷新...';
        }
        await hardReloadAfterUpdate();
      });
      backdrop.querySelector('#arc-banner-install-update')?.addEventListener('click', async () => {
        updateStatusMsg = '⏳ 正在拉取插件更新...';
        render();
        const res = await controller.installPluginUpdate();
        if (res?.ok && res.updated) {
          updateStatusMsg = `${res.message} 正在清理缓存并自动刷新...`;
          render();
          setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
          return;
        }
        updateStatusMsg = res?.ok ? res.message : `❌ ${res?.error || '更新失败'}`;
        render();
      });

      // Tab 1 handlers
      const saveOverviewForm = () => {
        if (!backdrop.querySelector('#arc-cfg-enabled')) return;
        const prev = controller.getSettings();
        const timeoutSec = Math.max(10, Math.min(3600, Math.floor(Number(backdrop.querySelector('#arc-cfg-timeout-sec')?.value) || prev.requestTimeoutSec || 600)));
        const timeoutMs = timeoutSec * 1000;

        const patch = {
          enabled: Boolean(backdrop.querySelector('#arc-cfg-enabled')?.checked),
          readMode: backdrop.querySelector('#arc-cfg-readmode')?.value || prev.readMode || 'hybrid_subagent',
          budgetPreset: backdrop.querySelector('#arc-cfg-budget')?.value || prev.budgetPreset || 'standard',
          customBudgetTokens: Number(backdrop.querySelector('#arc-cfg-custom-budget')?.value) || prev.customBudgetTokens || 18000,
          subagentGateMode: backdrop.querySelector('#arc-cfg-gate')?.value || prev.subagentGateMode || 'auto',
          subagentMaxTurns: Math.max(1, Math.min(3, Math.floor(Number(backdrop.querySelector('#arc-cfg-subagent-turns')?.value) || prev.subagentMaxTurns || 2))),
          subagentUnarchivedMaxChars: Math.max(4000, Math.min(200000, Math.floor(Number(backdrop.querySelector('#arc-cfg-subagent-unarchived-chars')?.value) || prev.subagentUnarchivedMaxChars || 60000))),
          subagentMvuGate: backdrop.querySelector('#arc-cfg-mvu-gate') ? Boolean(backdrop.querySelector('#arc-cfg-mvu-gate').checked) : (prev.subagentMvuGate !== false),
          haltOnSubagentError: backdrop.querySelector('#arc-cfg-halt-subagent-err') ? Boolean(backdrop.querySelector('#arc-cfg-halt-subagent-err').checked) : (prev.haltOnSubagentError !== false),
          autoHideArchivedFloors: backdrop.querySelector('#arc-cfg-auto-hide') ? Boolean(backdrop.querySelector('#arc-cfg-auto-hide').checked) : (prev.autoHideArchivedFloors === true),
          keepRecentVisibleFloors: Math.max(4, Math.min(100, Math.floor(Number(backdrop.querySelector('#arc-cfg-keep-recent-floors')?.value) || prev.keepRecentVisibleFloors || 16))),
          useNativeRegex: Boolean(backdrop.querySelector('#arc-cfg-native-regex')?.checked),
          rawFloorRecallEnabled: backdrop.querySelector('#arc-cfg-raw-recall') ? Boolean(backdrop.querySelector('#arc-cfg-raw-recall').checked) : (prev.rawFloorRecallEnabled !== false),
          consistencyLinterEnabled: backdrop.querySelector('#arc-consistency-linter-enabled') ? Boolean(backdrop.querySelector('#arc-consistency-linter-enabled').checked) : (prev.consistencyLinterEnabled !== false),
          voiceAnchorsEnabled: backdrop.querySelector('#arc-voice-anchors-enabled') ? Boolean(backdrop.querySelector('#arc-voice-anchors-enabled').checked) : (prev.voiceAnchorsEnabled !== false),
          dynamicInjectionRole: backdrop.querySelector('#arc-cfg-dynamic-role')?.value === 'system' ? 'system' : (backdrop.querySelector('#arc-cfg-dynamic-role') ? 'user' : (prev.dynamicInjectionRole || 'user')),
          rawFloorRecallMaxFloors: Math.max(1, Math.min(4, Math.floor(Number(backdrop.querySelector('#arc-cfg-raw-recall-floors')?.value) || prev.rawFloorRecallMaxFloors || 2))),
          rawFloorRecallMaxChars: Math.max(4000, Math.min(40000, Math.floor(Number(backdrop.querySelector('#arc-cfg-raw-recall-chars')?.value) || prev.rawFloorRecallMaxChars || 18000))),
          autoArchiveEnabled: Boolean(backdrop.querySelector('#arc-cfg-auto-archive')?.checked),
          archiveEveryNFloors: Math.max(1, Math.min(50, Math.floor(Number(backdrop.querySelector('#arc-cfg-archive-every')?.value) || prev.archiveEveryNFloors || 1))),
          skipLatestFloor: Boolean(backdrop.querySelector('#arc-cfg-skip-latest')?.checked),
          autoRefreshStaticPrefix: Boolean(backdrop.querySelector('#arc-cfg-auto-refresh-static')?.checked),
          observerWorldbookInit: Boolean(backdrop.querySelector('#arc-cfg-observer-wb-init')?.checked),
          progressClocksEnabled: backdrop.querySelector('#arc-cfg-progress-clocks') ? Boolean(backdrop.querySelector('#arc-cfg-progress-clocks').checked) : (prev.progressClocksEnabled === true),
          autoCheckUpdate: backdrop.querySelector('#arc-cfg-auto-check-update') ? Boolean(backdrop.querySelector('#arc-cfg-auto-check-update').checked) : (prev.autoCheckUpdate !== false),
          autoInstallUpdate: backdrop.querySelector('#arc-cfg-auto-install-update') ? Boolean(backdrop.querySelector('#arc-cfg-auto-install-update').checked) : (prev.autoInstallUpdate === true),
          showFloatingOrb: backdrop.querySelector('#arc-cfg-show-orb') ? Boolean(backdrop.querySelector('#arc-cfg-show-orb').checked) : (prev.showFloatingOrb !== false),
          showWandMenuEntry: backdrop.querySelector('#arc-cfg-show-wand') ? Boolean(backdrop.querySelector('#arc-cfg-show-wand').checked) : (prev.showWandMenuEntry !== false),
          reflectorEnabled: backdrop.querySelector('#arc-reflector-enabled') ? Boolean(backdrop.querySelector('#arc-reflector-enabled').checked) : (prev.reflectorEnabled !== false),
          reflectorBillingMode: backdrop.querySelector('#arc-cfg-reflector-billing')?.value === 'request' ? 'request' : (backdrop.querySelector('#arc-cfg-reflector-billing') ? 'token' : (prev.reflectorBillingMode || 'token')),
          reflectorTriggerMode: backdrop.querySelector('#arc-cfg-reflector-trigger')?.value === 'salience' ? 'salience' : (backdrop.querySelector('#arc-cfg-reflector-trigger') ? 'interval' : (prev.reflectorTriggerMode || 'interval')),
          epochCompactionEnabled: backdrop.querySelector('#arc-epoch-enabled') ? Boolean(backdrop.querySelector('#arc-epoch-enabled').checked) : (prev.epochCompactionEnabled !== false),
          reflectorInterval: Math.max(0, Math.min(100, Math.floor(Number(backdrop.querySelector('#arc-cfg-reflector-interval')?.value) || 0))),
          requestTimeoutSec: timeoutSec,
          customPrompts: (() => {
            const nextPrompts = { ...(prev.customPrompts || {}) };
            backdrop.querySelectorAll('.arc-prompt-ta').forEach(ta => {
              const k = ta.dataset.pkey;
              if (!k) return;
              const val = ta.value.trim();
              const def = String(DEFAULT_PROMPT_MAP[k] || '').trim();
              nextPrompts[k] = (!val || val === def) ? '' : val;
            });
            return nextPrompts;
          })(),
        };

        // Only update API slots whose inputs are currently mounted in the active sub-tab
        if (backdrop.querySelector('#arc-api-url')) {
          const channel = backdrop.querySelector('#arc-api-channel')?.value || 'direct';
          const modelOrProfile = backdrop.querySelector('#arc-api-model')?.value?.trim() || '';
          patch.apiConfig = {
            channel,
            baseUrl: backdrop.querySelector('#arc-api-url')?.value?.trim() || '',
            apiKey: backdrop.querySelector('#arc-api-key')?.value?.trim() || '',
            timeoutMs,
            ...(channel === 'profile' ? { profileId: modelOrProfile } : { model: modelOrProfile }),
          };
        } else {
          patch.apiConfig = { timeoutMs };
        }

        if (backdrop.querySelector('#arc-obs-url')) {
          patch.observerApiConfig = {
            useSameAsMain: false,
            timeoutMs,
            baseUrl: backdrop.querySelector('#arc-obs-url')?.value?.trim() || '',
            apiKey: backdrop.querySelector('#arc-obs-key')?.value?.trim() || '',
            model: backdrop.querySelector('#arc-obs-model')?.value?.trim() || '',
            stream: Boolean(backdrop.querySelector('#arc-obs-stream')?.checked),
          };
        } else {
          patch.observerApiConfig = { timeoutMs };
        }

        if (backdrop.querySelector('#arc-refl-url')) {
          patch.reflectorApiConfig = {
            useSameAsObserver: false,
            timeoutMs,
            baseUrl: backdrop.querySelector('#arc-refl-url')?.value?.trim() || '',
            apiKey: backdrop.querySelector('#arc-refl-key')?.value?.trim() || '',
            model: backdrop.querySelector('#arc-refl-model')?.value?.trim() || '',
          };
        } else {
          patch.reflectorApiConfig = { timeoutMs };
        }

        if (backdrop.querySelector('#arc-epoch-url')) {
          patch.epochApiConfig = {
            useSameAsReflector: false,
            timeoutMs,
            baseUrl: backdrop.querySelector('#arc-epoch-url')?.value?.trim() || '',
            apiKey: backdrop.querySelector('#arc-epoch-key')?.value?.trim() || '',
            model: backdrop.querySelector('#arc-epoch-model')?.value?.trim() || '',
          };
        } else {
          patch.epochApiConfig = { timeoutMs };
        }

        if (backdrop.querySelector('#arc-dr-url')) {
          patch.decisionRouterConfig = {
            enabled: Boolean(backdrop.querySelector('#arc-dr-enabled')?.checked),
            strictHaltOnError: Boolean(backdrop.querySelector('#arc-dr-strict')?.checked),
            sendFloorTextInAudit: Boolean(backdrop.querySelector('#arc-dr-send-floor-text')?.checked),
            provider: backdrop.querySelector('#arc-dr-provider')?.value || 'auto',
            baseUrl: backdrop.querySelector('#arc-dr-url')?.value?.trim() || '',
            model: backdrop.querySelector('#arc-dr-model')?.value?.trim() || '',
            apiKey: backdrop.querySelector('#arc-dr-key')?.value?.trim() || '',
            timeoutMs,
          };
        }

        if (backdrop.querySelector('#arc-emb-url')) {
          patch.embeddingRecallConfig = {
            enabled: Boolean(backdrop.querySelector('#arc-emb-enabled')?.checked),
            strictHaltOnError: Boolean(backdrop.querySelector('#arc-emb-strict')?.checked),
            provider: backdrop.querySelector('#arc-emb-provider')?.value || 'gemini',
            baseUrl: backdrop.querySelector('#arc-emb-url')?.value?.trim() || '',
            model: backdrop.querySelector('#arc-emb-model')?.value?.trim() || '',
            apiKey: backdrop.querySelector('#arc-emb-key')?.value?.trim() || '',
            timeoutMs,
          };
        }

        if (backdrop.querySelector('#arc-rr-url')) {
          patch.rerankerConfig = {
            enabled: Boolean(backdrop.querySelector('#arc-rr-enabled')?.checked),
            strictHaltOnError: Boolean(backdrop.querySelector('#arc-rr-strict')?.checked),
            baseUrl: backdrop.querySelector('#arc-rr-url')?.value?.trim() || '',
            model: backdrop.querySelector('#arc-rr-model')?.value?.trim() || DEFAULT_RERANKER_CONFIG.model,
            apiKey: backdrop.querySelector('#arc-rr-key')?.value?.trim() || '',
            timeoutMs: Math.min(timeoutMs, 120000),
          };
        }

        controller.updateSettings(patch);
        syncEntryPointVisibility();
      };

      backdrop.querySelector('#arc-save-all-cfg')?.addEventListener('click', async () => {
        saveOverviewForm();
        await controller.syncWaterlineNow();
        mainApiStatusMsg = '✅ 全部配置与密钥已保存';
        render();
      });
      const triggerOneClick = async mode => {
        saveOverviewForm();
        oneClickStatusMsg = '⏳ 正在启动一键流程...';
        render();
        const res = await controller.runOneClickSetup({
          mode,
          batchSize: 20,
          onProgress: () => {
            render();
          },
        });
        oneClickStatusMsg = res?.ok ? res.summary : `❌ ${res?.error || '一键流程未完成'}`;
        render();
      };
      backdrop.querySelector('#arc-oneclick-new')?.addEventListener('click', () => {
        void triggerOneClick('new');
      });
      backdrop.querySelector('#arc-oneclick-takeover')?.addEventListener('click', () => {
        void triggerOneClick('takeover');
      });
      backdrop.querySelector('#arc-save-prompts')?.addEventListener('click', () => {
        saveOverviewForm();
        promptStatusMsg = '✅ 提示词配置已保存';
        render();
      });
      backdrop.querySelector('#arc-reset-all-prompts')?.addEventListener('click', () => {
        controller.updateSettings({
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
        });
        promptStatusMsg = `✅ 全部 ${PROMPT_ITEMS.length} 个提示词已恢复为内置默认`;
        render();
      });
      backdrop.querySelectorAll('.arc-prompt-reset').forEach(btn => {
        btn.addEventListener('click', () => {
          const k = btn.dataset.pkey;
          if (!k) return;
          const ta = backdrop.querySelector(`.arc-prompt-ta[data-pkey="${k}"]`);
          if (ta) ta.value = DEFAULT_PROMPT_MAP[k] || '';
          saveOverviewForm();
          promptStatusMsg = `✅ 已恢复默认提示词 (${k})`;
          render();
        });
      });
      backdrop.querySelector('#arc-api-details')?.addEventListener('toggle', e => {
        apiPanelOpen = Boolean(e.currentTarget?.open);
      });
      backdrop.querySelectorAll('.arc-api-subtab').forEach(btn => {
        btn.addEventListener('click', () => {
          saveOverviewForm();
          activeApiSubTab = btn.dataset.apiTab || 'main';
          render();
        });
      });
      backdrop.querySelectorAll('.arc-mode-seg-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          saveOverviewForm();
          const [slot, mode] = String(btn.dataset.slotMode || '').split(':');
          const isInherit = mode === 'inherit';
          if (slot === 'observer') {
            controller.updateSettings({ observerApiConfig: { useSameAsMain: isInherit } });
          } else if (slot === 'reflector') {
            controller.updateSettings({ reflectorApiConfig: { useSameAsObserver: isInherit } });
          } else if (slot === 'epoch') {
            controller.updateSettings({ epochApiConfig: { useSameAsReflector: isInherit } });
          }
          render();
        });
      });
      backdrop.querySelector('#arc-check-update-btn')?.addEventListener('click', async () => {
        const curStatus = controller.getRuntimeStatus();
        if (curStatus.updateInfo?.hasUpdate) {
          updateStatusMsg = '⏳ 正在拉取最新更新...';
          render();
          const res = await controller.installPluginUpdate();
          if (res?.ok && res.updated) {
            updateStatusMsg = `${res.message} 正在清理缓存并自动刷新...`;
            render();
            setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
            return;
          }
          updateStatusMsg = res?.ok ? res.message : `❌ ${res?.error || '更新失败'}`;
          render();
          return;
        }
        updateStatusMsg = '⏳ 正在检查插件更新...';
        render();
        const info = await controller.checkForPluginUpdate({ force: true });
        if (!info?.ok) {
          updateStatusMsg = `⚠️ 检查更新失败：${info?.error || '请确认是通过酒馆 Git 扩展安装的插件'}`;
        } else if (info.justUpdated) {
          updateStatusMsg = '✅ 已自动拉取最新更新，正在清理缓存并自动刷新...';
          render();
          setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
          return;
        } else if (info.hasUpdate) {
          updateStatusMsg = `🆕 发现新版本（分支 ${info.currentBranchName || 'main'}），点击上方「⬇️ 一键更新」即可更新。`;
        } else {
          updateStatusMsg = `✅ 当前已是最新版本${info.currentCommitHash ? ` (${info.currentCommitHash.slice(0, 7)})` : ''}。`;
        }
        render();
      });
      backdrop.querySelector('#arc-prompt-details')?.addEventListener('toggle', e => {
        promptPanelOpen = Boolean(e.currentTarget?.open);
      });
      for (const sel of ['#arc-cfg-show-orb', '#arc-cfg-show-wand']) {
        backdrop.querySelector(sel)?.addEventListener('change', e => {
          const orbEl = backdrop.querySelector('#arc-cfg-show-orb');
          const wandEl = backdrop.querySelector('#arc-cfg-show-wand');
          if (orbEl && wandEl && !orbEl.checked && !wandEl.checked) {
            // Enforce at least one quick entry remains enabled (in addition to the permanent Extensions panel entry)
            e.target.checked = true;
            alert('悬浮球与魔法棒快捷入口至少保留一个，以免找不到入口（酒馆顶部「扩展」列表中也始终保留入口）。');
            return;
          }
          saveOverviewForm();
          syncEntryPointVisibility();
          render();
        });
      }
      for (const sel of ['#arc-cfg-enabled', '#arc-cfg-readmode', '#arc-cfg-budget', '#arc-cfg-gate', '#arc-cfg-subagent-turns', '#arc-cfg-subagent-unarchived-chars', '#arc-cfg-mvu-gate', '#arc-cfg-halt-subagent-err', '#arc-cfg-auto-hide', '#arc-cfg-keep-recent-floors', '#arc-cfg-native-regex', '#arc-cfg-raw-recall', '#arc-consistency-linter-enabled', '#arc-voice-anchors-enabled', '#arc-cfg-dynamic-role', '#arc-cfg-raw-recall-floors', '#arc-cfg-raw-recall-chars', '#arc-cfg-auto-archive', '#arc-reflector-enabled', '#arc-cfg-reflector-billing', '#arc-cfg-reflector-trigger', '#arc-epoch-enabled', '#arc-cfg-archive-every', '#arc-cfg-skip-latest', '#arc-cfg-auto-refresh-static', '#arc-cfg-observer-wb-init', '#arc-cfg-auto-sync-wb', '#arc-cfg-auto-check-update', '#arc-cfg-auto-install-update', '#arc-obs-stream', '#arc-cfg-reflector-interval', '#arc-cfg-timeout-sec']) {
        backdrop.querySelector(sel)?.addEventListener('change', async () => {
          saveOverviewForm();
          await controller.syncWaterlineNow();
          render();
        });
      }
      backdrop.querySelector('#arc-unhide-all-floors')?.addEventListener('click', () => {
        const restored = controller.unhideAllAutoHiddenFloors();
        wbSyncStatusMsg = restored > 0
          ? `✅ 已恢复 ${restored} 层自动隐藏楼层（不影响你手动隐藏的楼层）。`
          : 'ℹ️ 当前没有由狐影笺自动隐藏的楼层。';
        render();
      });
      backdrop.querySelector('#arc-save-main-key')?.addEventListener('click', () => {
        saveOverviewForm();
        mainApiStatusMsg = '✅ 副 API 密钥与配置已保存';
        render();
      });
      backdrop.querySelector('#arc-save-dr-key')?.addEventListener('click', () => {
        saveOverviewForm();
        drStatusMsg = '✅ 决策槽密钥与配置已保存';
        render();
      });
      backdrop.querySelector('#arc-save-emb-key')?.addEventListener('click', () => {
        saveOverviewForm();
        embStatusMsg = '✅ 向量槽密钥与配置已保存';
        render();
      });
      backdrop.querySelector('#arc-save-rr-key')?.addEventListener('click', () => {
        saveOverviewForm();
        rrStatusMsg = '✅ 精排槽密钥与配置已保存';
        render();
      });
      backdrop.querySelector('#arc-api-channel')?.addEventListener('change', () => {
        saveOverviewForm();
        render();
      });
      backdrop.querySelector('#arc-obs-same')?.addEventListener('change', () => {
        saveOverviewForm();
        render();
      });
      backdrop.querySelector('#arc-refl-same')?.addEventListener('change', () => {
        saveOverviewForm();
        render();
      });
      backdrop.querySelector('#arc-epoch-same')?.addEventListener('change', () => {
        saveOverviewForm();
        render();
      });
      backdrop.querySelector('#arc-save-epoch-key')?.addEventListener('click', () => {
        saveOverviewForm();
        epochStatusMsg = '✅ 宏观压缩模型已保存';
        render();
      });
      backdrop.querySelector('#arc-fetch-epoch-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        epochStatusMsg = '⏳ 正在拉取压缩 /models...';
        render();
        try {
          const models = await controller.fetchSlotModels('epoch');
          fetchedEpochModels = Array.isArray(models) ? models : [];
          epochStatusMsg = fetchedEpochModels.length > 0 ? `✅ 拉取成功 (${fetchedEpochModels.length} 个模型)` : '⚠️ 返回模型列表为空';
        } catch (err) {
          epochStatusMsg = `❌ 拉取失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-fetched-epoch-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-epoch-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        epochStatusMsg = `✅ 已选压缩模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-test-epoch-api')?.addEventListener('click', async () => {
        saveOverviewForm();
        epochStatusMsg = '⏳ 正在测试压缩模型...';
        render();
        const res = await controller.testSlotConnection('epoch');
        epochStatusMsg = res.ok ? `✅ 压缩模型正常 (${res.latencyMs}ms)` : `❌ 失败: ${res.error}`;
        render();
      });
      backdrop.querySelector('#arc-save-refl-key')?.addEventListener('click', () => {
        saveOverviewForm();
        reflStatusMsg = '✅ 反思分流模型已保存';
        render();
      });
      backdrop.querySelector('#arc-fetch-refl-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        reflStatusMsg = '⏳ 正在拉取反思 /models...';
        render();
        try {
          const models = await controller.fetchSlotModels('reflector');
          fetchedReflModels = Array.isArray(models) ? models : [];
          reflStatusMsg = fetchedReflModels.length > 0 ? `✅ 拉取成功 (${fetchedReflModels.length} 个模型)` : '⚠️ 返回模型列表为空';
        } catch (err) {
          reflStatusMsg = `❌ 拉取失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-fetched-refl-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-refl-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        reflStatusMsg = `✅ 已选反思模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-test-refl-api')?.addEventListener('click', async () => {
        saveOverviewForm();
        reflStatusMsg = '⏳ 正在测试反思模型...';
        render();
        const res = await controller.testSlotConnection('reflector');
        reflStatusMsg = res.ok ? `✅ 反思模型正常 (${res.latencyMs}ms)` : `❌ 失败: ${res.error}`;
        render();
      });
      backdrop.querySelector('#arc-run-manual-reflector')?.addEventListener('click', async e => {
        saveOverviewForm();
        const btn = e.currentTarget;
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = '⏳ 反思中...';
        try {
          const res = await controller.runManualReflector({ onlyTouchedPeers: true });
          if (res?.disabled) {
            btn.disabled = false;
            btn.textContent = orig;
          } else if (res?.error) {
            alert(`反思失败: ${res.error}`);
          } else {
            alert(res?.ran
              ? `反思完成：更新关系 ${res.updatedRelations || 0} 条，无新增异常角色 ${(res.noNewAnomalyPeers || []).length} 位${res.createdEpochId ? `，生成篇章 ${res.createdEpochId}` : ''}`
              : '本次无需要反思的新出场角色或未触发更新。');
          }
          render();
        } catch (err) {
          alert(`反思失败: ${err.message}`);
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
      backdrop.querySelector('#arc-manual-epoch-compact')?.addEventListener('click', async e => {
        saveOverviewForm();
        const btn = e.currentTarget;
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = '⏳ 压缩篇章中...';
        try {
          const res = await controller.runManualEpochCompaction();
          if (res?.error) {
            alert(`篇章压缩失败: ${res.error}`);
          } else if (res?.ran) {
            alert(`篇章压缩完成：已生成新篇章 ${res.createdEpochId || ''}${res.dormantPeers?.length ? `，休眠角色 ${res.dormantPeers.length} 位` : ''}`);
          } else if (res?.skippedBySafety) {
            alert('本次篇章压缩被模型安全策略拦截，未修改现有记录。');
          } else if (res?.stale) {
            alert('聊天会话已切换或重置，本次篇章压缩已取消。');
          } else {
            alert(`当前活跃观察词元尚未达到压缩阈值，无需压缩${res?.dormantPeers?.length ? `（已完成 ${res.dormantPeers.length} 位角色休眠转换）` : ''}。`);
          }
          render();
        } catch (err) {
          alert(`篇章压缩失败: ${err.message}`);
          btn.disabled = false;
          btn.textContent = orig;
        }
      });
      backdrop.querySelector('#arc-fetched-model-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-api-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        mainApiStatusMsg = `✅ 已选模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-fetch-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        const msg = backdrop.querySelector('#arc-main-api-msg');
        if (msg) msg.textContent = '⏳ 正在拉取 /models...';
        try {
          const models = await controller.fetchSlotModels('main');
          fetchedMainModels = Array.isArray(models) ? models : [];
          mainApiStatusMsg = fetchedMainModels.length > 0
            ? `✅ 拉取成功 (${fetchedMainModels.length} 个模型，可在上方下拉选择)`
            : '⚠️ 返回模型列表为空';
          render();
        } catch (err) {
          mainApiStatusMsg = `❌ 拉取失败: ${err.message}`;
          if (msg) msg.textContent = mainApiStatusMsg;
        }
      });
      backdrop.querySelector('#arc-test-main-api')?.addEventListener('click', async () => {
        saveOverviewForm();
        const msg = backdrop.querySelector('#arc-main-api-msg');
        if (msg) msg.textContent = '⏳ 正在测试连接...';
        const res = await controller.testSlotConnection('main');
        mainApiStatusMsg = res.ok ? `✅ 连接正常 (${res.latencyMs}ms)` : `❌ 失败: ${res.error}`;
        if (msg) msg.textContent = mainApiStatusMsg;
      });
      backdrop.querySelector('#arc-fetch-obs-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        obsStatusMsg = '⏳ 正在拉取 Observer /models...';
        render();
        try {
          const models = await controller.fetchSlotModels('observer');
          fetchedObsModels = Array.isArray(models) ? models : [];
          obsStatusMsg = fetchedObsModels.length > 0 ? `✅ 拉取成功 (${fetchedObsModels.length} 个模型)` : '⚠️ 返回模型列表为空';
        } catch (err) {
          obsStatusMsg = `❌ 拉取失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-fetched-obs-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-obs-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        obsStatusMsg = `✅ 已选 Observer 模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-test-obs-api')?.addEventListener('click', async () => {
        saveOverviewForm();
        obsStatusMsg = '⏳ 正在测试 Observer...';
        render();
        const res = await controller.testSlotConnection('observer');
        obsStatusMsg = res.ok ? `✅ Observer 连接正常 (${res.latencyMs}ms)` : `❌ 失败: ${res.error}`;
        render();
      });
      backdrop.querySelector('#arc-fetch-dr-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        drStatusMsg = '⏳ 正在拉取决策模型列表...';
        render();
        try {
          const models = await controller.fetchSlotModels('decision_router');
          fetchedDrModels = Array.isArray(models) ? models : [];
          drStatusMsg = fetchedDrModels.length > 0 ? `✅ 拉取成功 (${fetchedDrModels.length} 个模型)` : '⚠️ 返回模型列表为空';
        } catch (err) {
          drStatusMsg = `❌ 拉取失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-fetched-dr-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-dr-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        drStatusMsg = `✅ 已选决策模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-test-dr')?.addEventListener('click', async () => {
        saveOverviewForm();
        drStatusMsg = '⏳ 正在测试决策槽...';
        render();
        const res = await controller.testSlotConnection('decision_router');
        drStatusMsg = res.ok ? `✅ 决策槽正常 (${res.latencyMs}ms)` : `❌ 决策槽失败: ${res.error?.message || res.error || '未知错误'}`;
        render();
      });
      backdrop.querySelector('#arc-fetch-emb-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        embStatusMsg = '⏳ 正在拉取 Embedding 模型列表...';
        render();
        try {
          const models = await controller.fetchSlotModels('embedding_recall');
          fetchedEmbModels = Array.isArray(models) ? models : [];
          embStatusMsg = fetchedEmbModels.length > 0 ? `✅ 拉取成功 (${fetchedEmbModels.length} 个模型)` : '⚠️ 返回模型列表为空';
        } catch (err) {
          embStatusMsg = `❌ 拉取失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-fetched-emb-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-emb-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        embStatusMsg = `✅ 已选 Embedding 模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-test-emb')?.addEventListener('click', async () => {
        saveOverviewForm();
        embStatusMsg = '⏳ 正在测试向量槽...';
        render();
        const res = await controller.testSlotConnection('embedding_recall');
        embStatusMsg = res.ok ? `✅ 向量槽正常 (${res.latencyMs}ms)` : `❌ 向量槽失败: ${res.error?.message || res.error || '未知错误'}`;
        render();
      });
      backdrop.querySelector('#arc-fetch-rr-models')?.addEventListener('click', async () => {
        saveOverviewForm();
        rrStatusMsg = '⏳ 正在拉取 Reranker 模型列表...';
        render();
        try {
          const models = await controller.fetchSlotModels('reranker');
          fetchedRrModels = Array.isArray(models) ? models : [];
          rrStatusMsg = fetchedRrModels.length > 0 ? `✅ 拉取成功 (${fetchedRrModels.length} 个模型)` : '⚠️ 返回模型列表为空';
        } catch (err) {
          rrStatusMsg = `❌ 拉取失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-fetched-rr-pick')?.addEventListener('change', e => {
        if (!e.target.value) return;
        const inp = backdrop.querySelector('#arc-rr-model');
        if (inp) inp.value = e.target.value;
        saveOverviewForm();
        rrStatusMsg = `✅ 已选 Reranker 模型: ${e.target.value}`;
        render();
      });
      backdrop.querySelector('#arc-test-rr')?.addEventListener('click', async () => {
        saveOverviewForm();
        rrStatusMsg = '⏳ 正在测试 Reranker 精排槽...';
        render();
        const res = await controller.testSlotConnection('reranker');
        rrStatusMsg = res.ok ? `✅ ${res.message || '精排槽正常'} (${res.latencyMs}ms)` : `❌ 精排槽失败: ${res.message || res.error?.message || res.error || '未知错误'}`;
        render();
      });
      backdrop.querySelector('#arc-run-backfill')?.addEventListener('click', async () => {
        await controller.runBackfill({ batchSize: 20 });
        render();
      });
      backdrop.querySelector('#arc-toggle-pause')?.addEventListener('click', () => {
        if (controller.getRuntimeStatus().backfillPaused) controller.resumeBackfill();
        else controller.pauseBackfill();
        render();
      });
      backdrop.querySelector('#arc-do-refill')?.addEventListener('click', async () => {
        const f = Math.max(0, Math.floor(Number(backdrop.querySelector('#arc-refill-floor')?.value || 0)));
        if (!confirm(`确认从第 ${f} 楼起截断并重新填表？（未锁定的楼层观察与变化记录将被回滚并重跑）`)) return;
        await controller.triggerTruncateRefill(f);
        render();
      });
      backdrop.querySelector('#arc-export-wb-now')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        wbSyncStatusMsg = '⏳ 正在导出为酒馆世界书副本...';
        render();
        try {
          const res = await controller.syncDynamicWorldbookNow({ bindToChat: false });
          wbSyncStatusMsg = res?.synced
            ? `✅ 已导出世界书「${res.bookName}」（共 ${res.entryCount} 条：1 条世界演化总览 + ${res.peerEntryCount} 条角色档案）。未自动绑定当前聊天以避免重复注入，如需脱插件续玩或开新档请在酒馆世界书列表中手动勾选。`
            : `⚠️ 未导出：${res?.reason || '当前无活跃账本'}`;
        } catch (err) {
          wbSyncStatusMsg = `❌ 导出失败：${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-run-selfcheck')?.addEventListener('click', async () => {
        hostCheckOutput = await controller.runHostSelfCheck();
        render();
      });

      // Tab 2 handlers
      backdrop.querySelector('#arc-obs-floor')?.addEventListener('input', e => { obsFloorFilter = e.target.value; render(); });
      backdrop.querySelector('#arc-obs-cat')?.addEventListener('change', e => { obsCatFilter = e.target.value; render(); });
      backdrop.querySelector('#arc-obs-frame')?.addEventListener('change', e => { obsFrameFilter = e.target.value; render(); });
      backdrop.querySelector('#arc-obs-known')?.addEventListener('input', e => { obsKnownFilter = e.target.value; render(); });
      backdrop.querySelector('#arc-add-obs')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        cur.observations.push({
          id: generateShortUid('obs_m'),
          sourceFloor: Math.max(0, cur.lastArchivedFloor),
          category: 'event',
          frame: 'present',
          fact: '手动新增观察事实（点击编辑）',
          knownBy: ['user'],
          pinned: true,
          userLocked: true,
          verifiedQuotes: [],
        });
        cur.staticPrefixSnapshot = null;
        await controller.saveActiveLedger({ immediate: true });
        render();
      });
      backdrop.querySelectorAll('.arc-obs-edit').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          const item = cur?.observations?.find(o => o.id === inp.dataset.id);
          if (item) {
            item.fact = inp.value;
            item.userLocked = true;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      backdrop.querySelectorAll('.arc-obs-pin').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const item = cur?.observations?.find(o => o.id === btn.dataset.id);
          if (item) {
            item.pinned = !item.pinned;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-obs-lock').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const item = cur?.observations?.find(o => o.id === btn.dataset.id);
          if (item) {
            item.userLocked = !item.userLocked;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-obs-refill').forEach(btn => {
        btn.addEventListener('click', async () => {
          await controller.triggerTruncateRefill(Number(btn.dataset.floor || 0));
          render();
        });
      });

      // Tab 3 handlers
      backdrop.querySelectorAll('.arc-open-dossier').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const pid = btn.dataset.peerId;
          if (pid) {
            dossierPeerId = pid;
            render();
          }
        });
      });
      const dossierDialog = backdrop.querySelector('#arc-dossier-backdrop');
      const closeDossier = () => {
        if (dossierDialog && typeof dossierDialog.close === 'function' && dossierDialog.open) {
          dossierDialog.close();
        }
        if (dossierPeerId !== null) {
          dossierPeerId = null;
          render();
        }
      };
      backdrop.querySelector('#arc-close-dossier')?.addEventListener('click', closeDossier);
      if (dossierDialog) {
        let dossierDownOutside = false;
        dossierDialog.addEventListener('pointerdown', e => {
          const win = dossierDialog.querySelector('.arc-dossier-window');
          if (!win) return;
          const r = win.getBoundingClientRect();
          dossierDownOutside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        });
        dossierDialog.addEventListener('pointerup', e => {
          if (!dossierDownOutside) return;
          dossierDownOutside = false;
          if ('closedBy' in dossierDialog) return;
          const win = dossierDialog.querySelector('.arc-dossier-window');
          if (!win) return;
          const r = win.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
            closeDossier();
          }
        });
        dossierDialog.addEventListener('close', () => {
          if (dossierPeerId !== null) {
            dossierPeerId = null;
            render();
          }
        });
      }
      backdrop.querySelectorAll('.arc-del-quote').forEach(btn => {
        btn.addEventListener('click', async e => {
          const el = e.currentTarget;
          const obsId = el?.dataset?.obsId;
          const qidx = el?.dataset?.qidx;
          const qtext = el?.dataset?.qtext || '';
          const cur = controller.getActiveLedger();
          if (!cur || !obsId) return;
          const res = deleteObservationQuote(cur, obsId, {
            quoteIndex: qidx !== undefined && qidx !== '' ? Number(qidx) : undefined,
            quoteText: qtext,
          });
          if (res.deleted) {
            await controller.saveActiveLedger({ immediate: true });
            render();
          }
        });
      });
      backdrop.querySelector('#arc-dossier-appearance')?.addEventListener('change', async e => {
        const pid = e.currentTarget?.dataset?.peerId;
        const cur = controller.getActiveLedger();
        if (!cur || !pid || pid === 'user') return;
        setEntityFieldLock(cur, 'peer', pid, 'appearance', e.currentTarget.value.trim(), { locked: true });
        cur.staticPrefixSnapshot = null;
        await controller.saveActiveLedger({ immediate: true });
      });
      backdrop.querySelector('#arc-dossier-add-mem')?.addEventListener('click', async e => {
        const pid = e.currentTarget?.dataset?.peerId;
        const cur = controller.getActiveLedger();
        if (!cur || !pid) return;
        const text = prompt(`为「${displayPeerName(pid)}」记录一条专属回忆/经历：`);
        if (!text || !text.trim()) return;
        const kb = pid === 'user' ? ['user'] : ['user', pid];
        cur.observations.push({
          id: generateShortUid('obs_arc'),
          sourceFloor: Math.max(0, cur.lastArchivedFloor ?? 0),
          category: 'event',
          frame: 'present',
          fact: text.trim(),
          knownBy: kb,
          pinned: true,
          userLocked: true,
          verifiedQuotes: [],
        });
        cur.staticPrefixSnapshot = null;
        await controller.saveActiveLedger({ immediate: true });
        render();
      });
      backdrop.querySelector('#arc-peers-mode-graph')?.addEventListener('click', () => {
        peersViewMode = 'graph';
        render();
      });
      backdrop.querySelector('#arc-peers-mode-list')?.addEventListener('click', () => {
        peersViewMode = 'list';
        render();
      });
      backdrop.querySelector('#arc-graph-hide-transient')?.addEventListener('change', e => {
        graphHideTransient = Boolean(e.target.checked);
        render();
      });
      backdrop.querySelector('#arc-graph-search')?.addEventListener('input', e => {
        graphSearchQuery = e.target.value;
        render();
        const el = backdrop.querySelector('#arc-graph-search');
        if (el) {
          el.focus();
          el.setSelectionRange?.(el.value.length, el.value.length);
        }
      });
      backdrop.querySelector('#arc-graph-infer-rels')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '⏳ AI 推演关系连线中...';
        try {
          const res = await controller.inferMissingRelations();
          alert(`已补全 ${res.added} 条有向关系边（当前共 ${res.total} 条）。`);
          render();
        } catch (err) {
          alert(`补全关系失败: ${err.message}`);
          btn.disabled = false;
          btn.textContent = origText;
        }
      });
      backdrop.querySelector('#arc-graph-center-user')?.addEventListener('click', () => {
        graphSelectedPeerId = 'user';
        graphZoom = 1;
        graphPanX = 0;
        graphPanY = 0;
        render();
      });
      backdrop.querySelector('#arc-graph-reset-zoom')?.addEventListener('click', () => {
        graphZoom = 1;
        graphPanX = 0;
        graphPanY = 0;
        const vp = backdrop.querySelector('#arc-rel-viewport');
        if (vp) vp.setAttribute('transform', 'translate(0, 0) scale(1)');
      });
      backdrop.querySelectorAll('.arc-legend-pill').forEach(pill => {
        pill.addEventListener('click', () => {
          graphFactionFilter = pill.dataset.faction || 'ALL';
          render();
        });
      });
      backdrop.querySelectorAll('.arc-graph-node').forEach(nodeEl => {
        nodeEl.addEventListener('click', e => {
          e.stopPropagation();
          const pid = nodeEl.dataset.peerId;
          if (pid) {
            graphSelectedPeerId = pid;
            graphZoom = 1;
            graphPanX = 0;
            graphPanY = 0;
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-graph-jump').forEach(btn => {
        btn.addEventListener('click', () => {
          const pid = btn.dataset.peerId;
          if (pid) {
            graphSelectedPeerId = pid;
            graphZoom = 1;
            graphPanX = 0;
            graphPanY = 0;
            render();
          }
        });
      });
      backdrop.querySelector('#arc-graph-add-rel')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const target = prompt('请输入目标角色 ID 或名字（如 user 或 某角色名）：');
        if (!target || !target.trim()) return;
        const clean = target.trim();
        let toId = clean;
        if (clean !== 'user' && !cur.peers?.[clean]) {
          const match = Object.values(cur.peers || {}).find(p => p && (p.name === clean || (p.aliases || []).includes(clean)));
          if (match) toId = match.id;
        }
        const label = prompt('请输入关系标签（如：旧识、师徒、暗中戒备）：') || '关联';
        cur.relations.push({
          id: generateShortUid('rel_m'),
          fromId: graphSelectedPeerId,
          toId,
          label: label.trim(),
          surfaceAttitude: '',
          innerAttitude: '',
          emotionalArc: '',
          openKnots: [],
          secretsWithheld: [],
          debtsAndPromises: [],
          sharedHabits: [],
          sourceFloor: null,
          lockedFields: [],
          userLocked: true,
        });
        cur.staticPrefixSnapshot = null;
        await controller.saveActiveLedger({ immediate: true });
        render();
      });
      backdrop.querySelectorAll('.arc-rel-surface').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'relation', inp.dataset.id, 'surfaceAttitude', inp.value, { locked: true, sourceFloor: null });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      backdrop.querySelectorAll('.arc-rel-inner').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'relation', inp.dataset.id, 'innerAttitude', inp.value, { locked: true, sourceFloor: null });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      backdrop.querySelectorAll('.arc-rel-arc').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'relation', inp.dataset.id, 'emotionalArc', inp.value, { locked: true, sourceFloor: null });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      const graphStage = backdrop.querySelector('#arc-graph-stage');
      const graphVp = backdrop.querySelector('#arc-rel-viewport');
      if (graphStage && graphVp) {
        const applyTransform = () => {
          graphVp.setAttribute('transform', `translate(${graphPanX.toFixed(1)}, ${graphPanY.toFixed(1)}) scale(${graphZoom.toFixed(3)})`);
        };
        applyTransform();
        graphStage.addEventListener('wheel', e => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.12 : 0.89;
          graphZoom = Math.min(2.6, Math.max(0.45, graphZoom * factor));
          applyTransform();
        }, { passive: false });
        let panning = false;
        let panStartX = 0;
        let panStartY = 0;
        let origPanX = 0;
        let origPanY = 0;
        graphStage.addEventListener('pointerdown', e => {
          if (e.target.closest?.('.arc-graph-node')) return;
          panning = true;
          panStartX = e.clientX;
          panStartY = e.clientY;
          origPanX = graphPanX;
          origPanY = graphPanY;
          graphStage.classList.add('panning');
          graphStage.setPointerCapture?.(e.pointerId);
        });
        graphStage.addEventListener('pointermove', e => {
          if (!panning) return;
          graphPanX = origPanX + (e.clientX - panStartX);
          graphPanY = origPanY + (e.clientY - panStartY);
          applyTransform();
        });
        const stopPan = e => {
          if (!panning) return;
          panning = false;
          graphStage.classList.remove('panning');
          try { graphStage.releasePointerCapture?.(e.pointerId); } catch {}
        };
        graphStage.addEventListener('pointerup', stopPan);
        graphStage.addEventListener('pointercancel', stopPan);
      }

      backdrop.querySelector('#arc-do-merge-peer')?.addEventListener('click', async () => {
        const src = backdrop.querySelector('#arc-merge-src')?.value;
        const dst = backdrop.querySelector('#arc-merge-dst')?.value;
        const cur = controller.getActiveLedger();
        if (cur && src && dst && src !== dst) {
          mergePeerAliases(cur, src, dst);
          cur.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: true });
          render();
        }
      });
      backdrop.querySelectorAll('.arc-peer-tier').forEach(sel => {
        sel.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'peer', sel.dataset.id, 'tier', sel.value, { locked: true });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-peer-summary').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'peer', inp.dataset.id, 'summary', inp.value, { locked: true });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      backdrop.querySelectorAll('.arc-peer-mindset').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'peer', inp.dataset.id, 'currentMindset', inp.value, { locked: true });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      backdrop.querySelectorAll('.arc-peer-lock').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const p = cur?.peers?.[btn.dataset.id];
          if (p) {
            p.userLocked = !p.userLocked;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-rel-label').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          if (cur) {
            setEntityFieldLock(cur, 'relation', inp.dataset.id, 'label', inp.value, { locked: true });
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
          }
        });
      });
      backdrop.querySelectorAll('.arc-rel-lock').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const r = cur?.relations?.find(x => x.id === btn.dataset.id);
          if (r) {
            r.userLocked = !r.userLocked;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });

      // Tab 4 handlers
      const mutateKnotStatus = async (relId, knotId, desc, nextStatus) => {
        const cur = controller.getActiveLedger();
        const rel = (cur?.relations || []).find(r => r && r.id === relId);
        if (!rel || !Array.isArray(rel.openKnots)) return;
        const target = rel.openKnots.find(k =>
          k && typeof k === 'object' && ((knotId && k.id === knotId) || (!knotId && k.desc === desc)),
        );
        if (!target) return;
        target.status = nextStatus;
        if (nextStatus === 'resolved' || nextStatus === 'dropped') {
          target.resolvedFloor = cur.lastArchivedFloor ?? 0;
        } else {
          delete target.resolvedFloor;
        }
        cur.staticPrefixSnapshot = null;
        cur.updatedAt = Date.now();
        await controller.saveActiveLedger();
        render();
      };
      backdrop.querySelectorAll('.arc-knot-resolve').forEach(btn => {
        btn.addEventListener('click', () => mutateKnotStatus(btn.dataset.rel, btn.dataset.kid, btn.dataset.desc, 'resolved'));
      });
      backdrop.querySelectorAll('.arc-knot-drop').forEach(btn => {
        btn.addEventListener('click', () => mutateKnotStatus(btn.dataset.rel, btn.dataset.kid, btn.dataset.desc, 'dropped'));
      });
      backdrop.querySelectorAll('.arc-knot-reopen').forEach(btn => {
        btn.addEventListener('click', () => mutateKnotStatus(btn.dataset.rel, btn.dataset.kid, btn.dataset.desc, 'open'));
      });
      backdrop.querySelector('#arc-knots-ai-cleanup')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        knotCleanupStatusMsg = '⏳ 正在对照不可逆世界变更与纪元清理旧心结...';
        render();
        try {
          const res = await controller.runKnotCleanup({
            onProgress: ({ current, total }) => {
              knotCleanupStatusMsg = `⏳ 正在清理旧心结（第 ${current}/${total} 批）...`;
              render();
            },
          });
          if (res?.ok) {
            knotCleanupStatusMsg = `✅ 清理完成（共扫描 ${res.scanned} 条）：已解开留档 ${res.resolved} · 合并重复 ${res.merged} · 移出日常待办 ${res.dropped} · 保留真·心结 ${res.kept}`;
          } else {
            knotCleanupStatusMsg = `⚠️ 清理部分失败：${res?.error || (res?.errors || []).join('；')}`;
          }
        } catch (err) {
          knotCleanupStatusMsg = `❌ 清理失败：${err?.message || err}`;
        }
        render();
      });
      backdrop.querySelector('#arc-add-thread')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const floorNum = Math.max(0, cur.lastArchivedFloor);
        cur.threads.push({
          id: generateShortUid('th_m'),
          type: 'promise',
          title: '新埋入的伏笔 / 未完之事',
          detail: '可在此补充伏笔细节与预期走向',
          involvedPeers: ['user'],
          knownBy: ['user'],
          triggerCues: ['两人独处'],
          status: 'open',
          createdFloor: floorNum,
          sourceFloor: floorNum,
          updatedFloor: floorNum,
          lockedFields: [],
          fieldLockFloors: {},
          userLocked: true,
        });
        cur.staticPrefixSnapshot = null;
        await controller.saveActiveLedger({ immediate: true });
        render();
      });
      backdrop.querySelectorAll('.arc-th-status').forEach(sel => {
        sel.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          const t = cur?.threads?.find(x => x.id === sel.dataset.id);
          if (t) {
            t.status = sel.value;
            t.userLocked = true;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-th-lock').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const t = cur?.threads?.find(x => x.id === btn.dataset.id);
          if (t) {
            t.userLocked = !t.userLocked;
            cur.staticPrefixSnapshot = null;
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });

      // Tab 5 handlers
      backdrop.querySelectorAll('[data-world-subtab]').forEach(btn => {
        btn.addEventListener('click', () => {
          worldSubTab = btn.dataset.worldSubtab || 'locations';
          render();
        });
      });
      const persistWorldEdit = async cur => {
        cur.staticPrefixSnapshot = null;
        cur.updatedAt = Date.now();
        await controller.saveActiveLedger();
        render();
      };
      backdrop.querySelector('#arc-ovr-add')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const subject = prompt('变更主体（如：沈青砚 / 扬州城 / 东林党）：', '');
        if (!subject || !subject.trim()) return;
        const summary = prompt('不可逆既定事实（将硬覆盖开局世界书）：', '');
        if (!summary || !summary.trim()) return;
        const cat = prompt('分类（death / faction / location / status / rule）：', 'status') || 'status';
        if (!Array.isArray(cur.worldState.canonicalOverrides)) cur.worldState.canonicalOverrides = [];
        cur.worldState.canonicalOverrides.push({
          id: generateShortUid('ovr'),
          subject: subject.trim(),
          summary: summary.trim(),
          category: ['death', 'faction', 'location', 'status', 'rule'].includes(cat.trim()) ? cat.trim() : 'status',
          active: true,
          sourceFloor: cur.lastArchivedFloor ?? 0,
          updatedFloor: cur.lastArchivedFloor ?? 0,
          lockedFields: [],
          fieldLockFloors: {},
          userLocked: true,
        });
        await persistWorldEdit(cur);
      });
      backdrop.querySelectorAll('.arc-ovr-edit').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const item = (cur?.worldState?.canonicalOverrides || []).find(o => o.id === btn.dataset.id);
          if (!item) return;
          const next = prompt('修改不可逆变更内容：', item.summary || '');
          if (next === null || !next.trim()) return;
          item.summary = next.trim();
          item.userLocked = true;
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelectorAll('.arc-ovr-del').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          if (!cur || !Array.isArray(cur.worldState?.canonicalOverrides)) return;
          cur.worldState.canonicalOverrides = cur.worldState.canonicalOverrides.filter(o => o.id !== btn.dataset.id);
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelector('#arc-clk-add')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const name = prompt('进度钟名称（例：叛军合围 / 粮价暴涨）：', '');
        if (!name || !name.trim()) return;
        const owner = prompt('关联势力（可留空）：', '') || '';
        const max = Math.max(2, Math.min(12, Math.floor(Number(prompt('总格数（2~12，默认 4）：', '4')) || 4)));
        const effect = prompt('满格触发后果：', '') || '';
        if (!Array.isArray(cur.worldState.clocks)) cur.worldState.clocks = [];
        cur.worldState.clocks.push({
          id: generateShortUid('clk'),
          name: name.trim(),
          owner: owner.trim(),
          current: 0,
          max,
          triggerEffect: effect.trim(),
          status: 'active',
          sourceFloor: cur.lastArchivedFloor ?? 0,
          updatedFloor: cur.lastArchivedFloor ?? 0,
          triggeredFloor: null,
          history: [{ floor: cur.lastArchivedFloor ?? 0, from: 0, to: 0, prevStatus: 'active', nextStatus: 'active', note: '手动新建' }],
          lockedFields: [],
          fieldLockFloors: {},
          userLocked: false,
        });
        await persistWorldEdit(cur);
      });
      backdrop.querySelectorAll('.arc-clk-step').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const clk = (cur?.worldState?.clocks || []).find(c => c.id === btn.dataset.id);
          if (!clk) return;
          const delta = Number(btn.dataset.delta) || 0;
          const prev = Number(clk.current) || 0;
          const prevStatus = clk.status || 'active';
          const next = Math.max(0, Math.min(clk.max || 4, prev + delta));
          clk.current = next;
          clk.status = next >= (clk.max || 4) ? 'triggered' : (prevStatus === 'triggered' ? 'active' : prevStatus);
          if (!Array.isArray(clk.history)) clk.history = [];
          clk.history.push({ floor: cur.lastArchivedFloor ?? 0, from: prev, to: next, prevStatus, nextStatus: clk.status, note: '手动调整' });
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelectorAll('.arc-clk-pause').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const clk = (cur?.worldState?.clocks || []).find(c => c.id === btn.dataset.id);
          if (!clk) return;
          clk.status = clk.status === 'paused' ? 'active' : 'paused';
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelectorAll('.arc-clk-del').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          if (!cur || !Array.isArray(cur.worldState?.clocks)) return;
          cur.worldState.clocks = cur.worldState.clocks.filter(c => c.id !== btn.dataset.id);
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelector('#arc-we-add')?.addEventListener('click', async e => {
        const cur = controller.getActiveLedger();
        const kind = e.currentTarget.dataset.kind;
        if (!cur || !['locations', 'factions', 'items'].includes(kind)) return;
        const label = kind === 'locations' ? '地点' : (kind === 'factions' ? '势力' : '物品');
        const name = prompt(`新增${label}名称：`, '');
        if (!name || !name.trim()) return;
        const status = prompt(`${label}当前状态（可留空，如：正常/已毁/戒严/遗失）：`, '') || '';
        const description = prompt(`${label}说明/现状：`, '') || '';
        if (!Array.isArray(cur.worldState[kind])) cur.worldState[kind] = [];
        cur.worldState[kind].push({
          id: generateShortUid('w'),
          name: name.trim(),
          ...(status.trim() ? { status: status.trim() } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
          sourceFloor: cur.lastArchivedFloor ?? 0,
          updatedFloor: cur.lastArchivedFloor ?? 0,
          history: [],
          lockedFields: [],
          fieldLockFloors: {},
          userLocked: false,
        });
        await persistWorldEdit(cur);
      });
      backdrop.querySelectorAll('.arc-we-edit').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const kind = btn.dataset.kind;
          const entry = (cur?.worldState?.[kind] || []).find(x => x.id === btn.dataset.id);
          if (!entry) return;
          const nextStatus = prompt('修改当前状态（status）：', entry.status || '');
          if (nextStatus === null) return;
          const nextDesc = prompt('修改说明/现状（description）：', entry.description || '');
          if (nextDesc === null) return;
          entry.status = nextStatus.trim();
          entry.description = nextDesc.trim();
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelectorAll('.arc-we-lock').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const kind = btn.dataset.kind;
          const entry = (cur?.worldState?.[kind] || []).find(x => x.id === btn.dataset.id);
          if (!entry) return;
          entry.userLocked = !entry.userLocked;
          await persistWorldEdit(cur);
        });
      });
      backdrop.querySelectorAll('.arc-we-del').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const kind = btn.dataset.kind;
          if (!cur || !Array.isArray(cur.worldState?.[kind])) return;
          cur.worldState[kind] = cur.worldState[kind].filter(x => x.id !== btn.dataset.id);
          await persistWorldEdit(cur);
        });
      });

      backdrop.querySelector('#arc-wizard-propose')?.addEventListener('click', async () => {
        const userRequest = backdrop.querySelector('#arc-wizard-req')?.value?.trim() || '';
        schemaWizardStatus = '⏳ 正在分析角色卡与需求并生成建表提案...';
        render();
        try {
          schemaProposalDraft = await controller.runCardSchemaBootstrap({ userRequest });
          schemaWizardStatus = '✅ 提案已生成，请预览下方 JSON 并确认应用。';
        } catch (err) {
          schemaWizardStatus = `❌ 提案生成失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelector('#arc-wizard-confirm-append')?.addEventListener('click', async () => {
        if (!schemaProposalDraft) return;
        await controller.confirmSchemaProposal(schemaProposalDraft, { mode: 'append' });
        schemaProposalDraft = null;
        schemaWizardStatus = '✅ 已追加应用至自定义表。';
        render();
      });
      backdrop.querySelector('#arc-wizard-confirm-replace')?.addEventListener('click', async () => {
        if (!schemaProposalDraft) return;
        await controller.confirmSchemaProposal(schemaProposalDraft, { mode: 'replace' });
        schemaProposalDraft = null;
        schemaWizardStatus = '✅ 已替换应用至自定义表。';
        render();
      });
      backdrop.querySelector('#arc-wizard-cancel')?.addEventListener('click', () => {
        schemaProposalDraft = null;
        render();
      });
      backdrop.querySelector('#arc-add-table')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const tid = generateShortUid('tbl');
        upsertCustomTableSchema(cur, {
          tableId: tid,
          name: '自定义记录表',
          primaryKey: 'name',
          columns: [
            { key: 'name', label: '名称' },
            { key: 'status', label: '状态' },
            { key: 'note', label: '备注' },
          ],
        });
        await controller.saveActiveLedger({ immediate: true });
        render();
      });
      backdrop.querySelector('#arc-tpl-export')?.addEventListener('click', () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const json = exportTableTemplates(cur);
        navigator.clipboard?.writeText?.(json);
        schemaWizardStatus = '✅ 表模板 JSON 已复制到剪贴板。';
        render();
      });
      backdrop.querySelector('#arc-tpl-import')?.addEventListener('click', async () => {
        const cur = controller.getActiveLedger();
        if (!cur) return;
        const raw = prompt('请粘贴表模板 JSON：');
        if (!raw) return;
        try {
          importTableTemplates(cur, raw, { mode: 'append' });
          await controller.saveActiveLedger({ immediate: true });
          schemaWizardStatus = '✅ 表模板导入成功。';
        } catch (err) {
          schemaWizardStatus = `❌ 导入失败: ${err.message}`;
        }
        render();
      });
      backdrop.querySelectorAll('.arc-tbl-ai-seed').forEach(btn => {
        btn.addEventListener('click', async () => {
          const orig = btn.textContent;
          btn.disabled = true;
          btn.textContent = '⏳ AI 补齐中...';
          schemaWizardStatus = `⏳ 正在为 ${btn.dataset.tid} 补齐初始数据行...`;
          try {
            const res = await controller.seedTableInitialRows(btn.dataset.tid);
            const wbStat = Number.isFinite(res.worldbookDigestChars)
              ? `（已读世界书 ${res.worldbookEntriesCount} 条 / ${res.worldbookDigestChars.toLocaleString()} 字）`
              : '';
            schemaWizardStatus = `✅ 已为 ${btn.dataset.tid} 补齐 ${res.added} 行初始数据（当前共 ${res.total} 行）${wbStat}。`;
            render();
          } catch (err) {
            schemaWizardStatus = `❌ 补齐失败: ${err.message}`;
            btn.disabled = false;
            btn.textContent = orig;
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-tbl-add-col').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[btn.dataset.tid];
          if (!cur || !tbl?.schema) return;
          const rawLabel = prompt('请输入新列名（如：境界、备注）：');
          const label = String(rawLabel || '').trim();
          if (!label) return;
          const baseKey = label.toLowerCase().replace(/[^a-z0-9_\u4e00-\u9fff]+/g, '_').replace(/^_+|_+$/g, '') || generateShortUid('col');
          const cols = Array.isArray(tbl.schema.columns) ? [...tbl.schema.columns] : [];
          let key = baseKey;
          let suffix = 2;
          while (cols.some(c => c.key === key)) {
            key = `${baseKey}_${suffix++}`;
          }
          cols.push({ key, label });
          upsertCustomTableSchema(cur, { ...tbl.schema, columns: cols });
          cur.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: true });
          render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-del-col').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[btn.dataset.tid];
          if (!cur || !tbl?.schema) return;
          const colKey = btn.dataset.col;
          const pk = tbl.schema.primaryKey || tbl.schema.columns?.[0]?.key || 'id';
          if (!colKey || colKey === pk) return;
          const nextCols = (tbl.schema.columns || []).filter(c => c.key !== colKey);
          upsertCustomTableSchema(cur, { ...tbl.schema, columns: nextCols });
          cur.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: true });
          render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-add-row').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[btn.dataset.tid];
          if (!cur || !tbl?.schema) return;
          const pk = tbl.schema.primaryKey || tbl.schema.columns?.[0]?.key || 'id';
          const newRow = { [pk]: `新条目_${generateShortUid('r').slice(-4)}` };
          upsertCustomTableRow(cur, btn.dataset.tid, newRow, { fromUser: true });
          cur.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: false });
          render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-clear-rows').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[btn.dataset.tid];
          if (!cur || !tbl || !Array.isArray(tbl.rows)) return;
          if (tbl.rows.length === 0) return;
          if (!confirm(`确认清空「${tbl.schema?.name || btn.dataset.tid}」的全部 ${tbl.rows.length} 行数据？（表头结构会保留）`)) return;
          tbl.rows = [];
          cur.staticPrefixSnapshot = null;
          cur.updatedAt = Date.now();
          await controller.saveActiveLedger({ immediate: true });
          render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-del-row').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[btn.dataset.tid];
          if (!cur || !tbl || !Array.isArray(tbl.rows)) return;
          const pk = tbl.schema?.primaryKey || tbl.schema?.columns?.[0]?.key || 'id';
          const targetPk = btn.dataset.pk;
          let idx = tbl.rows.findIndex(r => String(r?.[pk] ?? '') === targetPk);
          if (idx < 0) {
            const parsedIdx = Number(btn.dataset.idx);
            if (Number.isInteger(parsedIdx) && parsedIdx >= 0 && parsedIdx < tbl.rows.length) {
              idx = parsedIdx;
            }
          }
          if (idx >= 0) {
            tbl.rows.splice(idx, 1);
            cur.staticPrefixSnapshot = null;
            cur.updatedAt = Date.now();
            await controller.saveActiveLedger({ immediate: true });
            render();
          }
        });
      });
      backdrop.querySelectorAll('.arc-tbl-toggle').forEach(el => {
        el.addEventListener('click', () => {
          const tid = el.dataset.tid;
          if (!tid) return;
          if (collapsedTables.has(tid)) collapsedTables.delete(tid);
          else collapsedTables.add(tid);
          render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-del').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          if (!cur) return;
          deleteCustomTableSchema(cur, btn.dataset.tid);
          cur.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: true });
          render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-cell').forEach(inp => {
        inp.addEventListener('change', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[inp.dataset.tid];
          if (!cur || !tbl?.schema) return;
          const pk = tbl.schema.primaryKey || tbl.schema.columns?.[0]?.key || 'id';
          const row = tbl.rows?.find(r => String(r?.[pk] ?? '') === inp.dataset.pk);
          if (!row) return;
          if (inp.dataset.col === pk) {
            row[pk] = inp.value;
            row.userLocked = true;
            cur.staticPrefixSnapshot = null;
          } else {
            upsertCustomTableRow(
              cur,
              inp.dataset.tid,
              { [pk]: row[pk], [inp.dataset.col]: inp.value, userLocked: true },
              { fromUser: true },
            );
          }
          await controller.saveActiveLedger({ immediate: false });
          if (inp.dataset.col === pk) render();
        });
      });
      backdrop.querySelectorAll('.arc-tbl-row-lock').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cur = controller.getActiveLedger();
          const tbl = cur?.customTables?.[btn.dataset.tid];
          if (!cur || !tbl?.schema) return;
          const pk = tbl.schema.primaryKey || tbl.schema.columns?.[0]?.key || 'id';
          const row = tbl.rows?.find(r => String(r?.[pk] ?? '') === btn.dataset.pk);
          if (row) {
            upsertCustomTableRow(
              cur,
              btn.dataset.tid,
              { [pk]: row[pk], userLocked: !row.userLocked },
              { fromUser: true },
            );
            await controller.saveActiveLedger({ immediate: false });
            render();
          }
        });
      });

      // Tab 6 handlers
      backdrop.querySelector('#arc-cfg-debug-llm')?.addEventListener('change', e => {
        const on = Boolean(e.target?.checked);
        controller.updateSettings({ debugLlmCapture: on });
        diagStatusMsg = on
          ? '🔬 调试抓包模式已开启：后续每次副 AI 调用的完整输入与原始回复都会随诊断包导出。'
          : '✅ 调试抓包模式已关闭。';
        render();
      });
      backdrop.querySelector('#arc-refresh-static')?.addEventListener('click', async () => {
        await controller.refreshStaticPrefix();
        render();
      });
      backdrop.querySelector('#arc-diag-download')?.addEventListener('click', () => {
        const info = downloadDiagnosticBundle();
        diagStatusMsg = info.ok
          ? `✅ 已导出 ${info.filename}（${info.sizeKb} KB，密钥已自动脱敏）`
          : `❌ 导出失败：${info.error}`;
        render();
      });
      backdrop.querySelector('#arc-diag-copy')?.addEventListener('click', async () => {
        const info = await copyDiagnosticBundle();
        diagStatusMsg = info.ok
          ? `✅ 已复制诊断包 JSON 到剪贴板（${info.sizeKb} KB，密钥已自动脱敏）`
          : `❌ 复制失败：${info.error}`;
        render();
      });
      backdrop.querySelector('#arc-ledger-download')?.addEventListener('click', () => {
        const info = downloadFullLedger();
        diagStatusMsg = info.ok
          ? `✅ 已导出全量账本 ${info.filename}（${info.sizeKb} KB，含全部角色/心结/观察/世界/表）`
          : `❌ 导出失败：${info.error}`;
        render();
      });
      backdrop.querySelector('#arc-ledger-copy')?.addEventListener('click', async () => {
        const info = await copyFullLedger();
        diagStatusMsg = info.ok
          ? `✅ 已复制全量账本 JSON 到剪贴板（${info.sizeKb} KB）`
          : `❌ 复制失败：${info.error}`;
        render();
      });
      backdrop.querySelector('#arc-diag-clear')?.addEventListener('click', () => {
        controller.clearDiagnosticLog();
        diagStatusMsg = '✅ 已清空本地黑匣子日志。';
        render();
      });
    };

    render();
    document.addEventListener('keydown', onModalKeyDown);
    document.body.appendChild(backdrop);
    if (typeof backdrop.showModal === 'function') {
      try {
        backdrop.showModal();
      } catch {
        backdrop.setAttribute('open', '');
      }
    } else {
      backdrop.setAttribute('open', '');
    }
  }

  function mountTopbarBadge() {
    if (document.getElementById('arc-ledger-topbar-badge')) return;
    const POS_KEY = 'arc_ledger_v2_fab_pos';
    const ORB_SIZE = 48;
    const MARGIN = 8;

    const badge = document.createElement('div');
    badge.id = 'arc-ledger-topbar-badge';
    badge.title = '狐影笺 0.1测试版 · 就绪（单击打开工作台，拖动可移动位置）';
    badge.innerHTML = `<span class="arc-orb-label">狐</span><span class="arc-dot"></span><span class="arc-badge-text">狐影笺 0.1测试版 · 就绪</span>`;

    const clampPos = (left, top) => {
      const maxL = Math.max(MARGIN, window.innerWidth - ORB_SIZE - MARGIN);
      const maxT = Math.max(MARGIN, window.innerHeight - ORB_SIZE - MARGIN);
      return {
        left: Math.min(maxL, Math.max(MARGIN, Math.round(left))),
        top: Math.min(maxT, Math.max(MARGIN, Math.round(top))),
      };
    };

    let initLeft = window.innerWidth - ORB_SIZE - 18;
    let initTop = Math.max(80, window.innerHeight - ORB_SIZE - 110);
    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        initLeft = saved.left;
        initTop = saved.top;
      }
    } catch {
      // ignore storage errors
    }

    const applyPos = (left, top) => {
      const clamped = clampPos(left, top);
      badge.style.left = `${clamped.left}px`;
      badge.style.top = `${clamped.top}px`;
      return clamped;
    };
    applyPos(initLeft, initTop);

    let dragging = false;
    let moved = false;
    let justDragged = false;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    const closeOrbQuickMenu = () => {
      const existing = document.getElementById('arc-orb-quick-menu');
      if (existing) {
        if (typeof existing.hidePopover === 'function' && existing.matches(':popover-open')) {
          try {
            existing.hidePopover();
          } catch {
            // ignore
          }
        }
        existing.remove();
      }
      document.removeEventListener('pointerdown', onOutsideMenuPointer, true);
      document.removeEventListener('keydown', onMenuEsc);
    };

    const onOutsideMenuPointer = e => {
      const menu = document.getElementById('arc-orb-quick-menu');
      if (!menu) return;
      if (menu.contains(e.target) || badge.contains(e.target)) return;
      closeOrbQuickMenu();
    };

    const onMenuEsc = e => {
      if (e.key === 'Escape') closeOrbQuickMenu();
    };

    const openOrbQuickMenu = () => {
      closeOrbQuickMenu();
      const status = controller.getRuntimeStatus();
      const ledger = controller.getActiveLedger();
      const pendingCount = status.pendingFloors?.length || 0;
      const isPendingAbnormal = controller.isPendingBacklogAbnormal(pendingCount);
      const floorText = ledger ? `#${ledger.lastArchivedFloor}` : '#-';
      const isTakeoverOn = controller.getSettings().enabled !== false;
      const hasUpdate = Boolean(status.updateInfo?.hasUpdate);
      const rec = controller.getOneClickRecommendation();
      const oneClickMode = rec.recommended === 'takeover' ? 'takeover' : 'new';
      const oneClickLabel = oneClickMode === 'takeover'
        ? `⚡ 一键接管旧卡${isPendingAbnormal ? ` (补${pendingCount}楼)` : ''}`
        : '🚀 一键开新卡 (建表+就绪)';

      const menu = document.createElement('div');
      menu.id = 'arc-orb-quick-menu';
      const supportsPopover = typeof menu.showPopover === 'function';
      const supportsAnchor =
        supportsPopover &&
        typeof CSS !== 'undefined' &&
        typeof CSS.supports === 'function' &&
        CSS.supports('position-area: block-end');
      if (supportsPopover) {
        menu.setAttribute('popover', 'auto');
      }
      menu.innerHTML = `
        <div class="arc-qm-hdr">
          <span>🦊 狐影笺 · 水位 ${escapeHtml(floorText)}</span>
          <span class="arc-tag ${!isTakeoverOn ? 'muted' : (isPendingAbnormal ? 'warn' : 'ok')}" style="margin:0;">${!isTakeoverOn ? '未接管' : (isPendingAbnormal ? `待填 ${pendingCount}` : '已接管')}</span>
        </div>
        <button type="button" class="arc-qm-btn" id="arc-qm-toggle-enabled">
          <span>${isTakeoverOn ? '🟢 插件已接管（点此暂停）' : '⏸️ 插件未接管（点此开启）'}</span>
        </button>
        ${hasUpdate ? `
          <button type="button" class="arc-qm-btn primary" id="arc-qm-update">
            <span>⬇️ 发现新版本 · 一键更新</span>
          </button>
        ` : ''}
        <button type="button" class="arc-qm-btn ${hasUpdate ? '' : 'primary'}" id="arc-qm-oneclick" ${(status.oneClickRunning || status.backfillRunning) ? 'disabled' : ''}>
          <span>${escapeHtml(oneClickLabel)}</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-open-ui">
          <span>📖 打开完整工作台</span>
          <span style="font-size:11px;opacity:0.85;">6 页签</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-backfill" ${status.backfillRunning ? 'disabled' : ''}>
          <span>▶️ 立即补档填表</span>
          <span class="arc-tag ${pendingCount > 0 ? 'warn' : 'muted'}" style="margin:0;">${pendingCount}</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-refresh-static">
          <span>🔄 刷新静态快照</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-reflect">
          <span>🧠 手动反思</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-epoch-compact">
          <span>📦 手动压缩篇章</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-cycle-theme">
          <span>🎨 切换主题皮肤</span>
          <span class="arc-tag muted" id="arc-qm-theme-name" style="margin:0;">${escapeHtml(UI_THEMES.find(t => t.id === getCurrentUiThemeId())?.name || '玉狐仙笺')}</span>
        </button>
        <button type="button" class="arc-qm-btn" id="arc-qm-export-diag">
          <span>🐛 导出内测诊断日志</span>
        </button>
        <div class="arc-qm-msg" id="arc-qm-msg" style="display:none;"></div>
      `;

      document.body.appendChild(menu);

      if (supportsPopover) {
        menu.addEventListener('toggle', ev => {
          if (ev.newState === 'closed') {
            setTimeout(() => {
              if (!menu.matches(':popover-open')) menu.remove();
            }, 180);
          }
        });
        try {
          menu.showPopover();
        } catch {
          // fallback if already open or unsupported
        }
      }

      if (!supportsAnchor) {
        // Progressive fallback: position smartly next to the orb without overflowing viewport edges
        const rect = badge.getBoundingClientRect();
        const mRect = menu.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        let left = rect.left + rect.width / 2 > vw / 2
          ? rect.left - mRect.width - 10
          : rect.right + 10;
        if (left < 10) left = Math.max(10, Math.min(vw - mRect.width - 10, rect.left));
        if (left + mRect.width > vw - 10) left = Math.max(10, vw - mRect.width - 10);

        let top = rect.top + rect.height / 2 > vh / 2
          ? rect.bottom - mRect.height
          : rect.top;
        top = Math.max(10, Math.min(vh - mRect.height - 10, top));
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
      }

      const setMsg = txt => {
        const msgEl = menu.querySelector('#arc-qm-msg');
        if (!msgEl) return;
        msgEl.style.display = txt ? 'block' : 'none';
        msgEl.textContent = txt || '';
      };

      menu.querySelector('#arc-qm-toggle-enabled')?.addEventListener('click', () => {
        const nextEnabled = controller.getSettings().enabled === false;
        controller.updateSettings({ enabled: nextEnabled });
        syncEntryPointVisibility();
        const btn = menu.querySelector('#arc-qm-toggle-enabled span');
        if (btn) btn.textContent = nextEnabled ? '🟢 插件已接管（点此暂停）' : '⏸️ 插件未接管（点此开启）';
        setMsg(nextEnabled ? '✅ 已开启狐影笺接管（恢复记忆注入与自动填表）' : '⏸️ 已暂停狐影笺接管（零注入、不干预对话）');
      });

      menu.querySelector('#arc-qm-update')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在拉取最新更新...');
        const res = await controller.installPluginUpdate();
        if (res?.ok && res.updated) {
          setMsg(`${res.message} 正在自动刷新...`);
          setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
          return;
        }
        setMsg(res?.ok ? res.message : `❌ ${res?.error || '更新失败'}`);
        btn.disabled = false;
      });

      menu.querySelector('#arc-qm-oneclick')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在启动一键流程...');
        try {
          const res = await controller.runOneClickSetup({
            mode: oneClickMode,
            batchSize: 20,
            onProgress: p => {
              setMsg(`⏳ [${p.current}/${p.total}] ${p.label}`);
            },
          });
          setMsg(res?.ok ? res.summary : `❌ ${res?.error || '一键流程未完成'}`);
        } catch (err) {
          setMsg(`❌ 一键流程失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-open-ui')?.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        closeOrbQuickMenu();
        setTimeout(() => {
          void openWorkbenchModal();
        }, 20);
      });

      menu.querySelector('#arc-qm-backfill')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在补档填表...');
        try {
          await controller.runBackfill({ batchSize: 20 });
          const st = controller.getRuntimeStatus();
          setMsg(`✅ 补档完成（剩余待归档 ${st.pendingFloors?.length || 0} 楼）`);
        } catch (err) {
          setMsg(`❌ 补档失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-refresh-static')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在刷新静态快照...');
        try {
          const snap = await controller.refreshStaticPrefix();
          setMsg(snap ? `✅ 快照已刷新（${snap.tokenEstimate ?? 0} tokens）` : '⚠️ 当前无活跃账本');
        } catch (err) {
          setMsg(`❌ 刷新失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-reflect')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在反思...');
        try {
          const res = await controller.runManualReflector({ onlyTouchedPeers: true });
          if (res?.disabled) setMsg(`ℹ️ ${res.error}`);
          else if (res?.error) setMsg(`❌ ${res.error}`);
          else setMsg(res?.ran ? `✅ 反思完成（更新关系 ${res.updatedRelations || 0} 条）` : 'ℹ️ 暂无新出场角色需反思');
        } catch (err) {
          setMsg(`❌ 反思失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-epoch-compact')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在压缩篇章...');
        try {
          const res = await controller.runManualEpochCompaction();
          if (res?.error) setMsg(`❌ ${res.error}`);
          else if (res?.ran) setMsg(`✅ 已生成新篇章 ${res.createdEpochId || ''}`);
          else if (res?.skippedBySafety) setMsg('⚠️ 压缩输出被安全策略拦截，未修改账本');
          else setMsg('ℹ️ 当前活跃观察词元未达压缩阈值，无需压缩');
        } catch (err) {
          setMsg(`❌ 压缩失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-cycle-theme')?.addEventListener('click', () => {
        const curIdx = UI_THEMES.findIndex(t => t.id === getCurrentUiThemeId());
        const next = UI_THEMES[(curIdx + 1) % UI_THEMES.length];
        setUiTheme(next.id);
        const nameTag = menu.querySelector('#arc-qm-theme-name');
        if (nameTag) nameTag.textContent = next.name;
        setMsg(`🎨 已切换至「${next.name}」(${next.mode})`);
      });

      menu.querySelector('#arc-qm-export-diag')?.addEventListener('click', async () => {
        const dl = downloadDiagnosticBundle();
        const cp = await copyDiagnosticBundle();
        if (dl.ok && cp.ok) {
          setMsg(`✅ 已下载 ${dl.filename} 并同步复制到剪贴板（${dl.sizeKb} KB，密钥已脱敏）`);
        } else if (dl.ok) {
          setMsg(`✅ 已下载 ${dl.filename}（${dl.sizeKb} KB，密钥已脱敏）`);
        } else if (cp.ok) {
          setMsg(`✅ 已复制诊断包 JSON 到剪贴板（${cp.sizeKb} KB，密钥已脱敏）`);
        } else {
          setMsg(`❌ 导出失败：${dl.error || cp.error || '请到 Tab 6 复制'}`);
        }
      });

      if (!supportsPopover) {
        setTimeout(() => {
          document.addEventListener('pointerdown', onOutsideMenuPointer, true);
          document.addEventListener('keydown', onMenuEsc);
        }, 0);
      }
    };

    badge.addEventListener('pointerdown', e => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragging = true;
      moved = false;
      justDragged = false;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      const rect = badge.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      badge.classList.add('dragging');
      badge.setPointerCapture?.(pointerId);
    });

    badge.addEventListener('pointermove', e => {
      if (!dragging || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 6) {
        moved = true;
        closeOrbQuickMenu();
      }
      if (moved) {
        applyPos(origLeft + dx, origTop + dy);
      }
    });

    const finishPointer = e => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      badge.classList.remove('dragging');
      try {
        badge.releasePointerCapture?.(pointerId);
      } catch {
        // ignore
      }
      pointerId = null;
      if (moved) {
        justDragged = true;
        setTimeout(() => { justDragged = false; }, 220);
        const rect = badge.getBoundingClientRect();
        const saved = applyPos(rect.left, rect.top);
        try {
          localStorage.setItem(POS_KEY, JSON.stringify(saved));
        } catch {
          // ignore
        }
      }
    };

    badge.addEventListener('pointerup', finishPointer);
    badge.addEventListener('pointercancel', finishPointer);
    badge.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      if (justDragged) return;
      if (document.getElementById('arc-orb-quick-menu')) {
        closeOrbQuickMenu();
      } else {
        openOrbQuickMenu();
      }
    });
    window.addEventListener('resize', () => {
      closeOrbQuickMenu();
      const rect = badge.getBoundingClientRect();
      applyPos(rect.left, rect.top);
    });

    document.body.appendChild(badge);
    syncEntryPointVisibility();
  }

  function syncEntryPointVisibility() {
    const settings = controller.getSettings();
    let showOrb = settings.showFloatingOrb !== false;
    let showWand = settings.showWandMenuEntry !== false;
    // Hard safety guard: never allow both quick entries to be hidden simultaneously
    if (!showOrb && !showWand) {
      showWand = true;
      controller.updateSettings({ showWandMenuEntry: true });
    }

    const orb = document.getElementById('arc-ledger-topbar-badge');
    if (orb) {
      orb.classList.toggle('arc-hidden', !showOrb);
    }

    const wandItem = document.getElementById('arc-ledger-wand-item');
    if (wandItem) {
      wandItem.style.display = showWand ? '' : 'none';
    }

    const extEnabledChk = document.getElementById('arc-ext-enabled');
    if (extEnabledChk) extEnabledChk.checked = settings.enabled !== false;
    const extOrbChk = document.getElementById('arc-ext-show-orb');
    if (extOrbChk) extOrbChk.checked = showOrb;
    const extWandChk = document.getElementById('arc-ext-show-wand');
    if (extWandChk) extWandChk.checked = showWand;
  }

  function mountWandMenuEntry(attempt = 0) {
    if (document.getElementById('arc-ledger-wand-item')) {
      syncEntryPointVisibility();
      return;
    }
    const menu = document.getElementById('extensionsMenu');
    if (!menu) {
      if (attempt < 25) {
        setTimeout(() => mountWandMenuEntry(attempt + 1), 400);
      }
      return;
    }

    const item = document.createElement('div');
    item.id = 'arc-ledger-wand-item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.title = '打开狐影笺 · FoxFolio 0.1测试版工作台';
    item.innerHTML = `<i class="fa-solid fa-book-open"></i><span>狐影笺 · FoxFolio</span>`;
    item.addEventListener('click', () => {
      menu.style.display = 'none';
      void openWorkbenchModal();
    });
    menu.appendChild(item);
    syncEntryPointVisibility();
  }

  function mountExtensionSettingsDrawer(attempt = 0) {
    if (document.getElementById('arc-ledger-ext-drawer')) {
      syncEntryPointVisibility();
      return;
    }
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) {
      if (attempt < 25) {
        setTimeout(() => mountExtensionSettingsDrawer(attempt + 1), 400);
      }
      return;
    }

    const wrapper = document.createElement('div');
    wrapper.id = 'arc-ledger-ext-drawer';
    wrapper.className = 'extension_container';
    wrapper.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>📖 狐影笺 · FoxFolio 0.1测试版</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="padding:8px 4px;">
          <div id="arc-ext-status-line" style="font-size:12px;opacity:0.85;margin-bottom:8px;">状态：就绪</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
            <button type="button" class="menu_button menu_button_icon" id="arc-ext-open-btn">
              <i class="fa-solid fa-book-open"></i>
              <span>打开狐影笺工作台</span>
            </button>
            <button type="button" class="menu_button menu_button_icon" id="arc-ext-check-update">
              <i class="fa-solid fa-rotate"></i>
              <span>检查/更新插件</span>
            </button>
          </div>
          <label class="checkbox_label" style="margin-bottom:4px;">
            <input type="checkbox" id="arc-ext-enabled" checked/>
            <span>启用狐影笺接管（关闭后零注入、不干预对话）</span>
          </label>
          <label class="checkbox_label" style="margin-bottom:4px;">
            <input type="checkbox" id="arc-ext-show-orb" checked/>
            <span>显示悬浮玉狐球</span>
          </label>
          <label class="checkbox_label" style="margin-bottom:4px;">
            <input type="checkbox" id="arc-ext-show-wand" checked/>
            <span>在魔法棒菜单显示入口</span>
          </label>
          <div style="font-size:11px;opacity:0.7;">悬浮球与魔法棒入口至少保留一个；此扩展面板入口始终保留。</div>
        </div>
      </div>
    `;

    container.appendChild(wrapper);

    wrapper.querySelector('#arc-ext-open-btn')?.addEventListener('click', () => {
      void openWorkbenchModal();
    });
    wrapper.querySelector('#arc-ext-enabled')?.addEventListener('change', e => {
      controller.updateSettings({ enabled: Boolean(e.target?.checked) });
      syncEntryPointVisibility();
    });
    wrapper.querySelector('#arc-ext-check-update')?.addEventListener('click', async () => {
      const line = document.getElementById('arc-ext-status-line');
      if (line) line.textContent = '状态：正在检查更新...';
      const info = await controller.checkForPluginUpdate({ force: true });
      if (!info?.ok) {
        if (line) line.textContent = `状态：检查失败 (${info?.error || '未知错误'})`;
      } else if (info.hasUpdate) {
        if (line) line.textContent = '状态：发现新版本，正在拉取更新...';
        const up = await controller.installPluginUpdate();
        if (up?.ok && up.updated) {
          if (line) line.textContent = '状态：更新完成，正在自动刷新...';
          setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
          return;
        }
        if (line) line.textContent = `状态：${up?.ok ? up.message : (up?.error || '更新失败')}`;
      } else if (info.justUpdated) {
        if (line) line.textContent = '状态：已更新至最新版，正在自动刷新...';
        setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
      } else {
        if (line) line.textContent = `状态：已是最新版${info.currentCommitHash ? ` (${info.currentCommitHash.slice(0, 7)})` : ''}`;
      }
    });

    const handleDrawerToggle = (changedKey, e) => {
      const orbChk = wrapper.querySelector('#arc-ext-show-orb');
      const wandChk = wrapper.querySelector('#arc-ext-show-wand');
      if (orbChk && wandChk && !orbChk.checked && !wandChk.checked) {
        e.target.checked = true;
        alert('悬浮球与魔法棒快捷入口至少保留一个（此扩展面板入口始终保留）。');
        return;
      }
      controller.updateSettings({
        showFloatingOrb: Boolean(orbChk?.checked),
        showWandMenuEntry: Boolean(wandChk?.checked),
      });
      syncEntryPointVisibility();
    };
    wrapper.querySelector('#arc-ext-show-orb')?.addEventListener('change', e => handleDrawerToggle('showFloatingOrb', e));
    wrapper.querySelector('#arc-ext-show-wand')?.addEventListener('change', e => handleDrawerToggle('showWandMenuEntry', e));

    controller.subscribeStatus(st => {
      const line = document.getElementById('arc-ext-status-line');
      if (line) {
        const abnormal = controller.isPendingBacklogAbnormal(st.pendingFloors?.length || 0);
        line.textContent = `状态：${st.label || '就绪'}${abnormal ? ` · 待归档 ${st.pendingFloors.length} 楼` : ''}`;
      }
    });

    syncEntryPointVisibility();
  }

  function bindHostEvents() {
    const ctx = globalThis?.SillyTavern?.getContext?.();
    if (!ctx?.eventSource || !ctx?.event_types) return;
    const ev = ctx.event_types;
    if (ev.CHAT_CHANGED) {
      ctx.eventSource.on(ev.CHAT_CHANGED, () => {
        void controller.onChatChanged();
      });
    }
    if (ev.GENERATION_STOPPED) {
      ctx.eventSource.on(ev.GENERATION_STOPPED, () => {
        controller.abortCurrentRecall();
      });
    }
    for (const evtName of [ev.MESSAGE_SWIPED, ev.MESSAGE_DELETED, ev.MESSAGE_EDITED]) {
      if (evtName) {
        ctx.eventSource.on(evtName, () => {
          void controller.syncWaterlineNow();
        });
      }
    }
    if (ev.MESSAGE_RECEIVED) {
      ctx.eventSource.on(ev.MESSAGE_RECEIVED, (_msgId, type) => {
        if (type === 'first_message' || type === 'quiet' || type === 'impersonate') return;
        void controller.onMessageReceived();
      });
    }
  }

  const UI_BUILD_ID = '20261221-4';
  const PLUGIN_ASSET_FILES = [
    'manifest.json',
    'index.js',
    'style.css',
    'src/compiler.js',
    'src/consistency-linter.js',
    'src/decision-router.js',
    'src/diag-logger.js',
    'src/embedding-recall.js',
    'src/fold-engine.js',
    'src/ledger-store.js',
    'src/llm-agents.js',
    'src/local-search.js',
    'src/maintenance.js',
    'src/message-key.js',
    'src/mvu-bridge.js',
    'src/native-tools-bridge.js',
    'src/read-tools.js',
    'src/regex-cleaner.js',
    'src/relation-graph.js',
    'src/reranker.js',
    'src/schema-bootstrap.js',
    'src/storage-adapter.js',
    'src/subagent-runner.js',
    'src/worldbook-sync.js',
    'src/write-agents.js',
  ];

  async function refreshPluginHttpCache() {
    if (typeof fetch !== 'function') return;
    await Promise.allSettled(
      PLUGIN_ASSET_FILES.map(rel => {
        const url = new URL(`./${rel}`, import.meta.url).href;
        return fetch(url, { cache: 'reload' });
      }),
    );
  }

  async function hardReloadAfterUpdate() {
    await refreshPluginHttpCache();
    try {
      if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
        const keys = await caches.keys();
        await Promise.allSettled(keys.map(k => caches.delete(k)));
      }
    } catch {
      // ignore CacheStorage errors
    }
    try {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set('_foxf_r', String(Date.now()));
      window.location.replace(nextUrl.href);
    } catch {
      window.location?.reload?.();
    }
  }

  async function detectAndHealStaleBundle() {
    if (typeof fetch !== 'function') return;
    try {
      // Clean temporary cache-buster param from URL bar after hard reload
      const curUrl = new URL(window.location.href);
      if (curUrl.searchParams.has('_foxf_r')) {
        curUrl.searchParams.delete('_foxf_r');
        window.history?.replaceState?.(null, '', curUrl.pathname + curUrl.search + curUrl.hash);
      }
    } catch {
      // ignore
    }
    try {
      const manifestUrl = new URL('./manifest.json', import.meta.url).href;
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
      const freshHref = new URL(`./style.css?v=${UI_BUILD_ID}`, import.meta.url).href;
      const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
      const existing = links.find(l => /\/style\.css(\?|$)/i.test(l.getAttribute('href') || '') && (l.href || '').startsWith(new URL('./', import.meta.url).href));
      if (existing) {
        if (!existing.href.includes(`v=${UI_BUILD_ID}`)) {
          existing.href = freshHref;
        }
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

  function buildDiagnosticJsonString() {
    const bundle = controller.exportDiagnosticBundle({ buildId: UI_BUILD_ID });
    return JSON.stringify(bundle, null, 2);
  }

  function buildFullLedgerJsonString() {
    const payload = controller.exportFullLedger({ buildId: UI_BUILD_ID });
    if (!payload) throw new Error('当前无活跃聊天账本可导出');
    return JSON.stringify(payload, null, 2);
  }

  function downloadFullLedger() {
    try {
      const json = buildFullLedgerJsonString();
      const pad = n => String(n).padStart(2, '0');
      const now = new Date();
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const filename = `foxfolio-ledger-${stamp}.json`;
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(url);
      }, 1500);
      return { ok: true, filename, sizeKb: Math.max(1, Math.round(json.length / 1024)) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function copyFullLedger() {
    try {
      const json = buildFullLedgerJsonString();
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
      } else {
        const ta = document.createElement('textarea');
        ta.value = json;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      return { ok: true, sizeKb: Math.max(1, Math.round(json.length / 1024)) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function downloadDiagnosticBundle() {
    try {
      const json = buildDiagnosticJsonString();
      const pad = n => String(n).padStart(2, '0');
      const now = new Date();
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const filename = `foxfolio-diag-${stamp}.json`;
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(url);
      }, 1500);
      return { ok: true, filename, sizeKb: Math.max(1, Math.round(json.length / 1024)) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function copyDiagnosticBundle() {
    try {
      const json = buildDiagnosticJsonString();
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
      } else {
        const ta = document.createElement('textarea');
        ta.value = json;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      return { ok: true, sizeKb: Math.max(1, Math.round(json.length / 1024)) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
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

  const bootstrapBrowser = () => {
    void detectAndHealStaleBundle();
    ensureFreshStylesheet();
    applyUiTheme(getCurrentUiThemeId());
    bindGlobalDiagnosticErrorCapture();
    controller.logDiagnostic('sys', 'boot', {
      buildId: UI_BUILD_ID,
      ext: controller.detectSelfExtensionInfo(),
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    });
    mountTopbarBadge();
    mountWandMenuEntry();
    mountExtensionSettingsDrawer();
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
