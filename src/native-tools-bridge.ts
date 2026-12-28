/**
 * Mode 3: SillyTavern Native Main-Model Function Calling Bridge (ArcLedger v2)
 *
 * Registers the 4 unified read-only tools onto SillyTavern's native Function Calling
 * registry under the `arc_` prefix, and unregisters them cleanly on disable/cleanup.
 *
 * Pure Vanilla ES Module (zero build step, zero third-party dependencies).
 */

import { READ_TOOL_DEFINITIONS } from './read-tools.js';

export const NATIVE_TOOL_PREFIX = 'arc_';
export const UNSUPPORTED_FALLBACK_REASON =
  '当前主模型接口或酒馆设置未启用原生工具调用 (Function Calling)';

const DEFAULT_PREFIXED_NAMES = Object.freeze(
  READ_TOOL_DEFINITIONS.map(def => `${NATIVE_TOOL_PREFIX}${def.function.name}`),
);

const REGISTERED_TOOL_NAMES = new Set<any>();

/**
 * Unregisters every `arc_*` function tool registered on the given SillyTavern context.
 *
 * @param {object} ctx
 * @returns {void}
 */
export function unregisterAllNativeTools(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  const namesToRemove = REGISTERED_TOOL_NAMES.size > 0
    ? Array.from(new Set([...DEFAULT_PREFIXED_NAMES, ...REGISTERED_TOOL_NAMES]))
    : DEFAULT_PREFIXED_NAMES;

  if (typeof ctx.unregisterFunctionTool === 'function') {
    for (const name of namesToRemove) {
      try {
        ctx.unregisterFunctionTool(name);
      } catch {
        // Ignore cleanup errors for tools already unregistered
      }
    }
  }

  REGISTERED_TOOL_NAMES.clear();
}

/**
 * Synchronizes Mode 3 native `arc_*` read tools with SillyTavern's Function Calling registry.
 *
 * @param {object} params
 * @param {object} params.ctx - SillyTavern extension context
 * @param {boolean} params.enabled - Whether Mode 3 native tools should be active
 * @param {{ definitions: ReadonlyArray<object>, executeTool: Function }} [params.readTools]
 * @param {boolean} [params.stealth=false] - Optional ST stealth tool flag
 * @returns {{ active: boolean, fallbackReason?: string, registeredNames: string[] }}
 */
export function syncNativeMainTools({ ctx, enabled, readTools, stealth = false }: Record<string, any> = {}) {
  if (!enabled) {
    unregisterAllNativeTools(ctx);
    return {
      active: false,
      registeredNames: [],
    };
  }

  const supported =
    typeof ctx?.isToolCallingSupported === 'function' &&
    Boolean(ctx.isToolCallingSupported()) &&
    typeof ctx?.registerFunctionTool === 'function';

  if (!supported) {
    unregisterAllNativeTools(ctx);
    return {
      active: false,
      fallbackReason: UNSUPPORTED_FALLBACK_REASON,
      registeredNames: [],
    };
  }

  if (!readTools || !Array.isArray(readTools.definitions) || typeof readTools.executeTool !== 'function') {
    unregisterAllNativeTools(ctx);
    return {
      active: false,
      fallbackReason: 'readTools 未就绪，无法注册原生工具',
      registeredNames: [],
    };
  }

  // Unregister previously registered tools regardless of ctx object identity (ST returns fresh ctx on every getContext())
  if (REGISTERED_TOOL_NAMES.size > 0) {
    unregisterAllNativeTools(ctx);
  }

  const registeredNames = [];
  const stealthFlag = Boolean(stealth);

  for (const def of readTools.definitions) {
    const baseName = def?.function?.name;
    if (!baseName) continue;
    const prefixedName = `${NATIVE_TOOL_PREFIX}${baseName}`;

    ctx.registerFunctionTool({
      name: prefixedName,
      displayName: prefixedName,
      description: def.function.description || '',
      parameters: def.function.parameters || { type: 'object', properties: {} },
      stealth: stealthFlag,
      action: async (args: Record<string, any> = {}) => readTools.executeTool(baseName, args),
    });

    registeredNames.push(prefixedName);
  }

  for (const name of registeredNames) REGISTERED_TOOL_NAMES.add(name);

  return {
    active: true,
    registeredNames,
  };
}
