/**
 * FoxFolio v3 Off-Main-Thread Search Web Worker
 *
 * Runs CPU-intensive local BM25 + Causal-Graph PPR + Vector Cosine Similarity ranking
 * off the UI main thread so mobile WebViews (TauriTavern) stay 60fps even on 1,000+ floor saves.
 */

import { hybridLocalRetrieveObservations } from '../local-search.js';

export interface WorkerRequest {
  reqId: number;
  op: 'hybrid_retrieve' | 'cosine_rank';
  payload: Record<string, any>;
}

export interface WorkerResponse {
  reqId: number;
  ok: boolean;
  result?: any;
  error?: string;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function runCosineRank({
  queryVec,
  entries = [],
  topK = 20,
  minScore = 0.2,
}: {
  queryVec: number[];
  entries: Array<{ id: string; vec: number[] }>;
  topK?: number;
  minScore?: number;
}) {
  if (!Array.isArray(queryVec) || queryVec.length === 0 || !Array.isArray(entries)) return [];
  const scored: Array<{ id: string; score: number }> = [];
  for (const item of entries) {
    if (!item || !item.id || !Array.isArray(item.vec)) continue;
    const score = cosineSimilarity(queryVec, item.vec);
    if (score >= minScore) {
      scored.push({ id: item.id, score: Number(score.toFixed(6)) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, topK));
}

export function executeSearchWorkerOp(op: WorkerRequest['op'], payload: Record<string, any> = {}) {
  if (op === 'hybrid_retrieve') {
    return hybridLocalRetrieveObservations(
      payload.queryText || '',
      payload.ledger || {},
      payload.options || {},
    );
  }
  if (op === 'cosine_rank') {
    return runCosineRank({
      queryVec: payload.queryVec || [],
      entries: payload.entries || [],
      topK: payload.topK ?? 20,
      minScore: payload.minScore ?? 0.2,
    });
  }
  throw new Error(`Unknown search worker op: ${String(op)}`);
}

// Browser Worker message loop (guarded so Node.js imports stay side-effect free)
if (typeof self !== 'undefined' && typeof (self as any).postMessage === 'function' && typeof (globalThis as any).window === 'undefined') {
  (self as any).onmessage = (ev: MessageEvent<WorkerRequest>) => {
    const req = ev?.data;
    if (!req || typeof req.reqId !== 'number') return;
    try {
      const result = executeSearchWorkerOp(req.op, req.payload);
      (self as any).postMessage({ reqId: req.reqId, ok: true, result } satisfies WorkerResponse);
    } catch (err: any) {
      (self as any).postMessage({
        reqId: req.reqId,
        ok: false,
        error: err?.message || String(err),
      } satisfies WorkerResponse);
    }
  };
}
