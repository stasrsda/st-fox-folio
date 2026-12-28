/**
 * FoxFolio v3 Canonical Ledger Data Model Types
 * Single source of truth for observations, peers, relations, threads,
 * epochs, sagas, voice corpus, block rules, world state, and custom tables.
 */

export type NarrativeFrame = 'present' | 'dream' | 'flashback' | 'hypothetical' | 'ooc';

export type EpistemicVisibility = 'spoken' | 'private_to_subset' | 'inner_only';

export type KnowledgeScope = 'public_world' | 'scene_witnessed' | 'subset_private' | 'inner_only';

export type KnowledgeSourceType =
  | 'witnessed'
  | 'told_by'
  | 'inferred'
  | 'deceived_by'
  | 'rumor'
  | 'special_ability';

export type KnowledgeStance = 'accepted' | 'doubted' | 'rejected';

export type BeliefStatus = 'believed' | 'doubted' | 'denied';

export interface KnowledgeProvenance {
  source: KnowledgeSourceType;
  fromPeerId?: string | null;
  acquiredFloor: number | null;
  updatedFloor?: number | null;
  storyTime?: string;
  stance?: KnowledgeStance;
  confidence?: 'certain' | 'suspected' | 'hearsay';
  evidenceObsIds?: string[];
}

export interface EpistemicTrait {
  type: 'mind_reading' | 'omniscience' | 'telepathy_link' | 'truth_sense';
  scope?: 'present_scene' | 'all' | 'linked_peers';
  linkedPeerIds?: string[];
  source?: 'user_configured' | 'card_confirmed';
  enabled?: boolean;
}

export type ObservationCategory = 'event' | 'conflict' | 'promise' | 'secret' | 'state' | 'clue' | string;

export type PeerTier = 'core' | 'recurring' | 'transient';

export type PeerStatus = 'active' | 'dormant' | 'deceased' | 'merged';

export type ThreadStatus = 'open' | 'armed' | 'dormant' | 'resolved' | 'dropped';

export type KnotIntensity = 'low' | 'medium' | 'high';

export type KnotStatus = 'open' | 'resolved' | 'dropped';

export type SemanticBlockRole = 'drop' | 'unwrap' | 'meta' | 'state_panel' | 'inner_only';

export type SemanticBlockKind = 'details' | 'tag' | 'html' | 'img' | 'fence';

export interface VerifiedQuote {
  speaker: string;
  text: string;
  floor?: number | null;
  branchUid?: string;
  verified?: boolean;
}

export interface BeliefOverride {
  content: string;
  sourceType?: KnowledgeSourceType | 'outdated_prior_belief' | 'rumor_false' | 'hearsay' | 'inferred' | 'distorted' | string;
  status?: BeliefStatus;
  fromPeerId?: string | null;
  sourcePeerId?: string | null;
  floor?: number | null;
  updatedFloor?: number | null;
  evidenceObsIds?: string[];
}

export interface EpistemicBackupEntry {
  floor: number;
  peerId: string;
  prevInKnownBy: boolean;
  prevKnowledgeMeta: KnowledgeProvenance | null;
  prevOverride: BeliefOverride | null;
  prevConflictRumors: BeliefOverride[] | null;
}

export interface Observation {
  id: string;
  fact: string;
  sourceFloor: number | null;
  category?: ObservationCategory;
  frame?: NarrativeFrame;
  visibility?: EpistemicVisibility;
  knowledgeScope?: KnowledgeScope;
  knownBy?: string[];
  knowledgeMeta?: Record<string, KnowledgeProvenance>;
  salience?: number;
  priority?: 'low' | 'normal' | 'high';
  pinned?: boolean;
  archived?: boolean;
  epochId?: string;
  causedBy?: string[];
  entityIds?: string[];
  entities?: string[];
  storyTime?: string;
  supersededBy?: string;
  supersededFloor?: number | null;
  beliefOverrides?: Record<string, BeliefOverride>;
  conflictRumors?: Record<string, BeliefOverride[]>;
  _epistemicBackups?: EpistemicBackupEntry[];
  verifiedQuotes?: VerifiedQuote[];
  claims?: Array<string | { speaker?: string; claim?: string; text?: string; statement?: string }>;
  recallCount?: number;
  lastRecalledFloor?: number | null;
  lockedFields?: string[];
  fieldLockFloors?: Record<string, number>;
  userLocked?: boolean;
}

