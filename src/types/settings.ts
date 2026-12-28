/**
 * FoxFolio v3 Extension Settings, API Slot Configuration, and Runtime Status Types
 */

export type ReadMode = 'pure_wide_prefix' | 'hybrid_subagent' | 'native_tools';

export type ApiProvider = 'auto' | 'openai' | 'gemini' | 'anthropic' | 'st_profile' | string;

export interface ApiSlotConfig {
  enabled?: boolean;
  provider?: ApiProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  profileId?: string;
  timeoutMs?: number;
  maxTokens?: number;
  dimensions?: number;
  temperature?: number;
  activePresetId?: string;
  customTransport?: (req: Record<string, unknown>) => Promise<unknown>;
}

export interface ApiPreset {
  id: string;
  name: string;
  slotGroup?: string;
  provider?: ApiProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  profileId?: string;
  dimensions?: number;
}

export interface ExtensionSettings {
  enabled: boolean;
  readMode: ReadMode;
  injectionDepth: number;
  staticBudgetTokens: number;
  keepRecentVisibleFloors: number;
  autoArchiveEnabled: boolean;
  autoRefreshStaticPrefix: boolean;
  autoHideArchivedFloors: boolean;
  autoSyncDynamicWorldbook: boolean;
  antiSlopEnabled: boolean;
  maskRecentInnerBlocks?: boolean;
  progressClocksEnabled: boolean;
  progressClocksRevealActive?: boolean;
  observerWorldbookInit: boolean;
  reflectorEnabled: boolean;
  reflectorInterval: number;
  epochCompactionEnabled: boolean;
  haltOnSubagentError: boolean;
  rawFloorRecallMaxChars: number;
  themeId: string;
  floatingOrbVisible: boolean;
  customStripTags: string[];
  apiPresets: ApiPreset[];
  apiConfig: ApiSlotConfig;
  observerApiConfig: ApiSlotConfig;
  reflectorApiConfig: ApiSlotConfig;
  epochApiConfig: ApiSlotConfig;
  decisionRouterConfig: ApiSlotConfig;
  embeddingRecallConfig: ApiSlotConfig;
  rerankerConfig: ApiSlotConfig;
  [key: string]: unknown;
}

export interface PostDriftAlert {
  kind: string;
  severity: 'low' | 'medium' | 'high';
  message: string;
  entityIds?: string[];
}

export interface RuntimeStatus {
  state: string;
  label: string;
  backfillRunning: boolean;
  backfillPaused: boolean;
  backfillProgress: { processed: number; total: number };
  oneClickRunning: boolean;
  oneClickStep: string;
  oneClickProgress: { current: number; total: number };
  pendingFloors: number[];
  conflictState: unknown;
  postDriftAlerts: PostDriftAlert[];
  [key: string]: unknown;
}
