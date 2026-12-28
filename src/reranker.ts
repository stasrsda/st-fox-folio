/**
 * Optional Enhancement Slot 3: Cross-Encoder Reranker (ArcLedger / FoxFolio)
 *
 * Default-disabled (`enabled: false`) standard `/rerank` Cross-Encoder精排 slot
 * compatible with SiliconFlow (BGE-Reranker-v2-m3), Jina, Cohere, and OpenAI-style
 * `/v1/rerank` endpoints.
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 *
 * Features:
 * - Zero network requests and zero errors when disabled.
 * - Accepts standard `{ model, query, documents, top_n, return_documents: false }` payload.
 * - Normalizes `results[]` or `data[]` responses with `{ index, relevance_score | score }`.
 * - Structured visible error diagnostics (`onError`) + `STRICT_SLOT_HALT` in strict mode.
 */

import {
  buildSlotDiagnostic,
  executeSlotJsonRequest,
  resolveSlotFailure,
} from './decision-router.js';

export const DEFAULT_RERANKER_CONFIG = Object.freeze({
  enabled: false,
  baseUrl: '',
  apiKey: '',
  model: 'BAAI/bge-reranker-v2-m3',
  topN: 10,
  strictHaltOnError: false,
  timeoutMs: 60000,
});

function resolveRerankEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/rerank$/i.test(clean)) return clean;
  return `${clean}/rerank`;
}

function parseRerankItems(raw) {
  const list = Array.isArray(raw?.results)
    ? raw.results
    : (Array.isArray(raw?.data) ? raw.data : null);
  if (!list) return null;

  const normalized = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const idx = Number(item.index);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const rawScore = item.relevance_score ?? item.score ?? item.relevanceScore;
    const score = Number.isFinite(Number(rawScore)) ? Number(rawScore) : 0;
    normalized.push({ index: idx, score });
  }
  normalized.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return normalized;
}

function extractCandidateText(cand) {
  if (!cand || typeof cand !== 'object') return '';
  if (typeof cand.text === 'string' && cand.text.trim()) return cand.text.trim();
  const parts = [
    cand.fact,
    cand.summary,
    cand.title,
    cand.detail,
    cand.name,
    cand.description,
    Array.isArray(cand.verifiedQuotes)
      ? cand.verifiedQuotes.map(q => q?.text || '').filter(Boolean).join(' ')
      : '',
  ].filter(Boolean);
  return parts.join(' ').trim();
}

/**
 * Creates a pluggable Cross-Encoder Reranker slot client.
 *
 * @param {object} [config]
 * @param {{ fetchImpl?: Function, onError?: Function }} [deps]
 */
