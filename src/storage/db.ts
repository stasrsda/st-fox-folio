/**
 * FoxFolio v3 Dexie.js Split-Table IndexedDB Store & Legacy Auto-Migrator
 *
 * Splits a Ledger into 4 indexed tables so frequent floor saves never re-serialize
 * megabytes of embedding vectors or cold observations:
 *   - `ledgers`      : core metadata, peers, relations, threads, epochs, sagas, worldState, customTables
 *   - `observations` : indexed by `[ledgerId+sourceFloor]` and `[ledgerId+archived]`
 *   - `voiceCorpus`  : indexed by `[ledgerId+speaker]` (verified voice quotes)
 *   - `embeddings`   : isolated vector store (`pk = ledgerId::entryId`), synced incrementally by textHash
 *   - `templates`    : reusable custom table schema templates
 *
 * Also supports automatic, non-destructive one-time migration from legacy `arc_ledger_v2` IDB blobs.
 */

import Dexie, { type Table } from 'dexie';
import type { Ledger, Observation, VoiceCorpusItem, EmbeddingStore } from '../types/index.js';

export const DEXIE_DB_NAME = 'foxfolio_v3';

export interface LedgerCoreRecord {
  ledgerId: string;
  boundChatId: string;
  updatedAt: number;
  core: Record<string, any>;
}

export interface ObservationRecord {
  pk: string;
  ledgerId: string;
  id: string;
  sourceFloor: number;
  archived: number;
  orderIdx: number;
  data: Observation;
}

export interface VoiceCorpusRecord {
  pk: string;
  ledgerId: string;
  id: string;
  speaker: string;
  floor: number;
  orderIdx?: number;
  data: VoiceCorpusItem;
}

export interface EmbeddingRecord {
  pk: string;
  ledgerId: string;
  entryId: string;
  textHash: string;
  data: any;
}

export interface TemplateRecord {
  key: string;
  value: any;
}

export class FoxFolioDexieDB extends Dexie {
  ledgers!: Table<LedgerCoreRecord, string>;
  observations!: Table<ObservationRecord, string>;
  voiceCorpus!: Table<VoiceCorpusRecord, string>;
  embeddings!: Table<EmbeddingRecord, string>;
  templates!: Table<TemplateRecord, string>;

  constructor(name = DEXIE_DB_NAME) {
    super(name);
    this.version(1).stores({
      ledgers: 'ledgerId, boundChatId, updatedAt',
      observations: 'pk, ledgerId, [ledgerId+sourceFloor], [ledgerId+archived]',
      voiceCorpus: 'pk, ledgerId, [ledgerId+speaker]',
      embeddings: 'pk, ledgerId',
      templates: 'key',
    });
  }
}

/**
 * Splits a full in-memory Ledger into normalized table payloads without mutating the caller's object.
 */