export interface PeerAppearanceHistoryEntry {
  floor: number | null;
  prevValue?: string;
  text?: string;
  value?: string;
}

export interface Peer {
  id: string;
  name: string;
  aliases?: string[];
  role?: string;
  tier?: PeerTier;
  status?: PeerStatus;
  mergedInto?: string | null;
  summary?: string;
  appearance?: string;
  appearanceHistory?: PeerAppearanceHistoryEntry[];
  currentLocationId?: string;
  location?: string;
  currentMindset?: string;
  mindsetFloor?: number | null;
  goals?: string[];
  redLines?: string[];
  epistemicTraits?: EpistemicTrait[];
  epistemicNotes?: Array<string | { text: string; floor?: number | null }>;
  firstSeenFloor?: number | null;
  lastSeenFloor?: number | null;
  seenFloors?: number[];
  lockedFields?: string[];
  fieldLockFloors?: Record<string, number>;
  userLocked?: boolean;
}

export interface OpenKnot {
  id: string;
  desc: string;
  intensity?: KnotIntensity;
  status?: KnotStatus;
  sinceFloor?: number | null;
  resolvedFloor?: number | null;
  resolvedReason?: string;
  mergedInto?: string | null;
  userLocked?: boolean;
}

export interface AttitudeHistoryEntry {
  floor: number | null;
  changedFloor?: number | null;
  surfaceAttitude?: string;
  innerAttitude?: string;
}

export interface SharedHabit {
  cue: string;
  behavior: string;
  evidenceFloors?: number[];
}

export interface PeerRelation {
  id: string;
  fromId: string;
  toId: string;
  label?: string;
  surfaceAttitude?: string;
  innerAttitude?: string;
  emotionalArc?: string;
  openKnots?: OpenKnot[];
  secretsWithheld?: string[];
  debtsAndPromises?: string[];
  sharedHabits?: SharedHabit[];
  attitudeHistory?: AttitudeHistoryEntry[];
  updatedFloor?: number | null;
  lockedFields?: string[];
  fieldLockFloors?: Record<string, number>;
  userLocked?: boolean;
}

export interface StoryThread {
  id: string;
  type?: string;
  title: string;
  detail?: string;
  visibility?: EpistemicVisibility;
  involvedPeers?: string[];
  knownBy?: string[];
  triggerCues?: string[];
  status: ThreadStatus;
  createdFloor?: number | null;
  sourceFloor?: number | null;
  updatedFloor?: number | null;
  resolvedFloor?: number | null;
  lockedFields?: string[];
  fieldLockFloors?: Record<string, number>;
  userLocked?: boolean;
}

export interface StoryEpoch {
  id: string;
  title: string;
  summary: string;
  startFloor: number;
  endFloor: number;
  obsIds?: string[];
  keyTurns?: string[];
  consequences?: string[];
  archived?: boolean;
  foldedIntoSagaId?: string;
  userLocked?: boolean;
}

export interface StorySaga {
  id: string;
  title: string;
  summary: string;
  narrative?: string;
  startFloor: number;
  endFloor: number;
  foldedEpochIds: string[];
  sourceFloor?: number | null;
  userLocked?: boolean;
}

export interface VoiceCorpusItem {
  id: string;
  floor: number | null;
  speaker: string;
  text: string;
  speakerVerified: boolean;
  source?: 'user_input' | 'local_high_conf' | 'ai_batch_verified' | string;
  userLocked?: boolean;
}

export interface PendingVoiceQuote {
  id: string;
  floor: number | null;
  quote: string;
  unitText?: string;
  prevSentence?: string;
  nextSentence?: string;
  candidateSpeakers?: string[];
}