export function createReranker(config: Record<string, any> = {}, deps: Record<string, any> = {}) {
  const cfg = { ...DEFAULT_RERANKER_CONFIG, ...(config || {}) };
  const fetchImpl = deps?.fetchImpl || globalThis.fetch;
  const onError = typeof deps?.onError === 'function' ? deps.onError : null;

  function isEnabled() {
    return Boolean(cfg.enabled);
  }

  async function rerankCandidates({
    query = '',
    candidates = [],
    topN,
    signal,
  }: Record<string, any> = {}) {
    const cleanQuery = String(query || '').trim();
    const list = Array.isArray(candidates) ? candidates : [];
    const fallbackOut = {
      rankedIds: list.map(c => c?.id).filter(Boolean),
      scoresById: {},
      applied: false,
      fallback: true,
    };

    if (!isEnabled() || !cleanQuery || list.length <= 1) {
      return fallbackOut;
    }

    const url = resolveRerankEndpoint(cfg.baseUrl);
    if (!url) {
      const diagnostic = buildSlotDiagnostic({
        slot: 'reranker',
        category: 'config_error',
        message: 'Reranker baseUrl is empty',
      });
      return resolveSlotFailure({
        diag: diagnostic,
        strictHaltOnError: cfg.strictHaltOnError,
        onError,
        buildFallback: () => fallbackOut,
      });
    }

    const documents = list.map(c => extractCandidateText(c).slice(0, 1000) || String(c?.id || ''));
    const requestedTopN = Number.isFinite(Number(topN)) && Number(topN) > 0
      ? Math.min(list.length, Math.floor(Number(topN)))
      : Math.min(list.length, Math.max(1, Math.floor(Number(cfg.topN) || 10)));

    const headers = {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${String(cfg.apiKey).trim()}` } : {}),
    };
    const body = {
      model: String(cfg.model || DEFAULT_RERANKER_CONFIG.model).trim(),
      query: cleanQuery,
      documents,
      top_n: requestedTopN,
      return_documents: false,
    };

    const req = await executeSlotJsonRequest({
      slot: 'reranker',
      endpoint: url,
      headers,
      body,
      timeoutMs: cfg.timeoutMs,
      signal,
      fetchImpl,
    });

    if (req.aborted) {
      return { ...fallbackOut, aborted: true };
    }
    if (!req.ok) {
      return resolveSlotFailure({
        diag: req.diagnostic,
        strictHaltOnError: cfg.strictHaltOnError,
        onError,
        buildFallback: () => fallbackOut,
      });
    }

    const parsed = parseRerankItems(req.data);
    if (!parsed || parsed.length === 0) {
      const diagnostic = buildSlotDiagnostic({
        slot: 'reranker',
        status: req.status,
        category: 'parse_error',
        message: 'Reranker response missing valid results[]/data[] array',
        rawSnippet: req.rawText,
      });
      return resolveSlotFailure({
        diag: diagnostic,
        strictHaltOnError: cfg.strictHaltOnError,
        onError,
        buildFallback: () => fallbackOut,
      });
    }

    const rankedIds = [];
    const scoresById: Record<string, any> = {};
    const seen = new Set<any>();
    for (const item of parsed) {
      const cand = list[item.index];
      if (!cand?.id || seen.has(cand.id)) continue;
      seen.add(cand.id);
      rankedIds.push(cand.id);
      scoresById[cand.id] = item.score;
    }
    for (const cand of list) {
      if (cand?.id && !seen.has(cand.id)) {
        seen.add(cand.id);
        rankedIds.push(cand.id);
      }
    }

    return {
      rankedIds,
      scoresById,
      applied: true,
      fallback: false,
    };
  }

  async function testConnection({ signal }: Record<string, any> = {}) {
    const url = resolveRerankEndpoint(cfg.baseUrl);
    if (!url) {
      const diagnostic = buildSlotDiagnostic({
        slot: 'reranker',
        category: 'config_error',
        message: '请先填写 Reranker API Base URL（如 https://api.siliconflow.cn/v1）',
      });
      onError?.(diagnostic);
      return { ok: false, status: 0, message: diagnostic.message, diagnostic };
    }

    const headers = {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${String(cfg.apiKey).trim()}` } : {}),
    };
    const body = {
      model: String(cfg.model || DEFAULT_RERANKER_CONFIG.model).trim(),
      query: '客栈旧伤',
      documents: ['苏清寒在客栈二楼发现左手旧伤渗血', '今天街市天气晴朗'],
      top_n: 2,
      return_documents: false,
    };

    const req = await executeSlotJsonRequest({
      slot: 'reranker',
      endpoint: url,
      headers,
      body,
      timeoutMs: cfg.timeoutMs,
      signal,
      fetchImpl,
    });

    if (req.aborted) {
      return { ok: false, aborted: true, status: 0, message: '连接测试已取消' };
    }
    if (!req.ok) {
      onError?.(req.diagnostic);
      return {
        ok: false,
        status: req.status || 0,
        message: req.diagnostic?.message || 'Reranker 连接测试失败',
        diagnostic: req.diagnostic,
      };
    }

    const parsed = parseRerankItems(req.data);
    if (!parsed || parsed.length === 0) {
      const diagnostic = buildSlotDiagnostic({
        slot: 'reranker',
        status: req.status,
        category: 'parse_error',
        message: '返回体缺少 results[]/data[] 排序结果',
        rawSnippet: req.rawText,
      });
      onError?.(diagnostic);
      return { ok: false, status: req.status, message: diagnostic.message, diagnostic };
    }

    return {
      ok: true,
      status: req.status || 200,
      message: `Reranker 连通成功（top0=#${parsed[0].index}, score=${parsed[0].score.toFixed(3)}）`,
    };
  }

  return {
    isEnabled,
    rerankCandidates,
    testConnection,
    getConfig: () => ({ ...cfg }),
  };
}