export function splitLedgerForTables(ledgerKey: string, ledger: Partial<Ledger> & Record<string, any>) {
  const safe = ledger && typeof ledger === 'object' ? ledger : {};
  const observations = Array.isArray(safe.observations) ? safe.observations : [];
  const voiceCorpus = Array.isArray(safe.voiceCorpus) ? safe.voiceCorpus : [];
  const embeddingIndex = (safe.embeddingIndex && typeof safe.embeddingIndex === 'object' && !Array.isArray(safe.embeddingIndex))
    ? safe.embeddingIndex as EmbeddingStore
    : {};

  const core: Record<string, any> = { ...safe };
  delete core.observations;
  delete core.voiceCorpus;
  delete core.embeddingIndex;

  const coreRecord: LedgerCoreRecord = {
    ledgerId: ledgerKey,
    boundChatId: String(safe.boundChatId || ''),
    updatedAt: Number.isFinite(Number(safe.updatedAt)) ? Number(safe.updatedAt) : Date.now(),
    core,
  };

  const obsRecords: ObservationRecord[] = observations.map((obs, idx) => {
    const id = String(obs?.id || `obs_idx_${idx}`);
    return {
      pk: `${ledgerKey}::${id}`,
      ledgerId: ledgerKey,
      id,
      sourceFloor: Number.isFinite(Number(obs?.sourceFloor)) ? Number(obs.sourceFloor) : -1,
      archived: obs?.archived === true ? 1 : 0,
      orderIdx: idx,
      data: obs,
    };
  });

  const voiceRecords: VoiceCorpusRecord[] = voiceCorpus.map((vc, idx) => {
    const id = String(vc?.id || `vc_idx_${idx}`);
    return {
      pk: `${ledgerKey}::${id}`,
      ledgerId: ledgerKey,
      id,
      orderIdx: idx,
      speaker: String(vc?.speaker || ''),
      floor: Number.isFinite(Number(vc?.floor)) ? Number(vc.floor) : -1,
      data: vc,
    };
  });

  const embeddingRecords: EmbeddingRecord[] = [];
  for (const [entryId, entry] of Object.entries(embeddingIndex)) {
    if (!entry) continue;
    embeddingRecords.push({
      pk: `${ledgerKey}::${entryId}`,
      ledgerId: ledgerKey,
      entryId,
      textHash: entryId === '_meta'
        ? JSON.stringify(entry)
        : String((entry as any).textHash || ''),
      data: entry,
    });
  }

  return { coreRecord, obsRecords, voiceRecords, embeddingRecords };
}

/**
 * Rehydrates split table records back into a canonical Ledger object.
 */
export function rehydrateLedgerFromTables(
  coreRecord: LedgerCoreRecord | undefined | null,
  obsRecords: ObservationRecord[] = [],
  voiceRecords: VoiceCorpusRecord[] = [],
  embeddingRecords: EmbeddingRecord[] = [],
): Ledger | null {
  if (!coreRecord || !coreRecord.core) return null;

  const observations = obsRecords
    .slice()
    .sort((a, b) => (a.orderIdx - b.orderIdx) || (a.sourceFloor - b.sourceFloor))
    .map(r => r.data);

  const voiceCorpus = voiceRecords
    .slice()
    .sort((a, b) => (a.orderIdx ?? a.floor) - (b.orderIdx ?? b.floor))
    .map(r => r.data);

  const embeddingIndex: Record<string, any> = {};
  for (const r of embeddingRecords) {
    if (r && r.entryId && r.data) {
      embeddingIndex[r.entryId] = r.data;
    }
  }

  return {
    ...coreRecord.core,
    observations,
    voiceCorpus,
    ...(Object.keys(embeddingIndex).length > 0 ? { embeddingIndex } : {}),
  } as Ledger;
}

export interface SplitStoreOptions {
  dbName?: string;
  legacyStore?: {
    getLedger?: (key: string) => Promise<any>;
    getTemplate?: (key: string) => Promise<any>;
    getAllTemplates?: () => Promise<Record<string, any>>;
  } | null;
}

/**
 * Creates a split-table store backed by Dexie.js in browser environments
 * (with automatic transparent migration from legacy `arc_ledger_v2` blobs),
 * or an in-memory split-table mirror in headless Node.js environments.
 */
