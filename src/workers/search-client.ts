/**
 * FoxFolio v3 Search Worker Client
 *
 * Dispatches heavy local hybrid retrieval (BM25 + Causal PPR) and vector cosine ranking
 * to `search.worker.ts` in browser environments, and seamlessly falls back to synchronous
 * execution in Node.js tests or CSP-restricted WebViews.
 */

import { executeSearchWorkerOp, type WorkerResponse } from './search.worker.js';

export interface SearchWorkerClient {
  isWorkerActive: () => boolean;
  hybridRetrieve: (queryText: string, ledger: Record<string, any>, options?: Record<string, any>) => Promise<any[]>;
  cosineRank: (params: {
    queryVec: number[];
    entries: Array<{ id: string; vec: number[] }>;
    topK?: number;
    minScore?: number;
  }) => Promise<Array<{ id: string; score: number }>>;
  terminate: () => void;
}

export function createSearchWorkerClient({
  enableWorker = true,
  timeoutMs = 8000,
}: {
  enableWorker?: boolean;
  timeoutMs?: number;
} = {}): SearchWorkerClient {
  let worker: Worker | null = null;
  let workerBroken = false;
  let nextReqId = 1;
  const pending = new Map<number, {
    resolve: (val: any) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  function ensureWorker(): Worker | null {
    if (!enableWorker || workerBroken) return null;
    if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
    if (worker) return worker;
    try {
      worker = new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const res = ev?.data;
        if (!res || typeof res.reqId !== 'number') return;
        const waiter = pending.get(res.reqId);
        if (!waiter) return;
        clearTimeout(waiter.timer);
        pending.delete(res.reqId);
        if (res.ok) waiter.resolve(res.result);
        else waiter.reject(new Error(res.error || 'Search worker failed'));
      };
      worker.onerror = () => {
        workerBroken = true;
        for (const [id, waiter] of pending.entries()) {
          clearTimeout(waiter.timer);
          pending.delete(id);
          waiter.reject(new Error('Search worker crashed'));
        }
        try { worker?.terminate(); } catch { /* ignore */ }
        worker = null;
      };
      return worker;
    } catch {
      workerBroken = true;
      worker = null;
      return null;
    }
  }

  async function callOp(op: 'hybrid_retrieve' | 'cosine_rank', payload: Record<string, any>): Promise<any> {
    const w = ensureWorker();
    if (!w) {
      return executeSearchWorkerOp(op, payload);
    }
    const reqId = nextReqId++;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(reqId);
          reject(new Error('Search worker timeout'));
        }, timeoutMs);
        pending.set(reqId, { resolve, reject, timer });
        w.postMessage({ reqId, op, payload });
      });
    } catch {
      // Graceful fallback to synchronous execution so recall NEVER fails due to worker issues
      return executeSearchWorkerOp(op, payload);
    }
  }

  return {
    isWorkerActive: () => Boolean(worker && !workerBroken),
    hybridRetrieve: (queryText, ledger, options = {}) =>
      callOp('hybrid_retrieve', { queryText, ledger, options }),
    cosineRank: (params) =>
      callOp('cosine_rank', params),
    terminate: () => {
      for (const [id, waiter] of pending.entries()) {
        clearTimeout(waiter.timer);
        pending.delete(id);
        waiter.reject(new Error('Search worker terminated'));
      }
      if (worker) {
        try { worker.terminate(); } catch { /* ignore */ }
        worker = null;
      }
    },
  };
}
