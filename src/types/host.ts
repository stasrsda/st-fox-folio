/**
 * Minimal SillyTavern Host Context & Message Type Declarations
 */

export interface SillyTavernMessage {
  name?: string;
  is_user?: boolean;
  is_system?: boolean;
  mes?: string;
  swipe_id?: number;
  swipes?: string[];
  variables?: Array<Record<string, unknown>>;
  extra?: Record<string, unknown>;
}

export interface SillyTavernContext {
  chatId?: string;
  groupId?: string | null;
  characterId?: number | string;
  name1?: string;
  name2?: string;
  chat?: SillyTavernMessage[];
  characters?: Array<Record<string, unknown>>;
  extensionSettings?: Record<string, unknown>;
  extensionPrompts?: Record<string, unknown>;
  setExtensionPrompt?: (
    key: string,
    value: string,
    position: number,
    depth: number,
    scan?: boolean,
    role?: number,
  ) => void;
  saveSettingsDebounced?: () => void;
  saveChat?: () => Promise<void> | void;
  saveWorldInfo?: (name: string, data: Record<string, unknown>, immediately?: boolean) => Promise<void> | void;
  registerFunctionTool?: (def: Record<string, unknown>) => void;
  unregisterFunctionTool?: (name: string) => void;
  eventSource?: {
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    off?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  event_types?: Record<string, string>;
  getRequestHeaders?: () => Record<string, string>;
  [key: string]: unknown;
}