export function createDexieLedgerStore(options: SplitStoreOptions = {}) {
  const legacyStore = options.legacyStore || null;
  const hasBrowserIdb = typeof globalThis !== 'undefined' && Boolean((globalThis as any).indexedDB && (globalThis as any).IDBKeyRange);
  let db: FoxFolioDexieDB | null = null;

  // In-memory split-table fallback (exercises identical split/rehydrate paths when IDB is unavailable)
  const memLedgers = new Map<string, LedgerCoreRecord>();
  const memObs = new Map<string, ObservationRecord[]>();
  const memVoice = new Map<string, VoiceCorpusRecord[]>();
  const memEmb = new Map<string, Map<string, EmbeddingRecord>>();
  const memTemplates = new Map<string, any>();

  function getDb(): FoxFolioDexieDB | null {
    if (!hasBrowserIdb) return null;
    if (!db) {
      db = new FoxFolioDexieDB(options.dbName || DEXIE_DB_NAME);
    }
    return db;
  }

  async function saveSplitToMemory(key: string, value: any) {
    const { coreRecord, obsRecords, voiceRecords, embeddingRecords } = splitLedgerForTables(key, value);
    memLedgers.set(key, structuredClone(coreRecord));
    memObs.set(key, structuredClone(obsRecords));
    memVoice.set(key, structuredClone(voiceRecords));
    const embMap = new Map<string, EmbeddingRecord>();
    for (const r of embeddingRecords) embMap.set(r.entryId, structuredClone(r));
    memEmb.set(key, embMap);
  }

  async function loadSplitFromMemory(key: string): Promise<Ledger | null> {
    const core = memLedgers.get(key);
    if (!core) return null;
    const obs = memObs.get(key) || [];
    const vc = memVoice.get(key) || [];
    const emb = Array.from(memEmb.get(key)?.values() || []);
    return structuredClone(rehydrateLedgerFromTables(core, obs, vc, emb));
  }

  async function setLedger(key: string, value: any): Promise<void> {
    const dexie = getDb();
    if (!dexie) {
      await saveSplitToMemory(key, value);
      return;
    }

    const { coreRecord, obsRecords, voiceRecords, embeddingRecords } = splitLedgerForTables(key, value);

    // 1. Atomic write for core ledger + observations + voiceCorpus
    await dexie.transaction('rw', [dexie.ledgers, dexie.observations, dexie.voiceCorpus], async () => {
      await dexie.ledgers.put(coreRecord);
      await dexie.observations.where('ledgerId').equals(key).delete();
      if (obsRecords.length > 0) await dexie.observations.bulkPut(obsRecords);
      await dexie.voiceCorpus.where('ledgerId').equals(key).delete();
      if (voiceRecords.length > 0) await dexie.voiceCorpus.bulkPut(voiceRecords);
    });

    // 2. Incremental differential sync for embeddings (isolated so vector QuotaExceeded never breaks core memory!)
    try {
      const existingEmb = await dexie.embeddings.where('ledgerId').equals(key).toArray();
      const existingByPk = new Map(existingEmb.map(r => [r.pk, r.textHash]));
      const nextPks = new Set(embeddingRecords.map(r => r.pk));

      const toPut = embeddingRecords.filter(r => existingByPk.get(r.pk) !== r.textHash);
      const toDelete = existingEmb.filter(r => !nextPks.has(r.pk)).map(r => r.pk);

      if (toPut.length > 0 || toDelete.length > 0) {
        await dexie.transaction('rw', dexie.embeddings, async () => {
          if (toDelete.length > 0) await dexie.embeddings.bulkDelete(toDelete);
          if (toPut.length > 0) await dexie.embeddings.bulkPut(toPut);
        });
      }
    } catch {
      // Non-fatal: core ledger & observations are already safely persisted; vectors can be rebuilt anytime.
    }
  }

  async function getLedger(key: string): Promise<Ledger | null> {
    const dexie = getDb();
    if (!dexie) {
      const memHit = await loadSplitFromMemory(key);
      if (memHit) return memHit;
      if (legacyStore?.getLedger) {
        const legacy = await legacyStore.getLedger(key);
        if (legacy && typeof legacy === 'object') {
          await saveSplitToMemory(key, legacy);
          return structuredClone(legacy);
        }
      }
      return null;
    }

    // A concurrent save must not pair old core metadata with new observations.
    const stored = await dexie.transaction('r', [dexie.ledgers, dexie.observations, dexie.voiceCorpus, dexie.embeddings], async () => {
      const coreRecord = await dexie.ledgers.get(key);
      if (!coreRecord) return null;
      const [obsRecords, voiceRecords, embeddingRecords] = await Promise.all([
        dexie.observations.where('ledgerId').equals(key).toArray(),
        dexie.voiceCorpus.where('ledgerId').equals(key).toArray(),
        dexie.embeddings.where('ledgerId').equals(key).toArray(),
      ]);
      return rehydrateLedgerFromTables(coreRecord, obsRecords, voiceRecords, embeddingRecords);
    });
    if (stored) return stored;

    // Transparent one-time migration from legacy `arc_ledger_v2` IDB store
    if (legacyStore?.getLedger) {
      try {
        const legacy = await legacyStore.getLedger(key);
        if (legacy && typeof legacy === 'object') {
          await setLedger(key, legacy);
          return legacy;
        }
      } catch {
        // ignore legacy read failure
      }
    }
    return null;
  }

  async function deleteLedger(key: string): Promise<void> {
    const dexie = getDb();
    if (!dexie) {
      memLedgers.delete(key);
      memObs.delete(key);
      memVoice.delete(key);
      memEmb.delete(key);
      return;
    }
    await dexie.transaction('rw', [dexie.ledgers, dexie.observations, dexie.voiceCorpus, dexie.embeddings], async () => {
      await dexie.ledgers.delete(key);
      await dexie.observations.where('ledgerId').equals(key).delete();
      await dexie.voiceCorpus.where('ledgerId').equals(key).delete();
      await dexie.embeddings.where('ledgerId').equals(key).delete();
    });
  }

  async function clearEmbeddingsForLedger(key: string): Promise<void> {
    const dexie = getDb();
    if (!dexie) {
      memEmb.delete(key);
      return;
    }
    await dexie.embeddings.where('ledgerId').equals(key).delete();
  }

  async function getTemplate(key: string): Promise<any> {
    const dexie = getDb();
    if (!dexie) {
      if (memTemplates.has(key)) return structuredClone(memTemplates.get(key));
      return legacyStore?.getTemplate ? legacyStore.getTemplate(key) : null;
    }
    const row = await dexie.templates.get(key);
    if (row) return row.value;
    if (legacyStore?.getTemplate) {
      const legacy = await legacyStore.getTemplate(key);
      if (legacy != null) {
        await dexie.templates.put({ key, value: legacy });
        return legacy;
      }
    }
    return null;
  }

  async function setTemplate(key: string, value: any): Promise<void> {
    const dexie = getDb();
    if (!dexie) {
      memTemplates.set(key, structuredClone(value));
      return;
    }
    await dexie.templates.put({ key, value });
  }

  async function deleteTemplate(key: string): Promise<void> {
    const dexie = getDb();
    if (!dexie) {
      memTemplates.delete(key);
      return;
    }
    await dexie.templates.delete(key);
  }

  async function getAllTemplates(): Promise<Record<string, any>> {
    const dexie = getDb();
    if (!dexie) {
      const out: Record<string, any> = {};
      for (const [k, v] of memTemplates.entries()) out[k] = structuredClone(v);
      return out;
    }
    const rows = await dexie.templates.toArray();
    const out: Record<string, any> = {};
    for (const r of rows) out[r.key] = r.value;
    if (Object.keys(out).length === 0 && legacyStore?.getAllTemplates) {
      const legacyAll = await legacyStore.getAllTemplates();
      if (legacyAll && typeof legacyAll === 'object') {
        const entries = Object.entries(legacyAll).map(([key, value]) => ({ key, value }));
        if (entries.length > 0) await dexie.templates.bulkPut(entries);
        return legacyAll;
      }
    }
    return out;
  }

  return {
    getLedger,
    setLedger,
    deleteLedger,
    clearEmbeddingsForLedger,
    getTemplate,
    setTemplate,
    deleteTemplate,
    getAllTemplates,
    close: () => {
      if (db) {
        db.close();
        db = null;
      }
    },
  };
}
