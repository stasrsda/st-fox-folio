/**
 * FoxFolio Zero-Latency Positive Anti-Slop & Repetition Detector (零原词正向防复读检测器)
 *
 * Pure Vanilla ES Module (0 API calls, <2ms).
 * Scans the last 5-6 cleaned AI floors for repetitive micro-expressions, cliché phrases,
 * and repetitive opening structures.
 *
 * Anti-Pink-Elephant guarantee:
 * - Specific detected phrases are returned in `diagnostics` ONLY for the user UI / flight log.
 * - `positiveHint` injected into @D1 NEVER echoes any detected cliché phrase and NEVER uses
 *   negative prohibition framing ("不要/禁止"). It emits a single concise positive pacing nudge.
 */

const MICRO_EXPR_PATTERNS = [
  /喉结微动|喉结滚了滚|喉结上下滚动/g,
  /指节发白|指节泛白|攥紧了拳头|指尖微颤/g,
  /眼中闪过一丝|眼底闪过一丝|眸中闪过一丝|瞳孔微缩|瞳孔骤缩/g,
  /空气仿佛凝固|空气瞬间凝固|死一般的寂静|气氛骤然紧绷/g,
  /嘴角勾起一抹|唇角勾起一抹|唇角微扬|嘴角微微上扬/g,
  /深吸一口气|倒吸一口凉气|呼吸一滞|心跳漏了一拍/g,
  /心中五味杂陈|心头一震|心中暗自|神色莫测|眼神微沉/g,
];

const CJK_4_TO_8_RE = /[\u4e00-\u9fff]{4,8}/g;

function extractOpeningSignature(text) {
  const clean = String(text || '').trim().replace(/^[“「『"'\s]+/, '');
  if (clean.length < 4) return '';
  return clean.slice(0, 4);
}

/**
 * Detects repetitive patterns across recent cleaned AI floors.
 *
 * @param {Array<{ floor?: number, isUser?: boolean, text?: string }>} recentFloors
 * @param {{ windowFloors?: number, minFloorHits?: number }} [options]
 * @returns {{
 *   detected: boolean,
 *   categories: string[],
 *   positiveHint: string,
 *   diagnostics: { microExprHits: string[], repeatedPhrases: string[], repeatedOpenings: string[] }
 * }}
 */
export function detectRecentRepetition(recentFloors: any[] = [], options: Record<string, any> = {}) {
  const windowFloors = Number.isFinite(Number(options?.windowFloors))
    ? Math.max(3, Math.min(10, Math.floor(Number(options.windowFloors))))
    : 6;
  const minFloorHits = Number.isFinite(Number(options?.minFloorHits))
    ? Math.max(2, Math.floor(Number(options.minFloorHits)))
    : 3;

  const aiFloors = (Array.isArray(recentFloors) ? recentFloors : [])
    .filter(r => r && !r.isUser && typeof r.text === 'string' && r.text.trim().length >= 30)
    .slice(-windowFloors);

  const empty = {
    detected: false,
    categories: [],
    positiveHint: '',
    diagnostics: { microExprHits: [], repeatedPhrases: [], repeatedOpenings: [] },
  };
  if (aiFloors.length < minFloorHits) return empty;

  // 1. Micro-expression / physiological cliché cluster across distinct floors
  const microFloorCount = new Map<any, any>();
  let totalMicroFloors = 0;
  for (const row of aiFloors) {
    let floorHadMicro = false;
    for (const re of MICRO_EXPR_PATTERNS) {
      re.lastIndex = 0;
      const matches = row.text.match(re);
      if (matches && matches.length > 0) {
        floorHadMicro = true;
        const uniqueInFloor = new Set(matches);
        for (const m of uniqueInFloor) {
          microFloorCount.set(m, (microFloorCount.get(m) || 0) + 1);
        }
      }
    }
    if (floorHadMicro) totalMicroFloors++;
  }
  const microExprHits = Array.from(microFloorCount.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([phrase, cnt]) => `${phrase}(${cnt}楼)`);

  // 2. Repeated opening signatures across consecutive AI floors
  const openingCount = new Map<any, any>();
  for (const row of aiFloors) {
    const sig = extractOpeningSignature(row.text);
    if (!sig) continue;
    openingCount.set(sig, (openingCount.get(sig) || 0) + 1);
  }
  const repeatedOpenings = Array.from(openingCount.entries())
    .filter(([, cnt]) => cnt >= minFloorHits)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([sig, cnt]) => `${sig}…(${cnt}楼)`);

  // 3. Repeated 4-7 char CJK phrases appearing in >= minFloorHits distinct AI floors
  const phraseFloors = new Map<any, any>();
  for (const row of aiFloors) {
    const seenInFloor = new Set<any>();
    const runs = row.text.match(/[\u4e00-\u9fff]{4,}/g) || [];
    for (const run of runs) {
      if (run.length <= 7) {
        seenInFloor.add(run);
      } else {
        // Extract sliding 4-char windows (step 2) so repeated idioms inside long clauses are detected
        const maxStart = Math.min(run.length - 4, 80);
        for (let i = 0; i <= maxStart; i += 2) {
          seenInFloor.add(run.slice(i, i + 4));
        }
      }
    }
    for (const p of seenInFloor) {
      phraseFloors.set(p, (phraseFloors.get(p) || 0) + 1);
    }
  }
  const repeatedPhrases = Array.from(phraseFloors.entries())
    .filter(([p, cnt]) => cnt >= minFloorHits && !/^(?:什么|怎么|这样|那样|一个|这个|那个|没有|不是|可以|知道|觉得)/.test(p))
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 4)
    .map(([p, cnt]) => `${p}(${cnt}楼)`);

  const categories = [];
  if (microExprHits.length > 0 || totalMicroFloors >= Math.min(aiFloors.length, 4)) {
    categories.push('micro_expression');
  }
  if (repeatedOpenings.length > 0) {
    categories.push('opening_structure');
  }
  if (repeatedPhrases.length > 0 && categories.length === 0) {
    categories.push('phrase_loop');
  }

  if (categories.length === 0) return empty;

  // Pure positive pacing guidance — ZERO echoed cliché words, ZERO negative prohibitions
  const adviceParts = [];
  if (categories.includes('micro_expression')) {
    adviceParts.push('本轮请侧重具体环境交互、物件动作与干脆对话推进，减少静止特写');
  }
  if (categories.includes('opening_structure')) {
    adviceParts.push('请变换段落开篇方式，可直接从对话、环境细节或动作中段切入');
  }
  if (categories.includes('phrase_loop')) {
    adviceParts.push('本轮请用新鲜的具体动词与留白短句推进场景，保持行文松弛自然');
  }

  return {
    detected: true,
    categories,
    positiveHint: `【叙事节奏参考】${adviceParts.join('；')}。`,
    diagnostics: {
      microExprHits,
      repeatedPhrases,
      repeatedOpenings,
    },
  };
}
