/**
 * FoxFolio (狐影笺) Persistent Diagnostic Flight Recorder
 *
 * Captures structured runtime telemetry (turn timings, gate reasons, LLM outcomes,
 * backfill/one-click steps, visible errors, and uncaught FoxFolio exceptions) into
 * a bounded ring buffer persisted in localStorage so mobile alpha testers can export
 * a single redacted JSON diagnostic bundle for instant root-cause analysis.
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

const DEFAULT_STORAGE_KEY = 'arc_ledger_v2_diag_flight_log';
const DEFAULT_MAX_EVENTS = 500;
const MAX_STORAGE_BYTES = 300000;
const SAVE_DEBOUNCE_MS = 1500;

const SECRET_KEY_RE = /(apiKey|api_key|x-goog-api-key|x-api-key|authToken|accessToken|refreshToken|sessionToken|bearerToken|secret|password|authorization|cookie)/i;

function maskSecretValue(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  if (s.length <= 6) return '***REDACTED***';
  return `${s.slice(0, 3)}***${s.slice(-2)}(len:${s.length})`;
}

/**
 * Recursively clones an object while redacting any API keys / secrets / tokens
 * and capping oversized strings so the exported bundle stays safe and compact.
 */
export function redactSensitiveData(value, { maxStringLen = 600, depth = 0 }: Record<string, any> = {}) {
  if (depth > 8) return '[MaxDepth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const cleaned = value
      .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer ***REDACTED***')
      .replace(/([?&]key=)[^&\s"'`]+/gi, '$1***REDACTED***')
      .replace(/\bsk-[A-Za-z0-9_\-]{12,}/g, 'sk-***REDACTED***')
      .replace(/\bAIza[A-Za-z0-9_\-]{20,}/g, 'AIza***REDACTED***');
    return cleaned.length > maxStringLen ? `${cleaned.slice(0, maxStringLen)}…[+${cleaned.length - maxStringLen}c]` : cleaned;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 80).map(item => redactSensitiveData(item, { maxStringLen, depth: depth + 1 }));
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of (Object.entries(value) as [string, any][])) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = typeof v === 'string' ? maskSecretValue(v) : (v ? '***REDACTED***' : '');
      } else {
        out[k] = redactSensitiveData(v, { maxStringLen, depth: depth + 1 });
      }
    }
    return out;
  }
  return String(value);
}