export interface SemanticBlockRule {
  key: string;
  kind: SemanticBlockKind;
  match: string;
  role: SemanticBlockRole;
  sample?: string;
  userLocked?: boolean;
}

export interface WorldEntity {
  id: string;
  name: string;
  status?: string;
  description?: string;
  owner?: string;
  holder?: string;
  location?: string;
  sourceFloor?: number | null;
  updatedFloor?: number | null;
  history?: Array<{ floor: number | null; summary: string }>;
  lockedFields?: string[];
  fieldLockFloors?: Record<string, number>;
  userLocked?: boolean;
}

export interface CanonicalOverride {
  id?: string;
  subject: string;
  category?: string;
  summary: string;
  floor?: number | null;
  active?: boolean;
  userLocked?: boolean;
}

export interface ProgressClock {
  id: string;
  name: string;
  owner?: string;
  current?: number;
  filled?: number;
  max?: number;
  total?: number;
  triggerEffect?: string;
  status?: 'active' | 'paused' | 'completed' | 'cancelled' | string;
  note?: string;
  updatedFloor?: number | null;
  userLocked?: boolean;
}

export interface SceneState {
  storyTime?: string;
  location?: string;
  presentPeers?: string[];
  atmosphere?: string;
  ongoingActivity?: string;
}

export interface WorldState {
  sceneState?: SceneState;
  location?: string;
  presentPeers?: string[];
  locations?: WorldEntity[];
  factions?: WorldEntity[];
  items?: WorldEntity[];
  canonicalOverrides?: CanonicalOverride[];
  clocks?: ProgressClock[];
  progressClocks?: ProgressClock[];
  tables?: Record<string, unknown[]>;
}

export interface CustomTableColumn {
  key: string;
  label: string;
  type?: 'string' | 'number' | 'boolean' | 'array' | string;
}

export interface CustomTableSchema {
  tableId: string;
  name: string;
  description?: string;
  primaryKey: string;
  updateRule?: string;
  injectInPrefix?: boolean;
  columns: CustomTableColumn[];
}

export interface CustomTableRow {
  [key: string]: unknown;
  sourceFloor?: number | null;
  updatedFloor?: number | null;
  lockedFields?: string[];
  fieldLockFloors?: Record<string, number>;
  userLocked?: boolean;
  _fieldBackups?: Array<Record<string, unknown>>;
}

export interface CustomTable {
  schema: CustomTableSchema;
  rows: CustomTableRow[];
}

export interface StaticPrefixSnapshot {
  text: string;
  tokenEstimate?: number;
  tokenCount?: number;
  frozenAtFloor?: number;
  compiledAt?: number;
}

export interface EmbeddingEntry {
  vec: number[];
  textHash: string;
}

export interface EmbeddingStore {
  _meta?: {
    model?: string;
    dimensions?: number;
    updatedAt?: number;
  };
  [id: string]: EmbeddingEntry | EmbeddingStore['_meta'] | undefined;
}

export interface Ledger {
  schemaVersion: number;
  ledgerId: string;
  boundChatId: string;
  sessionToken: string;
  createdAt: number;
  updatedAt: number;
  contentHash?: string;
  lastArchivedFloor: number;
  lastReflectorFloor: number;
  archivedFloors?: Record<string, { fingerprint?: string; swipeId?: number; status?: string }>;
  observations: Observation[];
  epochs: StoryEpoch[];
  sagas: StorySaga[];
  voiceCorpus: VoiceCorpusItem[];
  pendingVoiceQuotes: PendingVoiceQuote[];
  blockRules?: SemanticBlockRule[];
  peers: Record<string, Peer>;
  relations: PeerRelation[];
  threads: StoryThread[];
  worldState: WorldState;
  customTables: Record<string, CustomTable>;
  disabledBuiltinTables?: string[];
  staticPrefixSnapshot: StaticPrefixSnapshot | null;
  embeddingIndex?: EmbeddingStore;
  undoBuffer?: unknown[];
}
