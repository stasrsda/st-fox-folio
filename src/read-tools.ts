/**
 * Unified 4 Read-Only Memory Recall Tools Core (ArcLedger v2).
 *
 * Shared by Mode 2 (src/subagent-runner.js) and Mode 3 (src/native-tools-bridge.js).
 * Strictly read-only: never mutates `ledger`, `chat`, or caller arguments.
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

import { cleanChatRange } from './regex-cleaner.js';
import { stripInnerOnlyBlocksFromText } from './block-classifier.js';
import {
  extractSearchGrams,
  scoreQueryOverlap,
  hybridLocalRetrieveObservations,
  reciprocalRankFusion,
} from './local-search.js';

const MAX_FLOORS_PER_CALL = 6;
const MAX_TOTAL_TEXT_CHARS = 12000;
const DEFAULT_SEARCH_LIMIT = 12;
const MAX_SEARCH_LIMIT = 30;
const DEFAULT_MAX_TABLE_ROWS = 15;
const MAX_TABLE_ROWS = 50;
const ALL_SEARCH_TYPES = Object.freeze(['observations', 'epochs', 'threads', 'relations', 'customTables']);
const ROW_META_KEYS = new Set(['sourceFloor', 'updatedFloor', 'lockedFields', 'fieldLockFloors', 'userLocked', 'updatedAt', '_fieldBackups']);

export const READ_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_memory_index',
      description:
        'List the macro memory index: epochs, dormant peers, custom table schemas, relation count, and waterline metadata.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_ledger',
      description:
        'Search observations (active and optionally archived), narrative threads, directed relations, and custom table rows using lexical/CJK bigram overlap and optional semantic recall.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keywords or natural-language search query',
          },
          includeArchived: {
            type: 'boolean',
            description: 'Include archived/folded observations when true (default false)',
          },
          includeSuperseded: {
            type: 'boolean',
            description: 'Include superseded/outdated observations when true (default false)',
          },
          peerId: {
            type: 'string',
            description: 'Optional peer ID (or peer name/alias) filter',
          },
          category: {
            type: 'string',
            description: 'Optional observation category filter',
          },
          frame: {
            type: 'string',
            description: 'Optional observation frame filter (present, flashback, dream, hypothetical, ooc)',
          },
          floorRange: {
            type: 'array',
            items: { type: 'integer', minimum: 0 },
            description: 'Optional [startFloor, endFloor] inclusive floor range filter for timeline retrieval',
          },
          types: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['observations', 'epochs', 'threads', 'relations', 'customTables'],
            },
            description: 'Optional subset of ledger record types to search',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_SEARCH_LIMIT,
            description: 'Maximum number of hits to return (default 12, max 30)',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_raw_floors',
      description:
        'Read original chat dialogue floors in an inclusive range, clamped to at most 6 floors and 12000 total chars. Cleans reasoning/system tags by default.',
      parameters: {
        type: 'object',
        properties: {
          startFloor: {
            type: 'integer',
            minimum: 0,
            description: 'Inclusive 0-based start floor index',
          },
          endFloor: {
            type: 'integer',
            minimum: 0,
            description: 'Inclusive 0-based end floor index (clamped to startFloor + 5)',
          },
          cleaned: {
            type: 'boolean',
            description: 'Strip <think>/regex noise when true (default true); preserve raw text when false',
          },
        },
        required: ['startFloor'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_entities_and_tables',
      description:
        'Inspect full peer profiles (including dormant/deceased peers), directed relations involving them, custom table rows, and optional MVU mirror snapshot.',
      parameters: {
        type: 'object',
        properties: {
          peerIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Peer IDs to inspect in full detail',
          },
          tableIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Custom table IDs whose rows should be returned',
          },
          includeRelations: {
            type: 'boolean',
            description: 'Include directed relations involving requested peerIds (default true)',
          },
          includeMvu: {
            type: 'boolean',
            description: 'Include current mvuMirror snapshot when true (default false)',
          },
          maxRowsPerTable: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_TABLE_ROWS,
            description: 'Maximum rows per requested table (default 50, max 100)',
          },
        },
      },
    },
  },
]);

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fallback for non-cloneable properties
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function resolveCanonicalPeerId(ledger, rawPeerId) {
  if (!rawPeerId || typeof rawPeerId !== 'string') return '';
  const trimmed = rawPeerId.trim();
  if (!trimmed) return '';
  if (trimmed === 'user') return 'user';

  const peers = ledger?.peers || {};
  let candidateId = trimmed;

  if (!peers[candidateId]) {
    const byName = (Object.values(peers) as any[]).find(
      p => p && p.status !== 'merged' && (p.name === trimmed || (Array.isArray(p.aliases) && p.aliases.includes(trimmed))),
    );
    if (!byName) return trimmed;
    candidateId = byName.id;
  }

  let cur = candidateId;
  const visited = new Set<any>();
  while (peers[cur]?.status === 'merged' && peers[cur].mergedInto) {
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = peers[cur].mergedInto;
  }
  return cur;
}

function buildPeerMatchSet(ledger, canonicalPeerId, rawPeerId) {
  const matchIds = new Set<any>();
  if (canonicalPeerId) matchIds.add(canonicalPeerId);
  if (rawPeerId) matchIds.add(rawPeerId);

  for (const peer of (Object.values(ledger?.peers || {}) as any[])) {
    if (!peer || typeof peer !== 'object') continue;
    if (peer.id === canonicalPeerId || resolveCanonicalPeerId(ledger, peer.id) === canonicalPeerId) {
      matchIds.add(peer.id);
    }
  }
  return matchIds;
}

function getPeerDisplayKeywords(ledger, peerIds: any[] = []) {
  const out = [];
  const peers = ledger?.peers || {};
  for (const pid of peerIds) {
    if (!pid) continue;
    out.push(pid);
    const p = peers[pid];
    if (p?.name) out.push(p.name);
    if (Array.isArray(p?.aliases)) out.push(...p.aliases);
  }
  return out;
}

function isPopulatedVectorStore(store) {
  if (!store || typeof store !== 'object') return false;
  if (Array.isArray(store)) return store.length > 0;
  if (store instanceof Map) return store.size > 0;
  return Object.keys(store).some(k => k !== '_meta');
}

function computeLexicalScore(query, queryGrams, text, keywords: any[] = []) {
  if (!query) return 1;
  if (queryGrams.size > 0) {
    return scoreQueryOverlap(queryGrams, text, keywords);
  }
  const qLower = query.toLowerCase();
  const hay = `${text || ''} ${keywords.join(' ')}`.toLowerCase();
  return hay.includes(qLower) ? 0.5 : 0;
}

function matchesPeerInList(list, peerMatchSet) {
  if (!Array.isArray(list)) return false;
  return list.some(id => peerMatchSet.has(id));
}

function observationMatchesFilters(ledger, obs, { includeArchived, includeSuperseded, peerMatchSet, category, frame }: Record<string, any>) {
  if (!obs || typeof obs !== 'object') return false;
  if (!includeArchived && obs.archived === true) return false;
  if (!includeSuperseded && Boolean(obs.supersededBy)) return false;
  if (category && obs.category !== category) return false;
  if (frame && (obs.frame || 'present') !== frame) return false;

  if (peerMatchSet) {
    const hitKnown = matchesPeerInList(obs.knownBy, peerMatchSet);
    const hitActors = matchesPeerInList(obs.actors, peerMatchSet);
    const hitPeers = matchesPeerInList(obs.peerIds, peerMatchSet);
    const hitClaims = Array.isArray(obs.claims) && obs.claims.some(c => peerMatchSet.has(resolveCanonicalPeerId(ledger, c?.speaker)));
    const hitQuotes = Array.isArray(obs.verifiedQuotes) && obs.verifiedQuotes.some(q => peerMatchSet.has(resolveCanonicalPeerId(ledger, q?.speaker)));
    if (!hitKnown && !hitActors && !hitPeers && !hitClaims && !hitQuotes) return false;
  }

  return true;
}

function formatObservationHit(obs, score, sources, causalIndex = null) {
  let causalLinks;
  if (causalIndex && obs?.id) {
    const parents = (Array.isArray(obs.causedBy) ? obs.causedBy : [])
      .map(id => causalIndex.byId.get(id))
      .filter(Boolean)
      .slice(0, 3)
      .map(p => ({ id: p.id, floor: p.sourceFloor ?? null, fact: String(p.fact || '').slice(0, 90) }));
    const children = (causalIndex.childrenById.get(obs.id) || [])
      .slice(0, 3)
      .map(c => ({ id: c.id, floor: c.sourceFloor ?? null, fact: String(c.fact || '').slice(0, 90) }));
    if (parents.length > 0 || children.length > 0) {
      causalLinks = {
        ...(parents.length > 0 ? { causedBy: parents } : {}),
        ...(children.length > 0 ? { ledTo: children } : {}),
      };
    }
  }
  return {
    type: 'observation',
    id: obs.id,
    score: Number(score.toFixed(4)),
    sources,
    sourceFloor: obs.sourceFloor ?? null,
    storyTime: obs.storyTime ?? '',
    frame: obs.frame || 'present',
    category: obs.category || 'event',
    visibility: obs.visibility || 'spoken',
    knownBy: deepClone(obs.knownBy || []),
    fact: obs.fact || '',
    claims: deepClone(obs.claims || []),
    verifiedQuotes: deepClone(obs.verifiedQuotes || []),
    priority: obs.priority || 'normal',
    pinned: Boolean(obs.pinned),
    archived: Boolean(obs.archived),
    ...(obs.supersededBy ? { supersededBy: obs.supersededBy, supersededFloor: obs.supersededFloor ?? null } : {}),
    ...(obs.epochId ? { epochId: obs.epochId } : {}),
    ...(causalLinks ? { causalLinks } : {}),
  };
}

function formatThreadHit(th, score, sources) {
  return {
    type: 'thread',
    id: th.id,
    score: Number(score.toFixed(4)),
    sources,
    threadType: th.type || 'plot_mystery',
    title: th.title || '',
    detail: th.detail || '',
    status: th.status || 'open',
    involvedPeers: deepClone(th.involvedPeers || []),
    knownBy: deepClone(th.knownBy || []),
    triggerCues: deepClone(th.triggerCues || []),
    sourceFloor: th.sourceFloor ?? null,
    updatedFloor: th.updatedFloor ?? null,
  };
}

function formatRelationHit(rel, score, sources) {
  return {
    type: 'relation',
    id: rel.id,
    score: Number(score.toFixed(4)),
    sources,
    fromId: rel.fromId,
    toId: rel.toId,
    label: rel.label || '',
    surfaceAttitude: rel.surfaceAttitude || '',
    innerAttitude: rel.innerAttitude || '',
    emotionalArc: rel.emotionalArc || '',
    openKnots: deepClone(rel.openKnots || []),
    secretsWithheld: deepClone(rel.secretsWithheld || []),
    debtsAndPromises: deepClone(rel.debtsAndPromises || []),
    sourceFloor: rel.sourceFloor ?? null,
    updatedFloor: rel.updatedFloor ?? null,
  };
}

function formatCustomTableRowHit(tableId, schema, pkValue, row, score, sources) {
  return {
    type: 'customTableRow',
    id: `${tableId}::${pkValue}`,
    score: Number(score.toFixed(4)),
    sources,
    tableId,
    tableName: schema?.name || tableId,
    primaryKeyValue: pkValue,
    sourceFloor: row?.sourceFloor ?? null,
    row: deepClone(row),
  };
}

function buildSearchRecords(ledger, options) {
  const { includeArchived, includeSuperseded, peerMatchSet, category, frame, floorRange, enabledTypes, chat = [] } = options;
  const eligibleRecords = new Map<any, any>();
  const hasObsOnlyFilter = Boolean(category || frame);
  const allObsList = Array.isArray(ledger?.observations) ? ledger.observations : [];
  const causalIndex = { byId: new Map<any, any>(), childrenById: new Map<any, any>() };
  for (const o of allObsList) {
    if (o && typeof o === 'object' && o.id) causalIndex.byId.set(o.id, o);
  }
  for (const o of allObsList) {
    if (!o || typeof o !== 'object' || !o.id || !Array.isArray(o.causedBy)) continue;
    for (const parentId of o.causedBy) {
      if (!parentId || !causalIndex.byId.has(parentId)) continue;
      if (!causalIndex.childrenById.has(parentId)) causalIndex.childrenById.set(parentId, []);
      causalIndex.childrenById.get(parentId).push(o);
    }
  }
  const hasFloorRange = Array.isArray(floorRange) && floorRange.length >= 2 &&
    Number.isFinite(Number(floorRange[0])) && Number.isFinite(Number(floorRange[1]));
  const rangeStart = hasFloorRange ? Math.min(Number(floorRange[0]), Number(floorRange[1])) : null;
  const rangeEnd = hasFloorRange ? Math.max(Number(floorRange[0]), Number(floorRange[1])) : null;

  if (enabledTypes.has('observations')) {
    const mixedSecretFloors = new Set<number>();
    for (const o of allObsList) {
      if (
        o &&
        (o.visibility === 'inner_only' || o.visibility === 'private_to_subset') &&
        Number.isInteger(o.sourceFloor)
      ) {
        mixedSecretFloors.add(o.sourceFloor);
      }
    }
    for (const obs of allObsList) {
      if (obs?.visibility === 'inner_only' || obs?.frame === 'ooc') continue;
      if (!observationMatchesFilters(ledger, obs, { includeArchived, includeSuperseded, peerMatchSet, category, frame })) {
        continue;
      }
      if (hasFloorRange) {
        const sf = Number(obs.sourceFloor);
        if (!Number.isFinite(sf) || sf < rangeStart || sf > rangeEnd) continue;
      }
      const claimTexts = (obs.claims || []).map(c => (typeof c === 'string' ? c : (c?.claim || c?.text || c?.statement || ''))).join(' ');
      const quoteTexts = (obs.verifiedQuotes || []).map(q => q?.text || '').join(' ');
      let rawFloorSnippet = '';
      if (
        Array.isArray(chat) &&
        Number.isInteger(obs.sourceFloor) &&
        obs.sourceFloor >= 0 &&
        obs.sourceFloor < chat.length &&
        !mixedSecretFloors.has(obs.sourceFloor)
      ) {
        const rawMsg = chat[obs.sourceFloor];
        const rawMes = typeof rawMsg?.mes === 'string'
          ? rawMsg.mes
          : (Array.isArray(rawMsg?.swipes) ? String(rawMsg.swipes[rawMsg.swipe_id ?? 0] || '') : '');
        if (rawMes) {
          rawFloorSnippet = rawMes
            .replace(/<(think|thought|thinking|style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 1200);
        }
      }
      const text = `${obs.fact || ''} ${claimTexts} ${quoteTexts} ${rawFloorSnippet} ${obs.storyTime || ''}`;
      const peerIds = [
        ...(obs.knownBy || []),
        ...(obs.claims || []).map(c => c?.speaker),
        ...(obs.verifiedQuotes || []).map(q => q?.speaker),
      ];
      const keywords = [obs.id, obs.category, obs.frame, ...getPeerDisplayKeywords(ledger, peerIds)];
      eligibleRecords.set(obs.id, {
        id: obs.id,
        recency: obs.sourceFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => formatObservationHit(obs, score, sources, causalIndex),
      });
    }
  }

  if (enabledTypes.has('epochs') && !hasObsOnlyFilter) {
    for (const ep of ledger?.epochs || []) {
      if (!ep || typeof ep !== 'object' || !ep.id) continue;
      const text = [
        ep.title || '',
        ep.summary || '',
        ...(Array.isArray(ep.keyTurns) ? ep.keyTurns : []),
        ...(Array.isArray(ep.consequences) ? ep.consequences : []),
      ].filter(Boolean).join(' ');
      const keywords = [ep.id, ep.title || '', ...(Array.isArray(ep.keyTurns) ? ep.keyTurns : [])].filter(Boolean);
      eligibleRecords.set(ep.id, {
        id: ep.id,
        recency: ep.endFloor ?? ep.startFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => ({
          type: 'epoch',
          id: ep.id,
          startFloor: ep.startFloor ?? 0,
          endFloor: ep.endFloor ?? 0,
          title: ep.title || '',
          summary: ep.summary || '',
          keyTurns: Array.isArray(ep.keyTurns) ? ep.keyTurns : [],
          consequences: Array.isArray(ep.consequences) ? ep.consequences : [],
          score: Number(score.toFixed(4)),
          sources,
        }),
      });
    }
  }

  if (enabledTypes.has('threads') && !hasObsOnlyFilter) {
    for (const th of ledger?.threads || []) {
      if (!th || typeof th !== 'object' || th.visibility === 'inner_only') continue;
      if (peerMatchSet && !matchesPeerInList(th.involvedPeers, peerMatchSet) && !matchesPeerInList(th.knownBy, peerMatchSet)) {
        continue;
      }
      const text = `${th.title || ''} ${th.detail || ''}`;
      const keywords = [
        th.id,
        th.type,
        th.status,
        ...(th.triggerCues || []),
        ...getPeerDisplayKeywords(ledger, [...(th.involvedPeers || []), ...(th.knownBy || [])]),
      ];
      eligibleRecords.set(th.id, {
        id: th.id,
        recency: th.updatedFloor ?? th.sourceFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => formatThreadHit(th, score, sources),
      });
    }
  }

  if (enabledTypes.has('relations') && !hasObsOnlyFilter) {
    for (const rel of ledger?.relations || []) {
      if (!rel || typeof rel !== 'object') continue;
      if (peerMatchSet && !peerMatchSet.has(rel.fromId) && !peerMatchSet.has(rel.toId)) {
        continue;
      }
      const knotText = (rel.openKnots || []).map(k => k?.desc || '').join(' ');
      const text = `${rel.label || ''} ${rel.surfaceAttitude || ''} ${rel.innerAttitude || ''} ${rel.emotionalArc || ''} ${knotText} ${(rel.secretsWithheld || []).join(' ')} ${(rel.debtsAndPromises || []).join(' ')}`;
      const keywords = [rel.id, ...getPeerDisplayKeywords(ledger, [rel.fromId, rel.toId])];
      eligibleRecords.set(rel.id, {
        id: rel.id,
        recency: rel.updatedFloor ?? rel.sourceFloor ?? 0,
        text,
        keywords,
        format: (score, sources) => formatRelationHit(rel, score, sources),
      });
    }
  }

  if (enabledTypes.has('customTables') && !hasObsOnlyFilter) {
    for (const [tableId, table] of (Object.entries(ledger?.customTables || {}) as [string, any][])) {
      if (!table || !Array.isArray(table.rows)) continue;
      const schema = table.schema || { tableId, primaryKey: 'id' };
      const pk = schema.primaryKey || 'id';
      for (let i = 0; i < table.rows.length; i++) {
        const row = table.rows[i];
        if (!row || typeof row !== 'object') continue;
        if (peerMatchSet) {
          const hasPeerVal = (Object.entries(row) as [string, any][]).some(([k, val]) => {
            if (ROW_META_KEYS.has(k)) return false;
            if (typeof val === 'string') return peerMatchSet.has(val);
            if (Array.isArray(val)) return val.some(v => typeof v === 'string' && peerMatchSet.has(v));
            return false;
          });
          if (!hasPeerVal) continue;
        }
        const pkValue = row[pk] !== undefined ? String(row[pk]) : `row_${i}`;
        const hitId = `${tableId}::${pkValue}`;
        const cellValues = (Object.entries(row) as [string, any][])
          .filter(([k]) => !ROW_META_KEYS.has(k))
          .map(([, val]) => (Array.isArray(val) ? val.join(' ') : String(val ?? '')));
        const text = `${schema.name || tableId} ${cellValues.join(' ')}`;
        const keywords = [tableId, schema.name || '', pkValue];
        eligibleRecords.set(hitId, {
          id: hitId,
          recency: row.sourceFloor ?? 0,
          text,
          keywords,
          format: (score, sources) => formatCustomTableRowHit(tableId, schema, pkValue, row, score, sources),
        });
      }
    }
  }

  return eligibleRecords;
}

function applyRerankResult(candidates, rerankRes) {
  if (!rerankRes || rerankRes.fallback === true) {
    return { candidates, applied: false };
  }

  let orderedItems = null;
  if (Array.isArray(rerankRes)) {
    orderedItems = rerankRes;
  } else if (Array.isArray(rerankRes.rankedIds)) {
    orderedItems = rerankRes.rankedIds;
  } else if (Array.isArray(rerankRes.ids)) {
    orderedItems = rerankRes.ids;
  } else if (Array.isArray(rerankRes.candidates)) {
    orderedItems = rerankRes.candidates;
  }

  if (!orderedItems || orderedItems.length === 0) {
    return { candidates, applied: false };
  }

  const byId = new Map<string, any>(candidates.map(c => [c.id, c]));
  const seen = new Set<any>();
  const reordered = [];

  for (const item of orderedItems) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id || seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    const entry = byId.get(id);
    if (typeof item === 'object' && Number.isFinite(item.score)) {
      entry.score = item.score;
    }
    if (!entry.sources.includes('decision_rerank')) {
      entry.sources = [...entry.sources, 'decision_rerank'];
    }
    reordered.push(entry);
  }

  for (const entry of candidates) {
    if (!seen.has(entry.id)) {
      reordered.push(entry);
    }
  }

  return { candidates: reordered, applied: true };
}

function executeListMemoryIndex(ledger, chat) {
  const epochs = (Array.isArray(ledger?.epochs) ? [...ledger.epochs] : [])
    .filter(ep => ep && typeof ep === 'object')
    .sort((a, b) => (a.startFloor ?? 0) - (b.startFloor ?? 0))
    .map(ep => ({
      id: ep.id,
      title: ep.title || '',
      startFloor: ep.startFloor ?? 0,
      endFloor: ep.endFloor ?? 0,
      summary: ep.summary || '',
      keyTurns: deepClone(ep.keyTurns || []),
      consequences: deepClone(ep.consequences || []),
      foldedCount: Array.isArray(ep.foldedObservationIds) ? ep.foldedObservationIds.length : 0,
    }));

  const dormantPeers = [];
  const activePeers = [];
  const deceasedPeers = [];

  for (const peer of (Object.values(ledger?.peers || {}) as any[])) {
    if (!peer || typeof peer !== 'object' || peer.status === 'merged') continue;
    const summaryObj = {
      id: peer.id,
      name: peer.name || peer.id,
      aliases: deepClone(peer.aliases || []),
      tier: peer.tier || 'transient',
      status: peer.status || 'active',
      lastSeenFloor: peer.lastSeenFloor ?? null,
      summary: peer.summary || '',
    };
    if (peer.status === 'dormant') dormantPeers.push(summaryObj);
    else if (peer.status === 'deceased') deceasedPeers.push(summaryObj);
    else activePeers.push(summaryObj);
  }

  const customTableSchemas = (Object.entries(ledger?.customTables || {}) as [string, any][]).map(([tableId, table]) => {
    const schema = table?.schema || {};
    return {
      tableId: schema.tableId || tableId,
      name: schema.name || tableId,
      description: schema.description || '',
      primaryKey: schema.primaryKey || 'id',
      columns: deepClone(schema.columns || []),
      rowCount: Array.isArray(table?.rows) ? table.rows.length : 0,
    };
  });

  const relationCount = Array.isArray(ledger?.relations) ? ledger.relations.length : 0;
  const observations = Array.isArray(ledger?.observations) ? ledger.observations : [];
  const threads = Array.isArray(ledger?.threads) ? ledger.threads : [];

  const result = {
    waterline: {
      lastArchivedFloor: Number.isFinite(ledger?.lastArchivedFloor) ? ledger.lastArchivedFloor : -1,
      totalChatFloors: Array.isArray(chat) ? chat.length : 0,
    },
    epochs,
    dormantPeers,
    activePeers,
    deceasedPeers,
    customTableSchemas,
    relationCount,
    counts: {
      observationsActive: observations.filter(o => o && !o.archived).length,
      observationsArchived: observations.filter(o => o && o.archived === true).length,
      threadsTotal: threads.length,
      threadsOpen: threads.filter(t => t && (t.status === 'open' || t.status === 'armed')).length,
      relations: relationCount,
      peersActive: activePeers.length,
      peersDormant: dormantPeers.length,
      peersDeceased: deceasedPeers.length,
    },
  };

  return {
    result,
    summary: {
      ok: true,
      epochs: epochs.length,
      dormantPeers: dormantPeers.length,
      customTables: customTableSchemas.length,
      relationCount,
    },
  };
}

async function executeSearchLedger(ledger, args, { embeddingRecall, decisionRouter, reranker, searchClient, chat = [], signal }: Record<string, any>) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  const includeArchived = args?.includeArchived === true;
  const includeSuperseded = args?.includeSuperseded === true;
  const rawPeerId = typeof args?.peerId === 'string' ? args.peerId.trim() : '';
  const canonicalPeerId = rawPeerId ? resolveCanonicalPeerId(ledger, rawPeerId) : '';
  const peerMatchSet = canonicalPeerId ? buildPeerMatchSet(ledger, canonicalPeerId, rawPeerId) : null;
  const category = typeof args?.category === 'string' ? args.category.trim() : '';
  const frame = typeof args?.frame === 'string' ? args.frame.trim() : '';
  const limit = clampInt(args?.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);

  const requestedTypes = Array.isArray(args?.types) && args.types.length > 0
    ? args.types.filter(t => ALL_SEARCH_TYPES.includes(t))
    : ALL_SEARCH_TYPES;
  const enabledTypes = new Set(requestedTypes);

  const floorRange = Array.isArray(args?.floorRange) && args.floorRange.length >= 2 ? args.floorRange : null;
  const eligibleRecords = buildSearchRecords(ledger, {
    includeArchived,
    includeSuperseded,
    peerMatchSet,
    category,
    frame,
    floorRange,
    enabledTypes,
    chat,
  });

  const queryGrams = extractSearchGrams(query);
  const candidateMap = new Map<any, any>();
  const lexicalRankPairs = [];
  const hybridRankIds = [];
  const embeddingRankIds = [];

  for (const rec of eligibleRecords.values()) {
    const score = computeLexicalScore(query, queryGrams, rec.text, rec.keywords);
    if (!query || score > 0) {
      candidateMap.set(rec.id, {
        id: rec.id,
        score,
        recency: rec.recency,
        sources: query ? ['lexical'] : ['filter'],
        rec,
      });
      if (query && score > 0) {
        lexicalRankPairs.push({ id: rec.id, score, recency: rec.recency ?? 0 });
      }
    }
  }
  lexicalRankPairs.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.recency - a.recency));
  const lexicalRankIds = lexicalRankPairs.map(x => x.id);

  if (query && enabledTypes.has('observations')) {
    const hybridHits = searchClient && typeof searchClient.hybridRetrieve === 'function'
      ? await searchClient.hybridRetrieve(query, ledger, {
        topK: Math.max(limit * 2, 12),
        includeArchived,
        includeSuperseded,
      })
      : hybridLocalRetrieveObservations(query, ledger, {
        topK: Math.max(limit * 2, 12),
        includeArchived,
        includeSuperseded,
      });
    for (const hit of hybridHits) {
      const hitId = hit?.obs?.id;
      if (!hitId || !eligibleRecords.has(hitId)) continue;
      const lexPart = Number.isFinite(hit.lexicalScore) ? hit.lexicalScore : 0;
      const graphPart = Number.isFinite(hit.graphScore) ? hit.graphScore : 0;
      const blended = lexPart + graphPart;
      const hasGraph = graphPart > 0;
      const hasCausal = Array.isArray(hit.matchedBy) && hit.matchedBy.includes('causal');
      const existing = candidateMap.get(hitId);
      if (existing) {
        existing.score += blended;
        if (hasGraph && !existing.sources.includes('hybrid_graph')) {
          existing.sources = [...existing.sources, 'hybrid_graph'];
        }
        if (hasCausal && !existing.sources.includes('causal')) {
          existing.sources = [...existing.sources, 'causal'];
        }
        hybridRankIds.push(hitId);
      } else if (blended > 0 || (Number.isFinite(hit.score) && hit.score > 0)) {
        const rec = eligibleRecords.get(hitId);
        const sources = [];
        if (lexPart > 0) sources.push('lexical');
        if (hasGraph) sources.push('hybrid_graph');
        if (hasCausal) sources.push('causal');
        if (sources.length === 0) sources.push('lexical');
        candidateMap.set(hitId, {
          id: hitId,
          score: blended > 0 ? blended : hit.score,
          recency: rec.recency,
          sources,
          rec,
        });
        hybridRankIds.push(hitId);
      }
    }
  }

  let usedEmbeddingRecall = false;
  if (
    query &&
    embeddingRecall &&
    typeof embeddingRecall.isEnabled === 'function' &&
    embeddingRecall.isEnabled() &&
    typeof embeddingRecall.searchTopK === 'function' &&
    isPopulatedVectorStore(ledger?.embeddingIndex)
  ) {
    try {
      const rawSemantic = await embeddingRecall.searchTopK(query, ledger.embeddingIndex, { topK: Math.max(limit * 2, 20), signal });
      const semanticHits = Array.isArray(rawSemantic)
        ? rawSemantic
        : (Array.isArray(rawSemantic?.hits) ? rawSemantic.hits : []);
      usedEmbeddingRecall = rawSemantic?.fallback !== true;

      for (const hit of semanticHits) {
        if (!hit || typeof hit !== 'object') continue;
        const hitId = hit.id ?? hit.itemId ?? hit.key;
        if (!hitId || !eligibleRecords.has(hitId)) continue;
        const semScore = Number.isFinite(Number(hit.score ?? hit.similarity))
          ? Number(hit.score ?? hit.similarity)
          : 0.5;
        embeddingRankIds.push(hitId);
        const existing = candidateMap.get(hitId);
        if (existing) {
          existing.score += semScore * 2.0;
          if (!existing.sources.includes('embedding')) {
            existing.sources = [...existing.sources, 'embedding'];
          }
        } else {
          const rec = eligibleRecords.get(hitId);
          candidateMap.set(hitId, {
            id: hitId,
            score: semScore * 2.0,
            recency: rec.recency,
            sources: ['embedding'],
            rec,
          });
        }
      }
    } catch (err) {
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      // Degrade gracefully to lexical results if embedding recall throws
    }
  }

  // Scale-invariant Reciprocal Rank Fusion (RRF) when multi-channel search lists are active
  let usedRrfFusion = false;
  const activeRankLists = [];
  const activeRankWeights = [];
  if (lexicalRankIds.length > 0) {
    activeRankLists.push(lexicalRankIds);
    activeRankWeights.push(1.0);
  }
  if (hybridRankIds.length > 0) {
    activeRankLists.push(hybridRankIds);
    activeRankWeights.push(1.15);
  }
  if (embeddingRankIds.length > 0) {
    activeRankLists.push(embeddingRankIds);
    activeRankWeights.push(1.25);
  }
  if (query && activeRankLists.length >= 2) {
    const fused = reciprocalRankFusion(activeRankLists, { k: 40, weights: activeRankWeights });
    const rrfById = new Map(fused.map(f => [f.id, f.rrfScore]));
    for (const [id, entry] of candidateMap.entries()) {
      const rrfScore = rrfById.get(id);
      if (Number.isFinite(rrfScore) && rrfScore > 0) {
        entry.score = Number((rrfScore * 100).toFixed(4));
      }
    }
    usedRrfFusion = true;
  }

  let sortedCandidates = Array.from(candidateMap.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.recency ?? 0) - (a.recency ?? 0);
  });

  // Optional Cross-Encoder Reranker (Top-30 -> Top-K)
  let usedCrossEncoderRerank = false;
  if (
    query &&
    sortedCandidates.length > 1 &&
    reranker &&
    typeof reranker.isEnabled === 'function' &&
    reranker.isEnabled() &&
    typeof reranker.rerankCandidates === 'function'
  ) {
    try {
      const topPool = sortedCandidates.slice(0, MAX_SEARCH_LIMIT).map(c => ({
        id: c.id,
        text: c.rec.text,
      }));
      const ceRes = await reranker.rerankCandidates({
        query,
        candidates: topPool,
        topN: limit,
        signal,
      });
      if (ceRes && ceRes.applied && Array.isArray(ceRes.rankedIds) && ceRes.rankedIds.length > 0) {
        const byId = new Map(sortedCandidates.map(c => [c.id, c]));
        const reordered = [];
        const seen = new Set<any>();
        for (const id of ceRes.rankedIds) {
          const item = byId.get(id);
          if (!item || seen.has(id)) continue;
          seen.add(id);
          const nextScore = Number.isFinite(ceRes.scoresById?.[id]) ? ceRes.scoresById[id] : item.score;
          reordered.push({
            ...item,
            score: nextScore,
            sources: item.sources.includes('cross_encoder_rerank')
              ? item.sources
              : [...item.sources, 'cross_encoder_rerank'],
          });
        }
        for (const item of sortedCandidates) {
          if (!seen.has(item.id)) reordered.push(item);
        }
        sortedCandidates = reordered;
        usedCrossEncoderRerank = true;
      }
    } catch (err) {
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      // Degrade gracefully if cross-encoder reranker throws
    }
  }

  let usedDecisionRerank = false;
  if (
    !usedCrossEncoderRerank &&
    query &&
    sortedCandidates.length > 0 &&
    decisionRouter &&
    typeof decisionRouter.isEnabled === 'function' &&
    decisionRouter.isEnabled() &&
    typeof decisionRouter.rerankArchived === 'function'
  ) {
    try {
      const snapshot = sortedCandidates.slice(0, MAX_SEARCH_LIMIT).map(c => ({
        id: c.id,
        text: c.rec.text,
      }));
      const rerankRes = await decisionRouter.rerankArchived({
        queryText: query,
        candidates: snapshot,
        signal,
      });
      const reranked = applyRerankResult(sortedCandidates, rerankRes);
      sortedCandidates = reranked.candidates;
      usedDecisionRerank = reranked.applied;
    } catch (err) {
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      // Degrade gracefully if decision router throws
    }
  }

  const hits = sortedCandidates.slice(0, limit).map(c => c.rec.format(c.score, c.sources));

  const result = {
    query,
    includeArchived,
    includeSuperseded,
    filters: {
      peerId: canonicalPeerId || null,
      category: category || null,
      frame: frame || null,
      types: Array.from(enabledTypes),
    },
    totalMatches: sortedCandidates.length,
    usedRrfFusion,
    usedEmbeddingRecall,
    usedCrossEncoderRerank,
    usedDecisionRerank,
    hits,
  };

  return {
    result,
    summary: {
      ok: true,
      totalMatches: sortedCandidates.length,
      returnedHits: hits.length,
      usedRrfFusion,
      usedEmbeddingRecall,
      usedCrossEncoderRerank,
      usedDecisionRerank,
    },
  };
}

function readRawFloorSlice(chat, startFloor, endFloor) {
  const rows = [];
  for (let floor = startFloor; floor <= endFloor; floor++) {
    const msg = chat[floor];
    if (!msg || (msg.is_system === true && msg.extra?.foxfolioAutoHidden !== true)) continue;
    const isUser = Boolean(msg.is_user);
    const name = msg.name || (isUser ? 'User' : 'Char');
    const activeSwipe = Array.isArray(msg.swipes) ? msg.swipes[msg.swipe_id ?? 0] : undefined;
    const rawText = String(msg.mes ?? activeSwipe ?? msg.text ?? '');
    rows.push({
      floor,
      name,
      isUser,
      text: rawText,
      rawLength: rawText.length,
    });
  }
  return rows;
}

function executeReadRawFloors(chat, args, { ledger, nativeRegex, cleanerOptions }: Record<string, any>) {
  const cleaned = args?.cleaned !== false;
  if (!Array.isArray(chat) || chat.length === 0) {
    const result = {
      startFloor: 0,
      endFloor: -1,
      cleaned,
      truncatedToMaxFloors: false,
      truncatedToMaxChars: false,
      totalChars: 0,
      floors: [],
    };
    return {
      result,
      summary: { ok: true, floorCount: 0, totalChars: 0, cleaned, truncatedToMaxFloors: false, truncatedToMaxChars: false },
    };
  }

  const maxChatFloor = chat.length - 1;
  const reqStart = Number.isFinite(Number(args?.startFloor)) ? Math.trunc(Number(args.startFloor)) : 0;
  const reqEnd =
    args?.endFloor !== undefined && args?.endFloor !== null && Number.isFinite(Number(args.endFloor))
      ? Math.trunc(Number(args.endFloor))
      : reqStart;

  if (reqStart > maxChatFloor || reqEnd < 0 || reqEnd < reqStart) {
    const result = {
      startFloor: Math.max(0, reqStart),
      endFloor: Math.min(maxChatFloor, reqEnd),
      cleaned,
      truncatedToMaxFloors: false,
      truncatedToMaxChars: false,
      totalChars: 0,
      floors: [],
    };
    return {
      result,
      summary: { ok: true, floorCount: 0, totalChars: 0, cleaned, truncatedToMaxFloors: false, truncatedToMaxChars: false },
    };
  }

  const clampedStart = Math.max(0, Math.min(maxChatFloor, reqStart));
  const clampedEnd = Math.max(0, Math.min(maxChatFloor, reqEnd));
  const requestedSpan = clampedEnd - clampedStart + 1;
  const truncatedToMaxFloors = requestedSpan > MAX_FLOORS_PER_CALL;
  const effectiveEnd = truncatedToMaxFloors ? clampedStart + MAX_FLOORS_PER_CALL - 1 : clampedEnd;

  const blockRules = Array.isArray(ledger?.blockRules) ? ledger.blockRules : [];
  const maskedSliceChat = chat.slice();
  for (let f = clampedStart; f <= effectiveEnd; f++) {
    const msg = maskedSliceChat[f];
    if (!msg || typeof msg !== 'object') continue;
    const rawMes = typeof msg.mes === 'string'
      ? msg.mes
      : (Array.isArray(msg.swipes) ? String(msg.swipes[msg.swipe_id ?? 0] ?? '') : '');
    if (!rawMes) continue;
    const stripped = stripInnerOnlyBlocksFromText(rawMes, blockRules);
    if (stripped.changed) {
      maskedSliceChat[f] = { ...msg, mes: stripped.text };
    }
  }

  const collected = cleaned
    ? cleanChatRange(maskedSliceChat, clampedStart, effectiveEnd, {
      ...(cleanerOptions && typeof cleanerOptions === 'object' ? cleanerOptions : {}),
      ...(nativeRegex ? { nativeRegex } : {}),
    })
    : readRawFloorSlice(maskedSliceChat, clampedStart, effectiveEnd);

  // Epistemic guard (FF-003): if a floor contains inner_only or unauthorized private_to_subset observations,
  // never return raw unredacted floor text (even when cleaned=false); fall back to visible observation facts only.
  const obsByFloor = new Map<number, any[]>();
  for (const obs of Array.isArray(ledger?.observations) ? ledger.observations : []) {
    if (!obs || obs.frame === 'ooc' || !Number.isInteger(obs.sourceFloor)) continue;
    if (obs.sourceFloor < clampedStart || obs.sourceFloor > effectiveEnd) continue;
    if (!obsByFloor.has(obs.sourceFloor)) obsByFloor.set(obs.sourceFloor, []);
    obsByFloor.get(obs.sourceFloor).push(obs);
  }
  const presentPeersRaw = Array.isArray(ledger?.worldState?.sceneState?.presentPeers)
    ? ledger.worldState.sceneState.presentPeers
    : [];
  const presentNpcSet = new Set(presentPeersRaw.filter(pid => pid && pid !== 'user'));
  const isObsAuthorizedForCurrentScene = (obs: any) => {
    if (!obs || obs.visibility === 'inner_only') return false;
    if (obs.visibility === 'private_to_subset') {
      const kb = Array.isArray(obs.knownBy) ? obs.knownBy : [];
      if (kb.length === 0) return false;
      if (presentNpcSet.size > 0) return Array.from(presentNpcSet).every(pid => kb.includes(pid));
      return kb.includes('user');
    }
    return true;
  };

  const safeCollected = collected.map(row => {
    const floorObs = obsByFloor.get(row.floor) || [];
    const hasUnauthorized = floorObs.some(o => !isObsAuthorizedForCurrentScene(o));
    if (!hasUnauthorized) return row;
    const visibleFacts = floorObs
      .filter(o => !o.supersededBy && isObsAuthorizedForCurrentScene(o) && typeof o.fact === 'string' && o.fact.trim())
      .map(o => o.fact.trim());
    return {
      ...row,
      text: visibleFacts.join('；'),
      redactedForPerspective: true,
    };
  });

  const floors = [];
  let totalChars = 0;
  let truncatedToMaxChars = false;

  for (const row of safeCollected) {
    const remaining = MAX_TOTAL_TEXT_CHARS - totalChars;
    if (remaining <= 0) {
      truncatedToMaxChars = true;
      break;
    }
    if (row.text.length <= remaining) {
      floors.push({ ...row });
      totalChars += row.text.length;
    } else {
      floors.push({
        ...row,
        text: row.text.slice(0, remaining),
        truncated: true,
      });
      totalChars += remaining;
      truncatedToMaxChars = true;
      break;
    }
  }

  const result = {
    startFloor: clampedStart,
    endFloor: effectiveEnd,
    cleaned,
    truncatedToMaxFloors,
    truncatedToMaxChars,
    totalChars,
    floors,
  };

  return {
    result,
    summary: {
      ok: true,
      floorCount: floors.length,
      totalChars,
      cleaned,
      truncatedToMaxFloors,
      truncatedToMaxChars,
    },
  };
}

function executeInspectEntitiesAndTables(ledger, args, { mvuMirror }: Record<string, any>) {
  const rawPeerIds = Array.isArray(args?.peerIds) ? args.peerIds : [];
  const rawTableIds = Array.isArray(args?.tableIds) ? args.tableIds : [];
  const includeRelations = args?.includeRelations !== false;
  const includeMvu = args?.includeMvu === true;
  const maxRowsPerTable = clampInt(args?.maxRowsPerTable, DEFAULT_MAX_TABLE_ROWS, 1, MAX_TABLE_ROWS);

  const peers = [];
  const missingPeerIds = [];
  const resolvedPeerIdSet = new Set<any>();

  for (const rawId of rawPeerIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const canonicalId = resolveCanonicalPeerId(ledger, rawId);
    const peerObj = ledger?.peers?.[canonicalId];
    if (!peerObj) {
      missingPeerIds.push(rawId);
      continue;
    }
    if (!resolvedPeerIdSet.has(canonicalId)) {
      resolvedPeerIdSet.add(canonicalId);
      peers.push(deepClone(peerObj));
    }
  }

  const relations = [];
  if (includeRelations && resolvedPeerIdSet.size > 0) {
    for (const rel of ledger?.relations || []) {
      if (!rel || typeof rel !== 'object') continue;
      const fromId = resolveCanonicalPeerId(ledger, rel.fromId);
      const toId = resolveCanonicalPeerId(ledger, rel.toId);
      if (resolvedPeerIdSet.has(fromId) || resolvedPeerIdSet.has(toId)) {
        relations.push(deepClone(rel));
      }
    }
  }

  const tables: Record<string, any> = {};
  const missingTableIds = [];
  for (const rawTid of rawTableIds) {
    if (typeof rawTid !== 'string' || !rawTid.trim()) continue;
    const tid = rawTid.trim();
    const table = ledger?.customTables?.[tid];
    if (!table) {
      missingTableIds.push(tid);
      continue;
    }
    const allRows = Array.isArray(table.rows) ? table.rows : [];
    tables[tid] = {
      tableId: tid,
      schema: deepClone(table.schema || {}),
      totalRows: allRows.length,
      truncated: allRows.length > maxRowsPerTable,
      rows: deepClone(allRows.slice(0, maxRowsPerTable)),
    };
  }

  const result = {
    peers,
    missingPeerIds,
    relations,
    tables,
    missingTableIds,
    ...(args?.includeWorldEvolution === true || (rawPeerIds.length === 0 && rawTableIds.length === 0)
      ? {
        worldEvolution: {
          canonicalOverrides: deepClone((ledger?.worldState?.canonicalOverrides || []).filter(o => o && o.active !== false)),
          progressClocks: deepClone(
            Array.isArray(ledger?.worldState?.clocks) && ledger.worldState.clocks.length > 0
              ? ledger.worldState.clocks
              : (ledger?.worldState?.progressClocks || []),
          ),
        },
      }
      : {}),
    ...(includeMvu ? { mvuMirror: deepClone(mvuMirror ?? ledger?.mvuMirror ?? null) } : {}),
  };

  return {
    result,
    summary: {
      ok: true,
      peerCount: peers.length,
      relationCount: relations.length,
      tableCount: Object.keys(tables).length,
      includedMvu: includeMvu,
    },
  };
}

function normalizeToolArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
    return { ok: true, args: {} };
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Tool arguments JSON must decode to an object' };
      }
      return { ok: true, args: parsed };
    } catch (err) {
      return { ok: false, error: `Invalid tool arguments JSON: ${err?.message || String(err)}` };
    }
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { ok: true, args: deepClone(rawArgs) };
  }
  return { ok: false, error: 'Tool arguments must be an object or JSON string' };
}

function emitTrace(onToolCall, trace) {
  if (typeof onToolCall !== 'function') return;
  try {
    const maybePromise = onToolCall(trace);
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch {
    // Trace listener errors never break tool execution
  }
}

/**
 * Creates the unified 4 read-only memory recall tools bound to the provided ledger and chat.
 *
 * @param {object} params
 * @param {object} params.ledger
 * @param {Array<object>} [params.chat]
 * @param {object} [params.nativeRegex]
 * @param {object} [params.cleanerOptions]
 * @param {object} [params.mvuMirror]
 * @param {{ isEnabled: Function, searchTopK: Function }} [params.embeddingRecall]
 * @param {{ isEnabled: Function, rerankArchived: Function }} [params.decisionRouter]
 * @param {Function} [params.onToolCall]
 * @returns {{ definitions: ReadonlyArray<object>, executeTool: (name: string, args?: object|string) => Promise<string> }}
 */