export function createDiagnosticLogger({
  storageKey = DEFAULT_STORAGE_KEY,
  maxEvents = DEFAULT_MAX_EVENTS,
  storage = null,
}: Record<string, any> = {}) {
  const getStorage = () => {
    if (storage) return storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  };

  let events = [];
  let llmExchanges = [];
  const MAX_LLM_EXCHANGES = 20;

  const loadFromStorage = () => {
    const st = getStorage();
    if (!st) return;
    try {
      const raw = st.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        events = parsed.slice(-maxEvents);
      }
    } catch {
      // ignore corrupted storage
    }
  };

  let saveTimer = null;
  const saveToStorageNow = () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const st = getStorage();
    if (!st) return;
    try {
      let serialized = JSON.stringify(events);
      while (serialized.length > MAX_STORAGE_BYTES && events.length > 20) {
        events = events.slice(Math.floor(events.length * 0.25));
        serialized = JSON.stringify(events);
      }
      st.setItem(storageKey, serialized);
    } catch {
      // ignore quota exceeded
    }
  };
  const scheduleSaveToStorage = () => {
    if (storage) {
      // Synchronous flush for injected test/custom storage mocks
      saveToStorageNow();
      return;
    }
    if (saveTimer) return;
    saveTimer = setTimeout(saveToStorageNow, SAVE_DEBOUNCE_MS);
  };
  if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function' && !storage) {
    try {
      globalThis.addEventListener('pagehide', saveToStorageNow);
    } catch {
      // ignore in non-browser environments
    }
  }

  loadFromStorage();

  function log(category, event, data = null, { level = 'info' }: Record<string, any> = {}) {
    const entry: Record<string, any> = {
      t: new Date().toISOString(),
      lvl: level,
      cat: String(category || 'sys'),
      ev: String(event || 'event'),
    };
    if (data !== null && data !== undefined) {
      entry.d = redactSensitiveData(data, { maxStringLen: 320 });
    }
    events.push(entry);
    if (events.length > maxEvents) {
      events.splice(0, events.length - maxEvents);
    }
    scheduleSaveToStorage();
    return entry;
  }

  function getEvents(limit = null) {
    if (Number.isFinite(limit) && limit > 0) {
      return events.slice(-Math.floor(limit));
    }
    return [...events];
  }

  function recordLlmExchange(exchange) {
    if (!exchange || typeof exchange !== 'object') return null;
    const cap = (s, n) => {
      const str = String(s ?? '');
      return str.length > n ? `${str.slice(0, n)}…[+${str.length - n}c]` : str;
    };
    const item = {
      t: new Date().toISOString(),
      role: String(exchange.role || 'unknown'),
      model: String(exchange.model || ''),
      channel: String(exchange.channel || 'direct'),
      latencyMs: Number(exchange.latencyMs) || 0,
      ok: Boolean(exchange.ok),
      finishReason: String(exchange.finishReason || ''),
      systemPrompt: redactSensitiveData(cap(exchange.systemPrompt, 8000), { maxStringLen: 8200 }),
      userPrompt: redactSensitiveData(cap(exchange.userPrompt, 30000), { maxStringLen: 30200 }),
      rawOutput: redactSensitiveData(cap(exchange.rawOutput, 16000), { maxStringLen: 16200 }),
      toolCalls: Array.isArray(exchange.toolCalls) ? redactSensitiveData(exchange.toolCalls, { maxStringLen: 2000 }) : [],
      ...(exchange.error ? { error: redactSensitiveData(String(exchange.error), { maxStringLen: 800 }) } : {}),
    };
    llmExchanges.push(item);
    if (llmExchanges.length > MAX_LLM_EXCHANGES) {
      llmExchanges.splice(0, llmExchanges.length - MAX_LLM_EXCHANGES);
    }
    return item;
  }

  function getLlmExchanges() {
    return [...llmExchanges];
  }

  function clear() {
    events = [];
    llmExchanges = [];
    const st = getStorage();
    try {
      st?.removeItem?.(storageKey);
    } catch {
      // ignore
    }
  }

  function buildExportBundle({
    buildId = '',
    version = '0.1测试版',
    settings = null,
    runtimeStatus = null,
    compiledSnapshot = null,
    ledger = null,
    traceLog = [],
    visibleErrors = [],
    env = null,
  }: Record<string, any> = {}) {
    const peersObj = ledger?.peers || {};
    const peersList = (Object.values(peersObj) as any[]).filter(Boolean);
    const tablesObj = ledger?.customTables || {};
    const tableSummary = (Object.entries(tablesObj) as [string, any][]).map(([tid, tbl]) => ({
      tableId: tid,
      name: tbl?.schema?.name || tid,
      colCount: Array.isArray(tbl?.schema?.columns) ? tbl.schema.columns.length : 0,
      rowCount: Array.isArray(tbl?.rows) ? tbl.rows.length : 0,
    }));

    return {
      schema: 'foxfolio-diagnostic-bundle-v1',
      exportedAt: new Date().toISOString(),
      plugin: {
        name: 'FoxFolio (狐影笺)',
        version,
        buildId,
      },
      environment: env || (typeof navigator !== 'undefined' ? {
        userAgent: navigator.userAgent,
        language: navigator.language,
        viewport: typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown',
        hrefOrigin: typeof location !== 'undefined' ? location.origin : 'unknown',
      } : { runtime: 'node' }),
      settingsRedacted: redactSensitiveData(settings || {}, { maxStringLen: 160 }),
      runtimeStatus: redactSensitiveData(runtimeStatus || {}, { maxStringLen: 260 }),
      compiledSummary: compiledSnapshot ? {
        effectiveReadMode: compiledSnapshot.effectiveReadMode,
        frozenAtFloor: compiledSnapshot.frozenAtFloor,
        reusedTurns: compiledSnapshot.reusedTurns,
        staticTokens: compiledSnapshot.staticTokens,
        dynamicTokens: compiledSnapshot.dynamicTokens,
        budgetTokens: compiledSnapshot.budgetTokens,
        compiledAt: compiledSnapshot.compiledAt,
      } : null,
      ledgerHealth: ledger ? {
        boundChatId: ledger.boundChatId || '',
        lastArchivedFloor: ledger.lastArchivedFloor ?? -1,
        lastReflectorFloor: ledger.lastReflectorFloor ?? -1,
        observationsCount: Array.isArray(ledger.observations) ? ledger.observations.length : 0,
        archivedObsCount: Array.isArray(ledger.observations) ? ledger.observations.filter(o => o?.archived).length : 0,
        epochsCount: Array.isArray(ledger.epochs) ? ledger.epochs.length : 0,
        peersCount: peersList.filter(p => p.status !== 'merged').length,
        relationsCount: Array.isArray(ledger.relations) ? ledger.relations.length : 0,
        threadsCount: Array.isArray(ledger.threads) ? ledger.threads.length : 0,
        mvuDetected: Boolean(ledger.mvuMirror?.detected),
        mvuSource: ledger.mvuMirror?.source || '',
        customTables: tableSummary,
      } : null,
      visibleErrors: redactSensitiveData(visibleErrors || [], { maxStringLen: 800 }),
      recentTraces: redactSensitiveData((traceLog || []).slice(0, 300), { maxStringLen: 600 }),
      flightEventsCount: events.length,
      flightEvents: [...events],
      debugLlmExchangesCount: llmExchanges.length,
      debugLlmExchanges: [...llmExchanges],
    };
  }

  return {
    log,
    getEvents,
    recordLlmExchange,
    getLlmExchanges,
    clear,
    buildExportBundle,
  };
}
