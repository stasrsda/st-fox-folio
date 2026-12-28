/**
 * ST Native Regex Cleaner with safe fallback stripping (ArcLedger v2).
 * Prioritizes SillyTavern's native regex engine (`getRegexedString`) when injected
 * or lazily loaded, and falls back to safe closed-tag stripping so unclosed tags
 * or malformed HTML never wipe subsequent dialogue.
 */

import { applyBlockRulesToText } from './block-classifier.js';

const DISTORTED_TAG_NAMES = '(?:(?:ta|tw)_[A-Za-z0-9_-]{1,40}|bbs_start|img|thinking|think|thought|cot|UpdateVariable)';
const DISTORTED_TAG_RE = new RegExp(
  `(?:&(?:amp;)*(?:lt|#0*60|#x0*3c);|＜)(\\/?${DISTORTED_TAG_NAMES}(?:\\s[^<>\\r\\n]{0,200})?)(?:&(?:amp;)*(?:gt|#0*62|#x0*3e);|＞|>)`,
  'gi',
);

const BUILTIN_STRIP_RULES = [
  // Core reasoning & MVU blocks
  { name: 'think', regex: /<think(?:\s[^>]*)?>[\s\S]*?<\/think\s*>/gi },
  { name: 'thinking', regex: /<thinking(?:\s[^>]*)?>[\s\S]*?<\/thinking\s*>/gi },
  { name: 'thought', regex: /<thought(?:\s[^>]*)?>[\s\S]*?<\/thought\s*>/gi },
  { name: 'cot', regex: /<(cot|[a-zA-Z0-9_]+_cot)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi },
  // Unclosed native thinking block truncated right before TRANS-AM story tags
  { name: 'think_unclosed', regex: /<(?:thinking|think|thought|cot|[a-zA-Z0-9_]+_cot)\b[^>]*>(?:(?!(?:<(?:ta|tw)_(?:plan|source|zh|time|status|npc_inner|hub|record|choices|resolve)\b))[\s\S])*?(?=<(?:ta|tw)_(?:plan|source|zh|time|status|npc_inner|hub|record|choices|resolve)\b)/gi },
  { name: 'UpdateVariable', regex: /<UpdateVariable(?:\s[^>]*)?>[\s\S]*?<\/UpdateVariable\s*>/gi },

  // TRANS-AM v2.1.0.2 (ta_* / tw_*) meta/COT/panel/choices/summary blocks (strip tag + content)
  { name: 'ta_plan', regex: /<(?:ta|tw)_plan\b[^>]*>[\s\S]*?<\/(?:ta|tw)_plan\s*>/gi },
  { name: 'ta_hub', regex: /<(?:ta|tw)_hub\b[^>]*>[\s\S]*?<\/(?:ta|tw)_hub\s*>/gi },
  { name: 'ta_choices', regex: /<(?:ta|tw)_choices\b[^>]*>[\s\S]*?<\/(?:ta|tw)_choices\s*>/gi },
  { name: 'ta_status', regex: /<(?:ta|tw)_status\b[^>]*>[\s\S]*?<\/(?:ta|tw)_status\s*>/gi },
  { name: 'ta_npc_inner', regex: /<(?:ta|tw)_npc_inner\b[^>]*>[\s\S]*?<\/(?:ta|tw)_npc_inner\s*>/gi },
  { name: 'ta_record', regex: /<(?:ta|tw)_record\b[^>]*>[\s\S]*?<\/(?:ta|tw)_record\s*>/gi },
  { name: 'ta_user_record', regex: /<(?:ta|tw)_user_record\b[^>]*>[\s\S]*?<\/(?:ta|tw)_user_record\s*>/gi },
  { name: 'ta_noise_pad', regex: /<(?:ta|tw)_noise_pad\b[^>]*>[\s\S]*?<\/(?:ta|tw)_noise_pad\s*>/gi },
  { name: 'ta_resolve', regex: /<(?:ta|tw)_resolve\b[^>]*>[\s\S]*?<\/(?:ta|tw)_resolve\s*>/gi },
  { name: 'ta_meta_aux', regex: /<(?:ta|tw)_(?:roll_pool|dice_settled|graph_delta|writing_brief|big_summary_context|custom_cot_slot|character_consistency)\b[^>]*>[\s\S]*?<\/(?:ta|tw)_(?:roll_pool|dice_settled|graph_delta|writing_brief|big_summary_context|custom_cot_slot|character_consistency)\s*>/gi },
  // Bilingual foreign dialogue duplicate (keep ta_speech_zh, drop ta_speech_src)
  { name: 'ta_speech_src', regex: /<(?:ta|tw)_speech_src\b[^>]*>[\s\S]*?<\/(?:ta|tw)_speech_src\s*>/gi },
  // Character card inline portrait tags
  { name: 'img_inline', regex: /<img\s*>[^<>\n"'“”]{1,48}<\/img\s*>|<img\b[^>]*\/?>|<\/img\s*>/gi },
  // TRANS-AM rendered HTML fold wrappers (if markdownOnly regex already ran)
  { name: 'transam_details', regex: /<details\b[^>]*class="[^"]*transam-fold[^"]*"[^>]*>[\s\S]*?<\/details\s*>/gi },
  // TRANS-AM self-correction/censorship brackets
  { name: 'ta_self_audit', regex: /[ \t]*[（(\[【][^()（）\[\]【】\r\n<>]{0,200}(?:CONTAINS?\s+(?:BANNED|FORBIDDEN|AVOID(?:[- ]LIST)?)|STRICTLY\s+BANNED)[^()（）\[\]【】\r\n<>]{0,200}[）)\]】]/gi },
];

// Tags whose shells should be unwrapped while preserving inner story/timestamp prose
const UNWRAP_SHELL_RE = /<\/?(?:(?:ta|tw)_[A-Za-z0-9_-]+|bbs_start)(?:\s[^>]*)?>/gi;
const BILINGUAL_SOURCE_BLOCK_RE = /<(?:ta|tw)_source\b[^>]*>[\s\S]*?<\/(?:ta|tw)_source\s*>/gi;
const HAS_ZH_TAG_RE = /<(?:ta|tw)_zh\b[^>]*>/i;

/**
 * Strips all TRANS-AM v2.1.0.2 (`ta_*` / `tw_*`), thinking, MVU, and `<img>` markup shells
 * while preserving clean story prose, timestamps, and Chinese bilingual dialogue.
 * @param {string} input
 * @returns {{ text: string, strippedTags: string[] }}
 */
export function stripTransAmAndMetaMarkup(input) {
  let text = typeof input === 'string' ? input : String(input ?? '');
  const stripped = new Set<any>();
  if (!text) return { text: '', strippedTags: [] };

  // 1. Restore distorted HTML-escaped / fullwidth TRANS-AM tags so rules match cleanly
  const restored = text.replace(DISTORTED_TAG_RE, '<$1>');
  if (restored !== text) {
    text = restored;
    stripped.add('distorted_tag');
  }

  // 2. Strip all meta / COT / panel / choice / portrait blocks (tag + content) BEFORE bilingual check
  //    so thinking blocks mentioning <ta_zh> never falsely strip monolingual <ta_source> story prose.
  for (const rule of BUILTIN_STRIP_RULES) {
    const res = stripWithPattern(text, rule.regex);
    text = res.text;
    if (res.matched) stripped.add(rule.name);
  }

  // 3. In bilingual mode (both <ta_source> and <ta_zh> exist), drop duplicate foreign <ta_source> block
  if (HAS_ZH_TAG_RE.test(text)) {
    const res = stripWithPattern(text, BILINGUAL_SOURCE_BLOCK_RE);
    text = res.text;
    if (res.matched) stripped.add('ta_source');
  }

  // 4. Unwrap remaining TRANS-AM / bbs_start wrapper shells (ta_zh, ta_time, ta_speech_zh, ta_inner, stray closing tags)
  const unwrapped = stripWithPattern(text, UNWRAP_SHELL_RE);
  text = unwrapped.text;
  if (unwrapped.matched) stripped.add('ta_wrapper');

  return { text, strippedTags: Array.from(stripped) };
}

/**
 * Strips leaked card/preset XML & portrait tag shells (TRANS-AM `ta_*`/`tw_*`, `<img>`,
 * `<bbs_start>`, `<think>`, `<UpdateVariable>`) from stored quote/fact strings while keeping prose & timestamps.
 * @param {string} input
 * @returns {string}
 */
export function stripLeakedMarkupTags(input, options: Record<string, any> = {}) {
  if (typeof input !== 'string' || !input) return input || '';
  const hasCustom = Array.isArray(options?.customStripPatterns) && options.customStripPatterns.length > 0;
  const hasHost = options?.autoBorrowHostStripRegex !== false && Array.isArray(options?.hostStripScripts) && options.hostStripScripts.length > 0;
  if (hasCustom || hasHost || options?.enableFallbackStrip === false) {
    const res = cleanFloorText(input, {
      nativeRegex: null,
      enableFallbackStrip: options?.enableFallbackStrip !== false,
      autoBorrowHostStripRegex: options?.autoBorrowHostStripRegex !== false,
      hostStripScripts: options?.hostStripScripts || [],
      customStripPatterns: options?.customStripPatterns || [],
      isUser: false,
    });
    return res.text.replace(/[ \t]{2,}/g, ' ').trim();
  }
  const { text } = stripTransAmAndMetaMarkup(input);
  return text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
}

let cachedNativeRegex = null;
let attemptedNativeLoad = false;

/**
 * Safely lazily loads SillyTavern's native regex engine in browser runtime.
 * Returns null in Node.js / standalone environments or if the extension is absent.
 * @returns {Promise<{ getRegexedString: Function, regex_placement: object } | null>}
 */
export async function loadNativeRegexEngine() {
  if (attemptedNativeLoad) return cachedNativeRegex;
  attemptedNativeLoad = true;
  for (const candidatePath of ['../../../../extensions/regex/engine.js', '/scripts/extensions/regex/engine.js']) {
    try {
      const mod = await import(candidatePath);
      if (mod && typeof mod.getRegexedString === 'function' && mod.regex_placement) {
        cachedNativeRegex = {
          getRegexedString: mod.getRegexedString,
          regex_placement: mod.regex_placement,
        };
        return cachedNativeRegex;
      }
    } catch {
      // Expected outside SillyTavern browser host or alternate install root
    }
  }
  cachedNativeRegex = null;
  return null;
}

/**
 * Compiles a user-supplied regex string (`pattern` or `/pattern/flags`) safely.
 * Returns null on empty or invalid patterns without throwing.
 * @param {string} rawPattern
 * @returns {{ label: string, regex: RegExp } | null}
 */
/**
 * Returns true if a SillyTavern regex script's replaceString is a pure deletion
 * or pure capture-group unwrap (e.g. '', '$1', '$1$2') with zero HTML/UI markup.
 * @param {string} replaceString
 * @returns {boolean}
 */
export function isSafePureStripReplacement(replaceString) {
  const rep = String(replaceString ?? '').trim();
  if (!rep) return true;
  if (/^\$\d+(?:\s*\$\d+)*$/.test(rep)) return true;
  return false;
}

/**
 * Compiles a SillyTavern findRegex string (`/pattern/flags` or plain pattern) safely.
 * @param {string} rawPattern
 * @returns {{ label: string, regex: RegExp } | null}
 */
function compileCustomPattern(rawPattern) {
  if (typeof rawPattern !== 'string') return null;
  const trimmed = rawPattern.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  // User-friendly shorthand: `unwrap:tag_name` strips only <tag_name> and </tag_name> shells
  const unwrapMatch = trimmed.match(/^unwrap\s*:\s*<?([A-Za-z][A-Za-z0-9_:-]*)>?$/i);
  if (unwrapMatch?.[1]) {
    const tag = unwrapMatch[1];
    try {
      return { label: `unwrap:${tag}`, regex: new RegExp(`<\\/?${tag}(?:\\s[^>]*)?>`, 'gi') };
    } catch {
      return null;
    }
  }

  // User-friendly shorthand: `tag:tag_name` or `<tag_name>` strips the entire <tag_name>...</tag_name> block
  const tagBlockMatch = trimmed.match(/^(?:tag\s*:\s*([A-Za-z][A-Za-z0-9_:-]*)|<([A-Za-z][A-Za-z0-9_:-]*)>)$/i);
  const blockTag = tagBlockMatch?.[1] || tagBlockMatch?.[2];
  if (blockTag) {
    try {
      return {
        label: `tag:${blockTag}`,
        regex: new RegExp(`<${blockTag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${blockTag}\\s*>|<\\/?${blockTag}(?:\\s[^>]*)?>`, 'gi'),
      };
    } catch {
      return null;
    }
  }

  let body = trimmed;
  let flags = 'g';

  if (trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const rawFlags = trimmed.slice(lastSlash + 1);
      if (/^[gimsuydv]*$/.test(rawFlags)) {
        body = trimmed.slice(1, lastSlash);
        const uniqueFlags = new Set(rawFlags.split(''));
        uniqueFlags.add('g');
        flags = Array.from(uniqueFlags).join('');
      }
    }
  }

  if (!body) return null;

  try {
    const regex = new RegExp(body, flags);
    const tagMatch = body.match(/^<\/?([A-Za-z][A-Za-z0-9_-]*)/);
    const label = tagMatch ? tagMatch[1] : 'custom';
    return { label, regex };
  } catch {
    return null;
  }
}

/**
 * Collects safe pure-strip / pure-unwrap regex scripts from the active SillyTavern host
 * (global regex, character card regex_scripts, chat regex_scripts, preset regex_scripts).
 * Automatically skips disabled scripts and HTML/CSS display-rendering scripts.
 * @param {object} ctx
 * @returns {Array<{ name: string, regex: RegExp, replaceString: string, placement: number[] }>}
 */
export function collectSafeHostStripScripts(ctx) {
  if (!ctx || typeof ctx !== 'object') return [];
  const pools = [];
  if (Array.isArray(ctx.extensionSettings?.regex)) {
    pools.push(ctx.extensionSettings.regex);
  }
  const activeChar = Array.isArray(ctx.characters) && ctx.characterId !== undefined
    ? ctx.characters[ctx.characterId]
    : null;
  if (Array.isArray(activeChar?.data?.extensions?.regex_scripts)) {
    pools.push(activeChar.data.extensions.regex_scripts);
  }
  if (Array.isArray(ctx.chatMetadata?.extensions?.regex_scripts)) {
    pools.push(ctx.chatMetadata.extensions.regex_scripts);
  }
  if (Array.isArray(ctx.chatCompletionSettings?.extensions?.regex_scripts)) {
    pools.push(ctx.chatCompletionSettings.extensions.regex_scripts);
  }
  if (Array.isArray(ctx.oai_settings?.extensions?.regex_scripts)) {
    pools.push(ctx.oai_settings.extensions.regex_scripts);
  }

  const out = [];
  const seen = new Set<any>();
  for (const list of pools) {
    for (const script of list) {
      if (!script || typeof script !== 'object' || script.disabled === true) continue;
      if (typeof script.findRegex !== 'string' || !script.findRegex.trim()) continue;
      if (!isSafePureStripReplacement(script.replaceString)) continue;
      const placement = Array.isArray(script.placement) ? script.placement : [];
      if (!placement.includes(1) && !placement.includes(2)) continue;
      const dedupeKey = `${script.findRegex}::${String(script.replaceString ?? '')}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const compiled = compileCustomPattern(script.findRegex);
      if (!compiled) continue;
      if (script.substituteRegex && /\{\{(?:char|user)\}\}/i.test(script.findRegex)) continue;
      out.push({
        name: String(script.scriptName || compiled.label || 'host_regex').trim(),
        regex: compiled.regex,
        replaceString: String(script.replaceString ?? ''),
        placement,
        markdownOnly: Boolean(script.markdownOnly),
        minDepth: Number.isFinite(Number(script.minDepth)) ? Number(script.minDepth) : null,
        maxDepth: Number.isFinite(Number(script.maxDepth)) ? Number(script.maxDepth) : null,
      });
    }
  }
  return out;
}

/**
 * Applies a regex replacement and reports whether at least one match was stripped.
 * @param {string} input
 * @param {RegExp} regex
 * @returns {{ text: string, matched: boolean }}
 */
function stripWithPattern(input, regex) {
  let matched = false;
  const text = input.replace(regex, () => {
    matched = true;
    return '';
  });
  return { text, matched };
}

/**
 * Cleans a single chat floor's raw text using ST native regex (if provided) and
 * safe closed-tag fallback stripping.
 * @param {string} rawText
 * @param {object} [options]
 * @param {boolean} [options.isUser]
 * @param {number} [options.depth]
 * @param {{ getRegexedString: Function, regex_placement: object }} [options.nativeRegex]
 * @param {boolean} [options.enableFallbackStrip=true]
 * @param {string[]} [options.customStripPatterns]
 * @returns {{ text: string, usedNativeRegex: boolean, strippedTags: string[] }}
 */
export function cleanFloorText(rawText, options: Record<string, any> = {}) {
  let text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  let usedNativeRegex = false;
  const strippedSet = new Set<any>();

  const native = options?.nativeRegex;
  if (native && typeof native.getRegexedString === 'function' && native.regex_placement) {
    const placement = options.isUser
      ? native.regex_placement.USER_INPUT
      : native.regex_placement.AI_OUTPUT;
    if (placement !== undefined) {
      try {
        const depth = Number.isFinite(options.depth) ? options.depth : 0;
        const nativeResult = native.getRegexedString(text, placement, { isPrompt: true, depth });
        if (typeof nativeResult === 'string') {
          text = nativeResult;
          usedNativeRegex = true;
        }
      } catch {
        // Native regex failure falls back cleanly without throwing
      }
    }
  }

  // Layer 1.5: Semantic block rules (collapsible <details>, frontend HTML cards, timestamps, avatars, fake-MVU panels, inner blocks)
  let extractedBlocks = null;
  if (Array.isArray(options?.blockRules) && options.blockRules.length > 0) {
    const blkRes = applyBlockRulesToText(text, options.blockRules);
    text = blkRes.text;
    for (const tag of blkRes.appliedRules) strippedSet.add(`block:${tag}`);
    if (blkRes.meta.length > 0 || blkRes.statePanels.length > 0 || blkRes.innerBlocks.length > 0) {
      extractedBlocks = {
        meta: blkRes.meta,
        statePanels: blkRes.statePanels,
        innerBlocks: blkRes.innerBlocks,
      };
    }
  }

  // Layer 2: Auto-borrowed safe pure-strip/unwrap regex scripts from host preset & character card
  if (options?.autoBorrowHostStripRegex !== false && Array.isArray(options?.hostStripScripts) && options.hostStripScripts.length > 0) {
    const targetPlacement = options.isUser ? 1 : 2;
    const depth = Number.isFinite(options.depth) ? options.depth : 0;
    for (const script of options.hostStripScripts) {
      if (!script?.regex || !Array.isArray(script.placement) || !script.placement.includes(targetPlacement)) continue;
      if (usedNativeRegex && script.markdownOnly) continue;
      if (Number.isFinite(script.minDepth) && depth < script.minDepth) continue;
      if (Number.isFinite(script.maxDepth) && depth > script.maxDepth) continue;
      try {
        let matched = false;
        const nextText = text.replace(script.regex, (...args) => {
          matched = true;
          const rep = script.replaceString || '';
          if (!rep) return '';
          return rep.replace(/\$(\d+)/g, (_, idx) => {
            const group = args[Number(idx)];
            return typeof group === 'string' ? group : '';
          });
        });
        if (matched) {
          text = nextText;
          strippedSet.add(`host:${script.name}`);
        }
      } catch {
        // Ignore broken host regex safely
      }
    }
  }

  // Layer 3: Built-in TRANS-AM / thinking / MVU / <img> stripping
  if (options?.enableFallbackStrip !== false) {
    const cleanedMeta = stripTransAmAndMetaMarkup(text);
    text = cleanedMeta.text;
    for (const tag of cleanedMeta.strippedTags) strippedSet.add(tag);
  }

  // Layer 4: User-supplied manual custom strip rules (always runs if configured)
  const customPatterns = Array.isArray(options?.customStripPatterns)
    ? options.customStripPatterns
    : (Array.isArray(options?.customPatterns) ? options.customPatterns : null);
  if (customPatterns && customPatterns.length > 0) {
    for (const patternStr of customPatterns) {
      const compiled = compileCustomPattern(patternStr);
      if (!compiled) continue;
      const res = stripWithPattern(text, compiled.regex);
      text = res.text;
      if (res.matched) strippedSet.add(compiled.label);
    }
  }

  if (options?.enableFallbackStrip !== false || (customPatterns && customPatterns.length > 0) || strippedSet.size > 0) {
    text = text.replace(/\n{3,}/g, '\n\n').trim();
  }

  return {
    text,
    usedNativeRegex,
    strippedTags: Array.from(strippedSet),
    ...(extractedBlocks ? { extractedBlocks } : {}),
  };
}

/**
 * Cleans a clamped inclusive floor range `[startFloor, endFloor]` from an ST chat array,
 * skipping `is_system === true` messages.
 * @param {Array<object>} chat
 * @param {number} [startFloor=0]
 * @param {number} [endFloor]
 * @param {object} [options]
 * @returns {Array<{ floor: number, name: string, isUser: boolean, text: string, rawLength: number }>}
 */
export function cleanChatRange(chat, startFloor, endFloor, options: Record<string, any> = {}) {
  if (!Array.isArray(chat) || chat.length === 0) return [];

  const maxFloor = chat.length - 1;
  const rawStart = startFloor == null || !Number.isFinite(Number(startFloor))
    ? 0
    : Math.trunc(Number(startFloor));
  const rawEnd = endFloor == null || !Number.isFinite(Number(endFloor))
    ? maxFloor
    : Math.trunc(Number(endFloor));

  const clampedStart = Math.max(0, Math.min(maxFloor, rawStart));
  const clampedEnd = Math.max(0, Math.min(maxFloor, rawEnd));

  if (clampedStart > clampedEnd) return [];

  const results = [];
  for (let floor = clampedStart; floor <= clampedEnd; floor++) {
    const msg = chat[floor];
    if (!msg || (msg.is_system === true && msg.extra?.foxfolioAutoHidden !== true)) continue;

    const isUser = Boolean(msg.is_user);
    const name = msg.name || (isUser ? 'User' : 'Char');
    const activeSwipe = Array.isArray(msg.swipes) ? msg.swipes[msg.swipe_id ?? 0] : undefined;
    const rawText = String(msg.mes ?? activeSwipe ?? msg.text ?? '');
    const depth = Number.isFinite(options?.depth) ? options.depth : (maxFloor - floor);

    const cleaned = cleanFloorText(rawText, {
      ...options,
      isUser,
      depth,
    });

    results.push({
      floor,
      name,
      isUser,
      text: cleaned.text,
      rawLength: rawText.length,
      ...(cleaned.extractedBlocks ? { extractedBlocks: cleaned.extractedBlocks } : {}),
    });
  }

  return results;
}