export function createReadTools({
  ledger,
  chat = [],
  nativeRegex,
  cleanerOptions,
  mvuMirror,
  embeddingRecall,
  decisionRouter,
  reranker,
  searchClient,
  onToolCall,
}: Record<string, any> = {}) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const safeChat = Array.isArray(chat) ? chat : [];

  const handlers = {
    list_memory_index: async () => executeListMemoryIndex(safeLedger, safeChat),
    search_ledger: async (args, callOpts: Record<string, any> = {}) => executeSearchLedger(safeLedger, args, { embeddingRecall, decisionRouter, reranker, searchClient, chat: safeChat, signal: callOpts.signal }),
    read_raw_floors: async args => executeReadRawFloors(safeChat, args, { ledger: safeLedger, nativeRegex, cleanerOptions }),
    inspect_entities_and_tables: async args => executeInspectEntitiesAndTables(safeLedger, args, { mvuMirror }),
  };

  async function executeTool(name, rawArgs: Record<string, any> = {}, callOpts: Record<string, any> = {}) {
    const t0 = performance.now();
    const parsed = normalizeToolArgs(rawArgs);
    const traceArgs = parsed.ok ? parsed.args : rawArgs;

    if (!parsed.ok) {
      const errPayload = { error: parsed.error };
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: { ok: false, error: parsed.error },
      });
      return JSON.stringify(errPayload);
    }

    const handler = typeof name === 'string' && Object.prototype.hasOwnProperty.call(handlers, name)
      ? handlers[name]
      : null;

    if (!handler) {
      const errorMsg = `Unknown read tool: ${String(name)}`;
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: { ok: false, error: errorMsg },
      });
      return JSON.stringify({ error: errorMsg });
    }

    try {
      const { result, summary } = await handler(parsed.args, callOpts);
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: summary,
      });
      return JSON.stringify(result);
    } catch (err) {
      const errorMsg = err?.message || String(err);
      const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
      emitTrace(onToolCall, {
        tool: name,
        args: traceArgs,
        durationMs,
        resultSummary: { ok: false, error: errorMsg },
      });
      if (err?.code === 'STRICT_SLOT_HALT' || String(err?.message || '').startsWith('STRICT_SLOT_HALT')) {
        throw err;
      }
      return JSON.stringify({ error: errorMsg });
    }
  }

  return {
    definitions: READ_TOOL_DEFINITIONS,
    executeTool,
  };
}
