/**
 * FoxFolio Tool & Utility Popups:
 * 1. Runtime & Recall Settings Modal (2 segments: 记账与注入 | 召回与高级)
 * 2. Prompt Center Modal (10 prompts list -> focused single-prompt editor)
 * 3. Theme & Tactile Switch Studio Modal
 * 4. Trace & Injection Preview Modal (Static | @D1 Dynamic | Trace & Blackbox)
 * 5. Maintenance & Danger Zone Modal
 *
 * Pure Vanilla ES Module (Node-safe for exported constants).
 */

import { BLOCK_ROLE_LABELS } from '../block-classifier.js';
import {
  UI_THEMES,
  escapeHtml,
  resolveUiAssetUrl,
  getCurrentUiThemeId,
  setUiTheme,
} from './themes.js';
import {
  openSheetDialog,
  renderSwitch,
  renderPill,
  renderSegmentedControl,
  showToast,
  copyTextToClipboard,
  downloadJsonFile,
} from './dialog-kit.js';
import {
  buildObserverSystemPrompt,
  buildReflectorSystemPrompt,
  buildEpochCompactorSystemPrompt,
} from '../write-agents.js';
import {
  DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
  DEFAULT_RELATION_INFER_PROMPT,
  DEFAULT_TABLE_SEED_PROMPT,
} from '../schema-bootstrap.js';
import { buildSubagentSystemPrompt } from '../subagent-runner.js';
import {
  DEFAULT_DECISION_ROUTING_PROMPT,
  DEFAULT_DECISION_AUDIT_PROMPT,
  DEFAULT_DECISION_RERANK_PROMPT,
} from '../decision-router.js';

export const PROMPT_ITEMS = Object.freeze([
  Object.freeze({
    key: 'observer',
    shortTitle: '写档观察员 (Observer)',
    desc: '日常填表提取事实、人物、关系、伏笔与自定义表',
    getDefault: (settings) => buildObserverSystemPrompt(true, { progressClocksEnabled: Boolean(settings?.progressClocksEnabled) }),
  }),
  Object.freeze({
    key: 'reflector',
    shortTitle: '周期反思器 (Reflector)',
    desc: '按角色隔离视角复盘心境、表里态度、心结与演变脉络',
    getDefault: () => buildReflectorSystemPrompt(),
  }),
  Object.freeze({
    key: 'epochCompactor',
    shortTitle: '宏观篇章压缩器 (Epoch)',
    desc: '长局将早期观察折叠成阶段卷宗',
    getDefault: () => buildEpochCompactorSystemPrompt(),
  }),
  Object.freeze({
    key: 'subagent',
    shortTitle: '查档子代理 (Subagent)',
    desc: '模式 2 检索工具调用与记忆简报汇总',
    getDefault: () => buildSubagentSystemPrompt(),
  }),
  Object.freeze({
    key: 'schemaBootstrap',
    shortTitle: 'AI 读卡建表向导',
    desc: '分析角色卡/世界书设计专属表与初始种子',
    getDefault: () => DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
  }),
  Object.freeze({
    key: 'tableSeed',
    shortTitle: '自定义表初始行补齐',
    desc: '一键补齐单张空白自定义表初始数据',
    getDefault: () => DEFAULT_TABLE_SEED_PROMPT,
  }),
  Object.freeze({
    key: 'relationInfer',
    shortTitle: '人物关系连线推演',
    desc: '一键 AI 补全人物之间有向关系边',
    getDefault: () => DEFAULT_RELATION_INFER_PROMPT,
  }),
  Object.freeze({
    key: 'decisionRouting',
    id: 'arc-prompt-dr-routing',
    shortTitle: '决策路由 (Decision Routing)',
    desc: '判断是否深度查档、场景切换与候选初排',
    getDefault: () => DEFAULT_DECISION_ROUTING_PROMPT,
  }),
  Object.freeze({
    key: 'decisionAudit',
    id: 'arc-prompt-dr-audit',
    shortTitle: '写档审核 (Decision Audit)',
    desc: '写档草稿认知一致性与叙事框架审核',
    getDefault: () => DEFAULT_DECISION_AUDIT_PROMPT,
  }),
  Object.freeze({
    key: 'decisionRerank',
    id: 'arc-prompt-dr-rerank',
    shortTitle: '候选重排 (Decision Rerank)',
    desc: '归档候选记忆相关性重排',
    getDefault: () => DEFAULT_DECISION_RERANK_PROMPT,
  }),
]);

/* ==================== 1. Runtime & Recall Settings Modal ==================== */

export function openRuntimeSettingsModal({ controller, onSaved = null } = {}) {
  if (!controller) return null;
  let activeSeg = 'archive'; // 'archive' | 'recall'
  const draft = JSON.parse(JSON.stringify(controller.getSettings()));

  const readVisibleInputs = (body) => {
    if (!body) return;
    const setNum = (sel, key, min, max) => {
      const el = body.querySelector(sel);
      if (el) {
        const n = Math.floor(Number(el.value));
        if (Number.isFinite(n)) draft[key] = Math.max(min, Math.min(max, n));
      }
    };
    const setVal = (sel, key) => {
      const el = body.querySelector(sel);
      if (el) draft[key] = el.value;
    };
    const setBool = (sel, key) => {
      const el = body.querySelector(sel);
      if (el) draft[key] = Boolean(el.checked);
    };

    if (activeSeg === 'archive') {
      setVal('#arc-cfg-readmode', 'readMode');
      setVal('#arc-cfg-budget', 'budgetPreset');
      setNum('#arc-cfg-custom-budget', 'customBudgetTokens', 2000, 200000);
      setNum('#arc-cfg-archive-every', 'archiveEveryNFloors', 1, 20);
      setNum('#arc-cfg-reflect-every', 'reflectorInterval', 0, 50);
      setNum('#arc-cfg-recent-window', 'recentWindow', 4, 60);
      setVal('#arc-cfg-dynamic-role', 'dynamicInjectionRole');
      setNum('#arc-cfg-keep-recent-floors', 'keepRecentVisibleFloors', 4, 100);
      setBool('#arc-cfg-skip-latest', 'skipLatestFloor');
      setBool('#arc-cfg-auto-refresh-static', 'autoRefreshStaticPrefix');
      setBool('#arc-cfg-wb-init', 'observerWorldbookInit');
      setBool('#arc-cfg-native-regex', 'useNativeRegex');
      setBool('#arc-cfg-borrow-host-regex', 'autoBorrowHostStripRegex');
      setBool('#arc-cfg-fallback-strip', 'enableFallbackStrip');
      const customTa = body.querySelector('#arc-cfg-custom-regex');
      if (customTa) {
        draft.customRegexPatterns = String(customTa.value || '')
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
      }
      setBool('#arc-cfg-progress-clocks', 'progressClocksEnabled');
      setBool('#arc-cfg-progress-clocks-reveal', 'progressClocksRevealActive');
      setBool('#arc-cfg-auto-hide', 'autoHideArchivedFloors');
    } else {
      setNum('#arc-cfg-timeout-sec', 'requestTimeoutSec', 10, 3600);
      setNum('#arc-cfg-raw-recall-floors', 'rawFloorRecallMaxFloors', 1, 4);
      setNum('#arc-cfg-raw-recall-chars', 'rawFloorRecallMaxChars', 4000, 40000);
      setVal('#arc-cfg-gate', 'subagentGateMode');
      setNum('#arc-cfg-subagent-turns', 'subagentMaxTurns', 1, 3);
      setNum('#arc-cfg-subagent-unarchived-chars', 'subagentUnarchivedMaxChars', 4000, 200000);
      setBool('#arc-cfg-mvu-gate', 'subagentMvuGate');
      setBool('#arc-cfg-halt-subagent', 'haltOnSubagentError');
      setBool('#arc-cfg-voice-anchors', 'voiceAnchorsEnabled');
      setBool('#arc-cfg-consistency', 'consistencyLinterEnabled');
      setBool('#arc-cfg-anti-slop', 'antiSlopEnabled');
      setBool('#arc-cfg-mask-inner', 'maskRecentInnerBlocks');
      setBool('#arc-cfg-raw-recall', 'rawFloorRecallEnabled');
      setBool('#arc-cfg-auto-check-update', 'autoCheckUpdate');
      setBool('#arc-cfg-auto-install-update', 'autoInstallUpdate');
      setBool('#arc-cfg-debug-llm', 'debugLlmCapture');
    }
  };

  const buildBody = () => `
    <div style="margin-bottom:12px;">
      ${renderSegmentedControl({
        id: 'arc-runtime-seg',
        ariaLabel: '设置分组',
        activeValue: activeSeg,
        dataAttr: 'rtSeg',
        options: [
          { value: 'archive', label: '📝 记账与注入' },
          { value: 'recall', label: '🎯 召回与高级' },
        ],
      })}
    </div>

    ${activeSeg === 'archive' ? `
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>读取记忆模式</span>
          <select class="arc-select" id="arc-cfg-readmode">
            <option value="pure_wide_prefix" ${draft.readMode === 'pure_wide_prefix' ? 'selected' : ''}>模式 1：纯宽前缀（0 查档延迟）</option>
            <option value="hybrid_subagent" ${draft.readMode === 'hybrid_subagent' ? 'selected' : ''}>模式 2：宽前缀 + 查档子代理（推荐）</option>
            <option value="native_main_tools" ${draft.readMode === 'native_main_tools' ? 'selected' : ''}>模式 3：主模型原生工具调用</option>
          </select>
        </label>
        <label class="arc-field">
          <span>静态宽前缀预算档位</span>
          <select class="arc-select" id="arc-cfg-budget">
            <option value="light" ${draft.budgetPreset === 'light' ? 'selected' : ''}>轻量 · 6,000 tokens</option>
            <option value="standard" ${draft.budgetPreset === 'standard' ? 'selected' : ''}>标准 · 18,000 tokens（推荐）</option>
            <option value="deep_sandbox" ${draft.budgetPreset === 'deep_sandbox' ? 'selected' : ''}>深度沙盒 · 45,000 tokens</option>
            <option value="custom" ${draft.budgetPreset === 'custom' ? 'selected' : ''}>自定义预算</option>
          </select>
        </label>
      </div>

      ${draft.budgetPreset === 'custom' ? `
        <label class="arc-field">
          <span>自定义静态预算（tokens）</span>
          <input class="arc-input" type="number" id="arc-cfg-custom-budget" min="2000" max="200000" step="1000" value="${escapeHtml(draft.customBudgetTokens || 18000)}"/>
        </label>
      ` : ''}

      <div class="arc-form-grid-3">
        <label class="arc-field">
          <span>几楼一填</span>
          <input class="arc-input" type="number" id="arc-cfg-archive-every" min="1" max="20" value="${escapeHtml(draft.archiveEveryNFloors || 1)}"/>
        </label>
        <label class="arc-field">
          <span>每几楼反思 (0=手动)</span>
          <input class="arc-input" type="number" id="arc-cfg-reflect-every" min="0" max="50" value="${escapeHtml(draft.reflectorInterval ?? 0)}"/>
        </label>
        <label class="arc-field">
          <span>近期去重窗口楼数</span>
          <input class="arc-input" type="number" id="arc-cfg-recent-window" min="4" max="60" value="${escapeHtml(draft.recentWindow || 12)}"/>
        </label>
      </div>

      <div class="arc-form-grid">
        <label class="arc-field">
          <span>@D1 动态注入角色（兼容缓存优先插件）</span>
          <select class="arc-select" id="arc-cfg-dynamic-role">
            <option value="user" ${draft.dynamicInjectionRole !== 'system' ? 'selected' : ''}>user（推荐 · 兼容双马尾等缓存拓扑）</option>
            <option value="system" ${draft.dynamicInjectionRole === 'system' ? 'selected' : ''}>system（经典系统角色）</option>
          </select>
        </label>
        <label class="arc-field">
          <span>隐藏远楼层时保留最近楼数</span>
          <input class="arc-input" type="number" id="arc-cfg-keep-recent-floors" min="4" max="100" value="${escapeHtml(draft.keepRecentVisibleFloors || 16)}"/>
        </label>
      </div>

      <div class="arc-sheet-list">
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>跳过最新未定稿楼层</strong><small>防玩家刷 Swipe 重摇时反复覆写刚生成的最后一楼</small></div>
          ${renderSwitch({ id: 'arc-cfg-skip-latest', checked: draft.skipLatestFloor !== false, ariaLabel: '跳过最新楼层' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>写档/反思后自动刷新静态快照</strong><small>保持主记忆与刚入账事实同步</small></div>
          ${renderSwitch({ id: 'arc-cfg-auto-refresh-static', checked: draft.autoRefreshStaticPrefix !== false, ariaLabel: '自动刷新静态快照' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>自动隐藏已归档远楼层</strong><small>仅保留最近 N 楼发给主模型，极大节省上下文</small></div>
          ${renderSwitch({ id: 'arc-cfg-auto-hide', checked: Boolean(draft.autoHideArchivedFloors), ariaLabel: '自动隐藏远楼层' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>离线势力进度钟 (Progress Clocks)</strong><small>允许后台推进暗线倒计时，高能群像局推荐</small></div>
          ${renderSwitch({ id: 'arc-cfg-progress-clocks', checked: Boolean(draft.progressClocksEnabled), ariaLabel: '启用进度钟' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>向主模型展示未触发的暗线进度钟名（导演伏笔）</strong><small>默认关闭（彻底防剧透，仅满格触发后展示）；开启后主模型可看到进行中的钟名与进度用于铺垫氛围（仍隐藏满格后果）</small></div>
          ${renderSwitch({ id: 'arc-cfg-progress-clocks-reveal', checked: Boolean(draft.progressClocksRevealActive), ariaLabel: '展示未触发进度钟名' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>写档时按需参考命中世界书</strong><small>帮助补全人物外貌与背景设定</small></div>
          ${renderSwitch({ id: 'arc-cfg-wb-init', checked: Boolean(draft.observerWorldbookInit), ariaLabel: '参考世界书' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>启用酒馆原生正则清洗</strong><small>先执行预设/卡中对 AI 生效的正则</small></div>
          ${renderSwitch({ id: 'arc-cfg-native-regex', checked: draft.useNativeRegex !== false, ariaLabel: '原生正则清洗' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>自动借用预设/卡纯剥离正则</strong><small>已识别 ${controller.getBorrowedHostStripRulesCount?.() ?? 0} 条纯删除/去壳规则（自动跳过 HTML 面板）</small></div>
          ${renderSwitch({ id: 'arc-cfg-borrow-host-regex', checked: draft.autoBorrowHostStripRegex !== false, ariaLabel: '借用预设纯剥离正则' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>启用内置预设剥壳（TRANS-AM / 思考 / MVU / 立绘）</strong><small>内置剥离常见标签壳，若误伤可手动关闭</small></div>
          ${renderSwitch({ id: 'arc-cfg-fallback-strip', checked: draft.enableFallbackStrip !== false, ariaLabel: '内置预设剥壳' })}
        </div>
      </div>

      <div class="arc-card" style="margin-top:10px;padding:10px 12px;">
        <label class="arc-field" style="margin-bottom:6px;">
          <span>🧹 手动自定义剥离规则（每行一条，优先兜底防漏/纠错）</span>
          <textarea class="arc-textarea" id="arc-cfg-custom-regex" rows="3" placeholder="例：\n<my_status>         （删整块标签与内容）\nunwrap:my_prose     （只剥壳保留正文）\n/<foo>[\\s\\S]*?<\\/foo>/gi">${escapeHtml(Array.isArray(draft.customRegexPatterns) ? draft.customRegexPatterns.join('\n') : '')}</textarea>
        </label>
        <div class="arc-muted" style="font-size:11px;margin-bottom:8px;">支持 3 种写法：<code>&lt;标签名&gt;</code> 删整块 · <code>unwrap:标签名</code> 只去壳留正文 · 标准正则 <code>/.../gi</code>（以 <code>#</code> 开头可注释）。</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <button type="button" class="arc-btn" id="arc-regex-clean-ledger-btn">🧹 按当前规则清洗活跃账本</button>
        </div>
        <details style="margin-top:8px;">
          <summary class="arc-muted" style="cursor:pointer;font-size:12px;">🧪 展开多行剥壳效果测试器</summary>
          <div style="margin-top:6px;">
            <textarea class="arc-textarea" id="arc-regex-sample" rows="3" placeholder="粘贴任意带标签的多行正文...">&lt;ta_plan&gt;思考内容&lt;/ta_plan&gt;&#10;&lt;ta_zh&gt;&lt;ta_time&gt;初五午后&lt;/ta_time&gt;&lt;img&gt;苏晚棠:日常&lt;/img&gt;她掀开门帘。&lt;/ta_zh&gt;</textarea>
            <div style="display:flex;gap:8px;margin-top:6px;align-items:center;">
              <button type="button" class="arc-btn primary" id="arc-regex-test-btn">▶️ 运行测试</button>
              <span id="arc-regex-test-tags" class="arc-muted" style="font-size:11px;"></span>
            </div>
            <pre id="arc-regex-preview" class="arc-pre" style="margin-top:6px;max-height:120px;overflow:auto;display:none;"></pre>
          </div>
          <div class="arc-card" style="padding:10px 12px;margin-top:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
            <strong style="font-size:12px;">🧩 正文语义区块分类（折叠块 / 头像 / 时间戳 / 假MVU / 内心独白）</strong>
            <button type="button" class="arc-btn arc-btn-sm" id="arc-scan-blocks-btn">🤖 AI 扫描分类当前正文</button>
          </div>
          <div id="arc-block-rules-list">
            ${(() => {
              const rules = controller.getActiveLedger?.()?.blockRules || [];
              if (rules.length === 0) {
                return '<div class="arc-muted" style="font-size:11px;">暂未识别到自定义折叠块/前端块；点右上角可自动扫描当前聊天并由 AI 分类，之后随时手动纠错。</div>';
              }
              return rules.map(r => `
                <div style="display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;">
                  <span class="arc-kv-chip" style="flex:1;min-width:140px;" title="${escapeHtml(r.sample || '')}"><b>${escapeHtml(r.key)}</b>${r.userLocked ? ' 🔒' : ''}</span>
                  <select class="arc-select" data-block-rule-key="${escapeHtml(r.key)}" style="max-width:210px;padding:4px 6px;font-size:11px;">
                    ${Object.entries(BLOCK_ROLE_LABELS).map(([roleKey, roleLabel]) => `<option value="${roleKey}" ${r.role === roleKey ? 'selected' : ''}>${escapeHtml(roleLabel)}</option>`).join('')}
                  </select>
                  <button type="button" class="arc-icon-btn danger" data-del-block-rule="${escapeHtml(r.key)}" title="删除此区块规则">✕</button>
                </div>
              `).join('');
            })()}
          </div>
        </div>
      </details>
      </div>
    ` : `
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>全局副模型超时（秒，默认 600s）</span>
          <input class="arc-input" type="number" id="arc-cfg-timeout-sec" min="10" max="3600" value="${escapeHtml(draft.requestTimeoutSec || 600)}"/>
        </label>
        <label class="arc-field">
          <span>模式 2 查档触发门控</span>
          <select class="arc-select" id="arc-cfg-gate">
            <option value="auto" ${(draft.subagentGateMode || 'auto') === 'auto' ? 'selected' : ''}>自动门控（日常零延迟，疑难自动查）</option>
            <option value="always" ${draft.subagentGateMode === 'always' ? 'selected' : ''}>每轮必查（最全但略慢）</option>
            <option value="manual" ${draft.subagentGateMode === 'manual' ? 'selected' : ''}>仅手动 / 本地检索不调子代理</option>
          </select>
        </label>
      </div>

      <div class="arc-form-grid-3">
        <label class="arc-field">
          <span>查档最大轮数</span>
          <select class="arc-select" id="arc-cfg-subagent-turns">
            <option value="1" ${Number(draft.subagentMaxTurns) === 1 ? 'selected' : ''}>1 轮直出</option>
            <option value="2" ${(Number(draft.subagentMaxTurns) || 2) === 2 ? 'selected' : ''}>2 轮（推荐）</option>
            <option value="3" ${Number(draft.subagentMaxTurns) === 3 ? 'selected' : ''}>3 轮深搜</option>
          </select>
        </label>
        <label class="arc-field">
          <span>原文回捞楼数 (1~4)</span>
          <input class="arc-input" type="number" id="arc-cfg-raw-recall-floors" min="1" max="4" value="${escapeHtml(draft.rawFloorRecallMaxFloors || 2)}"/>
        </label>
        <label class="arc-field">
          <span>回捞字数上限</span>
          <input class="arc-input" type="number" id="arc-cfg-raw-recall-chars" min="4000" max="40000" step="1000" value="${escapeHtml(draft.rawFloorRecallMaxChars || 18000)}"/>
        </label>
      </div>

      <label class="arc-field">
        <span>查档附带未归档原文上限（字）</span>
        <input class="arc-input" type="number" id="arc-cfg-subagent-unarchived-chars" min="4000" max="200000" step="2000" value="${escapeHtml(draft.subagentUnarchivedMaxChars || 60000)}"/>
      </label>

      <div class="arc-sheet-list">
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>启用远古原文精准回捞</strong><small>仅回捞在场人物知情的历史原文，拒绝剧透</small></div>
          ${renderSwitch({ id: 'arc-cfg-raw-recall', checked: draft.rawFloorRecallEnabled !== false, ariaLabel: '启用原文回捞' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>@D1 角色原声锚点 (Voice Anchors)</strong><small>自动抽取角色代表台词维持文风与口吻稳定</small></div>
          ${renderSwitch({ id: 'arc-cfg-voice-anchors', checked: draft.voiceAnchorsEnabled !== false, ariaLabel: '启用原声锚点' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>@D1 正向节奏防复读 (Anti-Slop)</strong><small>0ms 扫描近 6 楼重复动作/句式，仅注入零原词正向建议（无粉红大象）</small></div>
          ${renderSwitch({ id: 'arc-cfg-anti-slop', checked: draft.antiSlopEnabled !== false, ariaLabel: '启用正向防复读' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>防吃设定一致性校验</strong><small>发消息前本地检测已故/已毁/失踪等冲突提醒</small></div>
          ${renderSwitch({ id: 'arc-cfg-consistency', checked: draft.consistencyLinterEnabled !== false, ariaLabel: '防吃设定校验' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>近楼 inner_only 内心块遮罩（实验性）</strong><small>仅在发给主模型的临时副本中抹除近楼明确标记的 inner_only 内心块（不改原始聊天记录，不留“此处有秘密”提示）。⚠️ 注意：开启后会改变历史上下文，导致官方 KV Cache 缓存省钱失效（多账号轮询反代可放心开）</small></div>
          ${renderSwitch({ id: 'arc-cfg-mask-inner', checked: Boolean(draft.maskRecentInnerBlocks), ariaLabel: '近楼内心块遮罩' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>查档自动参考 MVU 数值变动</strong><small>避免与 MVU 变量体系重复注入</small></div>
          ${renderSwitch({ id: 'arc-cfg-mvu-gate', checked: draft.subagentMvuGate !== false, ariaLabel: 'MVU 门控' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>查档失败时中断主生成</strong><small>默认开启（防止查档失败后主模型盲写；关闭则降级本地检索继续对话）</small></div>
          ${renderSwitch({ id: 'arc-cfg-halt-subagent', checked: draft.haltOnSubagentError !== false, ariaLabel: '查档报错中断' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>启动时自动检查 GitHub 更新</strong><small>发现新版在顶栏与悬浮球提示</small></div>
          ${renderSwitch({ id: 'arc-cfg-auto-check-update', checked: draft.autoCheckUpdate !== false, ariaLabel: '自动检查更新' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>发现更新后自动静默拉取</strong><small>下次刷新页面即生效</small></div>
          ${renderSwitch({ id: 'arc-cfg-auto-install-update', checked: Boolean(draft.autoInstallUpdate), ariaLabel: '自动安装更新' })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info"><strong>调试抓包模式（黑匣子记录副 API 原文）</strong><small>仅排障时开启，导出诊断包时自动脱敏密钥</small></div>
          ${renderSwitch({ id: 'arc-cfg-debug-llm', checked: Boolean(draft.debugLlmCapture), ariaLabel: '调试抓包模式' })}
        </div>
      </div>
    `}
  `;

  return openSheetDialog({
    id: 'arc-runtime-settings-modal',
    title: '⚙️ 运行节拍与召回设置',
    subtitle: '所有参数分类收拢，修改后点右下角保存生效',
    bodyHtml: buildBody(),
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-rt-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-rt-save">💾 保存设置</button>
    `,
    onMount: (sheet) => {
      const bindBody = () => {
        sheet.bodyEl?.querySelectorAll('[data-rt-seg]').forEach(btn => {
          btn.addEventListener('click', () => {
            readVisibleInputs(sheet.bodyEl);
            activeSeg = btn.dataset.rtSeg || 'archive';
            sheet.setBody(buildBody());
            bindBody();
          });
        });
        sheet.bodyEl?.querySelector('#arc-cfg-budget')?.addEventListener('change', () => {
          readVisibleInputs(sheet.bodyEl);
          sheet.setBody(buildBody());
          bindBody();
        });
        sheet.bodyEl?.querySelector('#arc-regex-test-btn')?.addEventListener('click', () => {
          readVisibleInputs(sheet.bodyEl);
          const sample = sheet.bodyEl?.querySelector('#arc-regex-sample')?.value ?? '';
          const out = controller.previewRegexClean?.(sample, {
            autoBorrowHostStripRegex: draft.autoBorrowHostStripRegex !== false,
            enableFallbackStrip: draft.enableFallbackStrip !== false,
            customStripPatterns: Array.isArray(draft.customRegexPatterns) ? draft.customRegexPatterns : [],
          });
          const tagsEl = sheet.bodyEl?.querySelector('#arc-regex-test-tags');
          const preEl = sheet.bodyEl?.querySelector('#arc-regex-preview');
          if (out) {
            if (tagsEl) {
              tagsEl.textContent = out.strippedTags?.length
                ? `命中：${out.strippedTags.join(', ')}`
                : '未命中任何剥离规则';
            }
            if (preEl) {
              preEl.style.display = 'block';
              preEl.textContent = out.text || '(清洗后为空)';
            }
          }
        });
        sheet.bodyEl?.querySelector('#arc-scan-blocks-btn')?.addEventListener('click', async e => {
          const btn = e.currentTarget;
          btn.disabled = true;
          const orig = btn.textContent;
          btn.textContent = '⏳ 扫描分类中...';
          try {
            const res = await controller.scanAndClassifyBlocks?.();
            if (res?.ok) {
              showToast(`✅ 扫描完成：识别 ${res.scannedCount} 类区块，当前生效 ${res.rules.length} 条规则`, 'ok');
              sheet.setBody(buildBody());
              bindBody();
            } else {
              showToast(`⚠️ ${res?.error || '扫描失败'}`, 'warn');
            }
          } catch (err) {
            showToast(`❌ 扫描异常：${err?.message || err}`, 'error');
          } finally {
            btn.disabled = false;
            btn.textContent = orig;
          }
        });
        sheet.bodyEl?.querySelectorAll('[data-block-rule-key]').forEach(sel => {
          sel.addEventListener('change', async () => {
            const key = sel.dataset.blockRuleKey;
            const role = sel.value;
            await controller.updateBlockRule?.(key, role);
            showToast(`🔒 已锁定「${key}」分类`, 'ok');
            sheet.setBody(buildBody());
            bindBody();
          });
        });
        sheet.bodyEl?.querySelectorAll('[data-del-block-rule]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const key = btn.dataset.delBlockRule;
            await controller.deleteBlockRule?.(key);
            showToast(`🗑️ 已删除区块规则「${key}」`, 'info');
            sheet.setBody(buildBody());
            bindBody();
          });
        });
        sheet.bodyEl?.querySelector('#arc-regex-clean-ledger-btn')?.addEventListener('click', async e => {
          readVisibleInputs(sheet.bodyEl);
          const btn = e.currentTarget;
          btn.disabled = true;
          const origLabel = btn.textContent;
          btn.textContent = '⏳ 清洗中...';
          try {
            const res = await controller.cleanActiveLedgerLeakedTags?.({
              autoBorrowHostStripRegex: draft.autoBorrowHostStripRegex !== false,
              enableFallbackStrip: draft.enableFallbackStrip !== false,
              customStripPatterns: Array.isArray(draft.customRegexPatterns) ? draft.customRegexPatterns : [],
            });
            if (res?.ok) {
              showToast(
                res.cleanedFields > 0
                  ? `✅ 已清理 ${res.cleanedFields} 处残留标签（静态快照已重置）`
                  : '✅ 当前账本已很干净，未发现需清理的标签',
                'ok',
              );
              onSaved?.();
            } else {
              showToast(`⚠️ 清洗未执行：${res?.error || '无活跃账本'}`, 'warn');
            }
          } catch (err) {
            showToast(`❌ 清洗失败：${err?.message || err}`, 'error');
          } finally {
            btn.disabled = false;
            btn.textContent = origLabel;
          }
        });
      };
      bindBody();

      sheet.footerEl?.querySelector('#arc-rt-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-rt-save')?.addEventListener('click', () => {
        readVisibleInputs(sheet.bodyEl);
        const timeoutMs = Math.max(10000, (Number(draft.requestTimeoutSec) || 600) * 1000);
        const curS = controller.getSettings();
        controller.updateSettings({
          readMode: draft.readMode,
          budgetPreset: draft.budgetPreset,
          customBudgetTokens: draft.customBudgetTokens,
          archiveEveryNFloors: draft.archiveEveryNFloors,
          reflectorInterval: draft.reflectorInterval,
          recentWindow: draft.recentWindow,
          dynamicInjectionRole: draft.dynamicInjectionRole,
          keepRecentVisibleFloors: draft.keepRecentVisibleFloors,
          skipLatestFloor: draft.skipLatestFloor,
          autoRefreshStaticPrefix: draft.autoRefreshStaticPrefix,
          observerWorldbookInit: draft.observerWorldbookInit,
          useNativeRegex: draft.useNativeRegex,
          autoBorrowHostStripRegex: draft.autoBorrowHostStripRegex,
          enableFallbackStrip: draft.enableFallbackStrip,
          customRegexPatterns: Array.isArray(draft.customRegexPatterns) ? draft.customRegexPatterns : [],
          progressClocksEnabled: draft.progressClocksEnabled,
          progressClocksRevealActive: draft.progressClocksRevealActive,
          autoHideArchivedFloors: draft.autoHideArchivedFloors,
          requestTimeoutSec: draft.requestTimeoutSec,
          rawFloorRecallMaxFloors: draft.rawFloorRecallMaxFloors,
          rawFloorRecallMaxChars: draft.rawFloorRecallMaxChars,
          subagentGateMode: draft.subagentGateMode,
          subagentMaxTurns: draft.subagentMaxTurns,
          subagentUnarchivedMaxChars: draft.subagentUnarchivedMaxChars,
          subagentMvuGate: draft.subagentMvuGate,
          haltOnSubagentError: draft.haltOnSubagentError,
          voiceAnchorsEnabled: draft.voiceAnchorsEnabled,
          consistencyLinterEnabled: draft.consistencyLinterEnabled,
          antiSlopEnabled: draft.antiSlopEnabled,
          maskRecentInnerBlocks: draft.maskRecentInnerBlocks,
          rawFloorRecallEnabled: draft.rawFloorRecallEnabled,
          autoCheckUpdate: draft.autoCheckUpdate,
          autoInstallUpdate: draft.autoInstallUpdate,
          debugLlmCapture: draft.debugLlmCapture,
          apiConfig: { ...curS.apiConfig, timeoutMs },
          observerApiConfig: { ...curS.observerApiConfig, timeoutMs },
          reflectorApiConfig: { ...curS.reflectorApiConfig, timeoutMs },
          epochApiConfig: { ...curS.epochApiConfig, timeoutMs },
          decisionRouterConfig: { ...curS.decisionRouterConfig, timeoutMs },
          embeddingRecallConfig: { ...curS.embeddingRecallConfig, timeoutMs },
          rerankerConfig: { ...curS.rerankerConfig, timeoutMs },
        });
        controller.syncAutoHiddenFloors?.();
        showToast('✅ 运行与召回设置已保存', 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

/* ==================== 2. Prompt Center Modal (10 Prompts) ==================== */

export function openPromptCenterModal({ controller, onSaved = null } = {}) {
  if (!controller) return null;
  let editingKey = null; // null = list view, string = single prompt editor

  const renderContent = (sheet) => {
    const customPrompts = controller.getSettings().customPrompts || {};
    if (!editingKey) {
      sheet.setTitle('📝 提示词中心', `共 ${PROMPT_ITEMS.length} 项系统提示词 · 点击单项专注编辑`);
      const listHtml = `
        <div class="arc-sheet-list">
          ${PROMPT_ITEMS.map((item, idx) => {
            const isCustom = Boolean(String(customPrompts[item.key] || '').trim());
            return `
              <button type="button" class="arc-prompt-list-item" data-open-prompt="${escapeHtml(item.key)}">
                <div class="arc-prompt-list-main">
                  <div class="arc-prompt-list-title">
                    <span class="arc-prompt-num">${idx + 1}</span>
                    <strong>${escapeHtml(item.shortTitle)}</strong>
                    ${renderPill(isCustom ? '已自定义' : '默认', isCustom ? 'warn' : 'muted')}
                  </div>
                  <small>${escapeHtml(item.desc)}</small>
                </div>
                <span class="arc-chevron" aria-hidden="true">›</span>
              </button>
            `;
          }).join('')}
        </div>
      `;
      sheet.setBody(listHtml);
      sheet.setFooter(`
        <button type="button" class="arc-btn danger-ghost" id="arc-prompt-reset-all">↩️ 全部恢复默认</button>
        <div class="arc-spacer"></div>
        <button type="button" class="arc-btn primary" id="arc-prompt-done">完成</button>
      `);

      sheet.bodyEl?.querySelectorAll('[data-open-prompt]').forEach(btn => {
        btn.addEventListener('click', () => {
          editingKey = btn.dataset.openPrompt;
          renderContent(sheet);
        });
      });
      sheet.footerEl?.querySelector('#arc-prompt-reset-all')?.addEventListener('click', () => {
        if (!confirm('确认将全部 10 项系统提示词恢复为内置默认？')) return;
        const cleared = {};
        for (const it of PROMPT_ITEMS) cleared[it.key] = '';
        controller.updateSettings({ customPrompts: cleared });
        showToast('↩️ 已恢复全部默认提示词', 'ok');
        onSaved?.();
        renderContent(sheet);
      });
      sheet.footerEl?.querySelector('#arc-prompt-done')?.addEventListener('click', () => sheet.close('done'));
      return;
    }

    const item = PROMPT_ITEMS.find(p => p.key === editingKey);
    if (!item) {
      editingKey = null;
      renderContent(sheet);
      return;
    }
    const defText = item.getDefault(controller.getSettings());
    const curCustom = String(customPrompts[item.key] || '').trim();
    const shownVal = curCustom || defText;
    const idAttr = item.id ? ` id="${escapeHtml(item.id)}"` : ' id="arc-prompt-editor-ta"';

    sheet.setTitle(`📝 ${item.shortTitle}`, item.desc);
    sheet.setBody(`
      <div class="arc-notice info">留空或与内置默认一致时自动使用默认提示词。修改时请保留 JSON 字段输出要求，以免副模型解析失败。</div>
      <textarea class="arc-textarea arc-mono" rows="14"${idAttr} data-pkey="${escapeHtml(item.key)}">${escapeHtml(shownVal)}</textarea>
    `);
    sheet.setFooter(`
      <button type="button" class="arc-btn" id="arc-prompt-back">← 返回列表</button>
      <button type="button" class="arc-btn" id="arc-prompt-reset-one">↩️ 恢复默认</button>
      <div class="arc-spacer"></div>
      <button type="button" class="arc-btn primary" id="arc-prompt-save-one">💾 保存</button>
    `);

    sheet.footerEl?.querySelector('#arc-prompt-back')?.addEventListener('click', () => {
      editingKey = null;
      renderContent(sheet);
    });
    sheet.footerEl?.querySelector('#arc-prompt-reset-one')?.addEventListener('click', () => {
      const ta = sheet.bodyEl?.querySelector('textarea');
      if (ta) ta.value = defText;
      const next = { ...(controller.getSettings().customPrompts || {}), [item.key]: '' };
      controller.updateSettings({ customPrompts: next });
      showToast(`↩️ 已恢复「${item.shortTitle}」默认提示词`, 'ok');
      onSaved?.();
    });
    sheet.footerEl?.querySelector('#arc-prompt-save-one')?.addEventListener('click', () => {
      const ta = sheet.bodyEl?.querySelector('textarea');
      const val = String(ta?.value || '').trim();
      const saveVal = val === defText.trim() ? '' : val;
      const next = { ...(controller.getSettings().customPrompts || {}), [item.key]: saveVal };
      controller.updateSettings({ customPrompts: next });
      showToast(`✅ 已保存「${item.shortTitle}」`, 'ok');
      onSaved?.();
      editingKey = null;
      renderContent(sheet);
    });
  };

  return openSheetDialog({
    id: 'arc-prompt-center-modal',
    title: '📝 提示词中心',
    wide: true,
    onMount: (sheet) => renderContent(sheet),
  });
}

/* ==================== 3. Theme & Tactile Switch Studio Modal ==================== */

export function openThemeModal({ controller, onThemeChanged = null, onEntriesChanged = null } = {}) {
  if (!controller) return null;

  const buildBody = () => {
    const curId = getCurrentUiThemeId(controller);
    const settings = controller.getSettings();
    const curTheme = UI_THEMES.find(t => t.id === curId) || UI_THEMES[0];

    return `
      <div class="arc-switch-showcase">
        <div class="arc-switch-showcase-info">
          <strong>当前主题质感开关：${escapeHtml(curTheme.switchDesc)}</strong>
          <small>插画配色与微光随所选皮肤自动联动，点右侧试拨体验手感</small>
        </div>
        ${renderSwitch({
          id: 'arc-theme-demo-switch',
          checked: true,
          ariaLabel: '体验当前主题质感开关',
          size: 'lg',
        })}
      </div>

      <div class="arc-theme-grid">
        ${UI_THEMES.map(t => {
          const active = t.id === curId;
          const bannerUrl = resolveUiAssetUrl(t.bannerRel);
          return `
            <button type="button" class="arc-theme-card${active ? ' active' : ''}" data-pick-theme="${escapeHtml(t.id)}" aria-pressed="${active ? 'true' : 'false'}">
              <div class="arc-theme-card-art" style="background-image:url('${escapeHtml(bannerUrl)}');">
                <span class="arc-theme-mode-badge">${escapeHtml(t.mode)}</span>
                ${active ? '<span class="arc-theme-active-check">✓ 当前</span>' : ''}
              </div>
              <div class="arc-theme-card-meta">
                <div class="arc-theme-card-top">
                  <strong>${escapeHtml(t.name)}</strong>
                  <span class="arc-swatches" aria-hidden="true">
                    ${t.swatch.map(c => `<i style="background:${escapeHtml(c)};"></i>`).join('')}
                  </span>
                </div>
                <small>${escapeHtml(t.desc)}</small>
              </div>
            </button>
          `;
        }).join('')}
      </div>

      <div class="arc-section-heading">快捷入口显示</div>
      <div class="arc-sheet-list">
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info">
            <strong>悬浮玉狐球</strong>
            <small>屏幕边缘可拖拽玉狐圆球，单击展开快捷菜单</small>
          </div>
          ${renderSwitch({
            id: 'arc-theme-show-orb',
            checked: settings.showFloatingOrb !== false,
            ariaLabel: '显示悬浮玉狐球',
          })}
        </div>
        <div class="arc-sheet-row">
          <div class="arc-sheet-row-info">
            <strong>魔法棒菜单入口</strong>
            <small>在酒馆输入框旁的扩展菜单（魔法棒）显示狐影笺</small>
          </div>
          ${renderSwitch({
            id: 'arc-theme-show-wand',
            checked: settings.showWandMenuEntry !== false,
            ariaLabel: '在魔法棒菜单显示入口',
          })}
        </div>
      </div>
      <p class="arc-hint-line">提示：悬浮球与魔法棒入口至少保留一个；酒馆扩展面板入口始终常驻。</p>
    `;
  };

  return openSheetDialog({
    id: 'arc-theme-studio-modal',
    title: '🎨 皮肤与开关风格',
    subtitle: '极简净面卡片 + Nano Banana 轻插画横幅与主题微光开关',
    wide: true,
    bodyHtml: buildBody(),
    footerHtml: `<button type="button" class="arc-btn primary" id="arc-theme-done">完成</button>`,
    onMount: (sheet) => {
      const bindBody = () => {
        sheet.bodyEl?.querySelectorAll('[data-pick-theme]').forEach(btn => {
          btn.addEventListener('click', () => {
            const nextId = setUiTheme(controller, btn.dataset.pickTheme);
            sheet.dialog.dataset.arcTheme = nextId;
            onThemeChanged?.(nextId);
            sheet.setBody(buildBody());
            bindBody();
          });
        });

        const handleEntryToggle = (e) => {
          const orbEl = sheet.bodyEl?.querySelector('#arc-theme-show-orb');
          const wandEl = sheet.bodyEl?.querySelector('#arc-theme-show-wand');
          if (orbEl && wandEl && !orbEl.checked && !wandEl.checked) {
            e.target.checked = true;
            showToast('悬浮球与魔法棒入口至少保留一个', 'warn');
            return;
          }
          controller.updateSettings({
            showFloatingOrb: Boolean(orbEl?.checked),
            showWandMenuEntry: Boolean(wandEl?.checked),
          });
          onEntriesChanged?.();
        };
        sheet.bodyEl?.querySelector('#arc-theme-show-orb')?.addEventListener('change', handleEntryToggle);
        sheet.bodyEl?.querySelector('#arc-theme-show-wand')?.addEventListener('change', handleEntryToggle);
      };
      bindBody();
      sheet.footerEl?.querySelector('#arc-theme-done')?.addEventListener('click', () => sheet.close('done'));
    },
  });
}

/* ==================== 4. Trace & Injection Preview Modal ==================== */

export function openTraceModal({ controller, ctx = null, buildId = '' } = {}) {
  if (!controller) return null;
  let activeSeg = 'static'; // 'static' | 'dynamic' | 'diag'

  const renderContent = (sheet) => {
    const settings = controller.getSettings();
    const compiled = controller.getLastCompiledSnapshot?.() || {};
    const traces = controller.getTraceLog?.() || [];
    const diagEvents = controller.getDiagnosticEvents?.(120) || [];

    const segBar = `
      <div style="margin-bottom:12px;">
        ${renderSegmentedControl({
          id: 'arc-trace-seg',
          ariaLabel: '预览维度',
          activeValue: activeSeg,
          dataAttr: 'traceSeg',
          options: [
            { value: 'static', label: '冻结宽前缀', badge: `${compiled.staticTokens || 0}t` },
            { value: 'dynamic', label: `@D${settings.injectionDepth ?? 1} 动态块`, badge: `${compiled.dynamicTokens || 0}t` },
            { value: 'diag', label: '查档与黑匣子', badge: String(diagEvents.length) },
          ],
        })}
      </div>
    `;

    let inner = '';
    if (activeSeg === 'static') {
      inner = `
        <div class="arc-inline-bar">
          <span class="arc-muted">静态预算：<strong>${compiled.staticTokens || 0}</strong> / ${compiled.budgetTokens || 18000} tokens</span>
          <div class="arc-btn-group">
            <button type="button" class="arc-btn" id="arc-trace-refresh-static">🔄 立即重编</button>
            <button type="button" class="arc-btn" id="arc-trace-copy-static">📋 复制</button>
          </div>
        </div>
        <pre class="arc-pre">${escapeHtml(compiled.staticText || '（尚未生成静态宽前缀，点击上方「立即重编」或发送一轮对话后查看）')}</pre>
      `;
    } else if (activeSeg === 'dynamic') {
      inner = `
        <div class="arc-inline-bar">
          <span class="arc-muted">动态注入角色：<strong>${escapeHtml(settings.dynamicInjectionRole || 'user')}</strong> · 深度 @D${settings.injectionDepth ?? 1}</span>
          <button type="button" class="arc-btn" id="arc-trace-copy-dynamic">📋 复制</button>
        </div>
        <pre class="arc-pre">${escapeHtml(compiled.dynamicText || '（暂无最近一次动态注入文本，发送一轮对话后实时捕获）')}</pre>
      `;
    } else {
      inner = `
        <div class="arc-inline-bar">
          <span class="arc-muted">黑匣子事件 <strong>${diagEvents.length}</strong> 条 · 查档轨迹 <strong>${traces.length}</strong> 条（导出自动脱敏 API 密钥）</span>
          <div class="arc-btn-group">
            <button type="button" class="arc-btn primary" id="arc-diag-download">⬇️ 下载诊断包</button>
            <button type="button" class="arc-btn" id="arc-diag-copy">📋 复制诊断 JSON</button>
            <button type="button" class="arc-btn danger-ghost" id="arc-diag-clear">清空</button>
          </div>
        </div>

        <div class="arc-section-heading">近期查档 / 路由轨迹</div>
        ${traces.length === 0
          ? `<div class="arc-empty-card">暂无查档或路由调用记录</div>`
          : `<div class="arc-card-stack">
              ${traces.slice(0, 20).map(tr => `
                <div class="arc-mini-card">
                  <div class="arc-mini-card-head">
                    <strong>${escapeHtml(tr.kind || tr.mode || 'trace')}</strong>
                    ${renderPill(tr.ok === false ? '失败' : `${tr.latencyMs ?? 0}ms`, tr.ok === false ? 'danger' : 'ok')}
                  </div>
                  <div class="arc-mini-card-body">${escapeHtml(tr.summary || tr.message || JSON.stringify(tr).slice(0, 220))}</div>
                </div>
              `).join('')}
            </div>`
        }

        <div class="arc-section-heading" style="margin-top:14px;">黑匣子原始事件（最近 ${Math.min(40, diagEvents.length)} 条）</div>
        <pre class="arc-pre">${escapeHtml(
          diagEvents.slice(-40).reverse().map(ev => `[${ev.t || ev.ts || ''}] ${ev.lvl || 'info'} ${ev.cat || ''}/${ev.ev || ''} ${ev.d ? JSON.stringify(ev.d).slice(0, 180) : ''}`).join('\n') || '（暂无事件）',
        )}</pre>
      `;
    }

    sheet.setBody(segBar + inner);

    sheet.bodyEl?.querySelectorAll('[data-trace-seg]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeSeg = btn.dataset.traceSeg || 'static';
        renderContent(sheet);
      });
    });

    sheet.bodyEl?.querySelector('#arc-trace-refresh-static')?.addEventListener('click', async () => {
      await controller.refreshStaticPrefix?.();
      showToast('✅ 静态快照已刷新', 'ok');
      renderContent(sheet);
    });
    sheet.bodyEl?.querySelector('#arc-trace-copy-static')?.addEventListener('click', async () => {
      const ok = await copyTextToClipboard(compiled.staticText || '');
      showToast(ok ? '✅ 已复制静态宽前缀' : '复制失败', ok ? 'ok' : 'warn');
    });
    sheet.bodyEl?.querySelector('#arc-trace-copy-dynamic')?.addEventListener('click', async () => {
      const ok = await copyTextToClipboard(compiled.dynamicText || '');
      showToast(ok ? '✅ 已复制动态注入块' : '复制失败', ok ? 'ok' : 'warn');
    });
    sheet.bodyEl?.querySelector('#arc-diag-download')?.addEventListener('click', () => {
      const bundle = controller.exportDiagnosticBundle?.({ buildId });
      const res = downloadJsonFile(`foxfolio-diag-${Date.now()}.json`, bundle);
      showToast(res.ok ? `✅ 已下载 ${res.filename} (${res.sizeKb} KB)` : `❌ ${res.error}`, res.ok ? 'ok' : 'error');
    });
    sheet.bodyEl?.querySelector('#arc-diag-copy')?.addEventListener('click', async () => {
      const bundle = controller.exportDiagnosticBundle?.({ buildId });
      const ok = await copyTextToClipboard(JSON.stringify(bundle, null, 2));
      showToast(ok ? '✅ 已复制脱敏诊断包 JSON' : '❌ 复制失败', ok ? 'ok' : 'error');
    });
    sheet.bodyEl?.querySelector('#arc-diag-clear')?.addEventListener('click', () => {
      controller.clearDiagnosticLog?.();
      showToast('已清空黑匣子事件', 'info');
      renderContent(sheet);
    });
  };

  return openSheetDialog({
    id: 'arc-trace-preview-modal',
    title: '🔍 轨迹与注入预览',
    subtitle: '实时审视主模型收到的静态宽前缀、@D1 动态注入与查档日志',
    wide: true,
    fullscreenMobile: true,
    footerHtml: `<button type="button" class="arc-btn primary" id="arc-trace-close">关闭</button>`,
    onMount: (sheet) => {
      renderContent(sheet);
      sheet.footerEl?.querySelector('#arc-trace-close')?.addEventListener('click', () => sheet.close('close'));
    },
  });
}

/* ==================== 5. Maintenance & Danger Zone Modal ==================== */

export function openMaintenanceModal({
  controller,
  buildId = '',
  hardReloadAfterUpdate = null,
  onMutated = null,
} = {}) {
  if (!controller) return null;
  let statusMsg = '';
  let hostCheckText = '';

  const renderContent = (sheet) => {
    const settings = controller.getSettings();
    const status = controller.getRuntimeStatus();
    const pendingCount = status.pendingFloors?.length || 0;
    const hiddenCount = controller.getAutoHiddenFloorCount?.() || 0;

    sheet.setBody(`
      ${statusMsg ? `<div class="arc-notice info">${escapeHtml(statusMsg)}</div>` : ''}

      <div class="arc-section-heading">手动调度与维护</div>
      <div class="arc-action-grid">
        <button type="button" class="arc-btn primary" id="arc-run-backfill" ${status.backfillRunning ? 'disabled' : ''}>▶️ 立即补档 (${pendingCount})</button>
        <button type="button" class="arc-btn" id="arc-toggle-pause">${status.backfillPaused ? '▶️ 恢复补档' : '⏸️ 暂停补档'}</button>
        <button type="button" class="arc-btn" id="arc-run-manual-reflector" ${settings.reflectorEnabled === false ? 'disabled' : ''}>🧠 手动反思</button>
        <button type="button" class="arc-btn" id="arc-manual-epoch-compact">📦 手动压缩篇章</button>
        <button type="button" class="arc-btn" id="arc-maint-refresh-static">🔄 刷新静态快照</button>
        <button type="button" class="arc-btn" id="arc-unhide-all-floors">👁️ 恢复隐藏楼 (${hiddenCount})</button>
      </div>

      <div class="arc-section-heading">数据导出、恢复、体检与更新</div>
      <div class="arc-action-grid">
        <button type="button" class="arc-btn" id="arc-export-ledger-dl">💾 下载全量账本 JSON</button>
        <button type="button" class="arc-btn" id="arc-export-ledger-copy">📋 复制全量账本 JSON</button>
        <button type="button" class="arc-btn" id="arc-import-ledger-btn">📥 导入恢复账本 JSON</button>
        <button type="button" class="arc-btn" id="arc-health-repair-btn">🩺 账本一键体检修复</button>
        <button type="button" class="arc-btn" id="arc-check-update-btn">🔄 检查 / 安装更新</button>
        <button type="button" class="arc-btn" id="arc-run-host-check">🔍 宿主环境自检</button>
      </div>
      <input type="file" id="arc-import-ledger-file" accept=".json,application/json" style="display:none;"/>
      ${hostCheckText ? `<pre class="arc-pre" style="margin-top:8px;">${escapeHtml(hostCheckText)}</pre>` : ''}

      <div class="arc-section-heading arc-danger-heading">⚠️ 危险区：截断回退（从指定楼层截断）</div>
      <div class="arc-danger-box">
        <p class="arc-muted" style="margin:0 0 8px;">从起始楼层起截断该楼及之后的观察、线程与快照（P0 锁定字段和更早楼层安全保留）。仅截断回退，不自动触发补档；如需重填请手动点「立即补档」。</p>
        <div class="arc-input-group">
          <input class="arc-input" type="number" id="arc-refill-floor" min="0" value="0" aria-label="回退起始楼层" style="max-width:110px;"/>
          <button type="button" class="arc-btn danger" id="arc-do-refill">✂️ 截断回退</button>
        </div>
      </div>
    `);

    const setBusyMsg = (msg) => {
      statusMsg = msg;
      renderContent(sheet);
    };

    sheet.bodyEl?.querySelector('#arc-run-backfill')?.addEventListener('click', async () => {
      setBusyMsg('⏳ 正在批量补档...');
      try {
        await controller.runBackfill({ batchSize: 20 });
        const st = controller.getRuntimeStatus();
        statusMsg = `✅ 补档完成，剩余待归档 ${st.pendingFloors?.length || 0} 楼`;
        onMutated?.();
      } catch (err) {
        statusMsg = `❌ 补档失败：${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-toggle-pause')?.addEventListener('click', () => {
      if (controller.getRuntimeStatus().backfillPaused) controller.resumeBackfill();
      else controller.pauseBackfill();
      onMutated?.();
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-run-manual-reflector')?.addEventListener('click', async () => {
      setBusyMsg('⏳ 正在执行周期反思...');
      try {
        const res = await controller.runManualReflector({ onlyTouchedPeers: true });
        statusMsg = res?.error
          ? `❌ ${res.error}`
          : (res?.ran ? `✅ 反思完成（更新关系 ${res.updatedRelations || 0} 条）` : 'ℹ️ 暂无新出场角色需反思');
        onMutated?.();
      } catch (err) {
        statusMsg = `❌ 反思失败：${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-manual-epoch-compact')?.addEventListener('click', async () => {
      setBusyMsg('⏳ 正在执行宏观篇章压缩...');
      try {
        const res = await controller.runManualEpochCompaction();
        statusMsg = res?.error
          ? `❌ ${res.error}`
          : (res?.ran ? `✅ 已生成新篇章 ${res.createdEpochId || ''}` : 'ℹ️ 活跃观察词元未达阈值，暂无需压缩');
        onMutated?.();
      } catch (err) {
        statusMsg = `❌ 压缩失败：${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-maint-refresh-static')?.addEventListener('click', async () => {
      const snap = await controller.refreshStaticPrefix();
      statusMsg = snap ? `✅ 静态快照已刷新（${snap.tokenEstimate ?? 0} tokens）` : '⚠️ 当前无活跃账本';
      onMutated?.();
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-unhide-all-floors')?.addEventListener('click', () => {
      const n = controller.unhideAllAutoHiddenFloors?.() || 0;
      statusMsg = `👁️ 已恢复 ${n} 层由狐影笺自动隐藏的楼层`;
      onMutated?.();
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-export-ledger-dl')?.addEventListener('click', () => {
      const data = controller.exportFullLedger?.({ buildId });
      if (!data) {
        showToast('当前无活跃账本可导出', 'warn');
        return;
      }
      const res = downloadJsonFile(`foxfolio-ledger-${Date.now()}.json`, data);
      showToast(res.ok ? `✅ 已下载 ${res.filename} (${res.sizeKb} KB)` : `❌ ${res.error}`, res.ok ? 'ok' : 'error');
    });

    sheet.bodyEl?.querySelector('#arc-export-ledger-copy')?.addEventListener('click', async () => {
      const data = controller.exportFullLedger?.({ buildId });
      if (!data) {
        showToast('当前无活跃账本可复制', 'warn');
        return;
      }
      const ok = await copyTextToClipboard(JSON.stringify(data, null, 2));
      showToast(ok ? '✅ 已复制全量可读账本 JSON 到剪贴板' : '❌ 复制失败', ok ? 'ok' : 'error');
    });

    sheet.bodyEl?.querySelector('#arc-import-ledger-btn')?.addEventListener('click', () => {
      sheet.bodyEl?.querySelector('#arc-import-ledger-file')?.click();
    });

    sheet.bodyEl?.querySelector('#arc-import-ledger-file')?.addEventListener('change', async (ev) => {
      const file = ev.target?.files?.[0];
      if (!file) return;
      if (!confirm(`确认导入「${file.name}」覆盖当前对话账本？（导入前会自动做健康体检修复）`)) {
        ev.target.value = '';
        return;
      }
      setBusyMsg('⏳ 正在导入并校验账本...');
      try {
        const text = await file.text();
        const res = await controller.importFullLedger?.(text);
        if (res?.ok) {
          statusMsg = `✅ 导入成功：${res.obsCount} 条观察 / ${res.peerCount} 位角色` +
            (res.report?.repairedCount ? `（同时自动修复 ${res.report.repairedCount} 项结构问题）` : '');
          onMutated?.();
        } else {
          statusMsg = `❌ 导入失败：${res?.error || '未知错误'}`;
        }
      } catch (err) {
        statusMsg = `❌ 导入异常：${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-health-repair-btn')?.addEventListener('click', async () => {
      setBusyMsg('⏳ 正在执行账本一键体检修复...');
      try {
        const res = await controller.runLedgerHealthRepair?.();
        if (res?.ok) {
          const rep = res.report || {};
          const count = Number(rep.repairedCount || 0);
          statusMsg = count > 0
            ? `✅ 体检完成并自动修复 ${count} 项问题`
            : '✅ 体检通过，账本结构健康，无需修复';
          const lines = [];
          if (rep.repairs?.length) lines.push('【自动修复项】', ...rep.repairs.map((x) => `- ${x}`));
          if (rep.warnings?.length) lines.push('【提醒项】', ...rep.warnings.map((x) => `- ${x}`));
          hostCheckText = lines.length
            ? lines.join('\n')
            : '【账本健康体检报告】\n0 项异常（观察/关系/心结/篇章/角色索引全部正常）';
          onMutated?.();
        } else {
          statusMsg = `❌ 体检失败：${res?.error || '未知错误'}`;
        }
      } catch (err) {
        statusMsg = `❌ 体检异常：${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-check-update-btn')?.addEventListener('click', async () => {
      setBusyMsg('⏳ 正在检查 GitHub 最新版本...');
      try {
        const info = await controller.checkForPluginUpdate({ force: true });
        if (!info?.ok) {
          statusMsg = `❌ 检查失败：${info?.error || '未知错误'}`;
        } else if (info.hasUpdate) {
          setBusyMsg('⏳ 发现新版本，正在拉取安装...');
          const up = await controller.installPluginUpdate();
          if (up?.ok && up.updated) {
            statusMsg = '✅ 更新完成，即将自动刷新页面...';
            renderContent(sheet);
            if (typeof hardReloadAfterUpdate === 'function') {
              setTimeout(() => { void hardReloadAfterUpdate(); }, 900);
            }
            return;
          }
          statusMsg = up?.ok ? up.message : `❌ ${up?.error || '更新失败'}`;
        } else {
          statusMsg = `✅ 已是最新版${info.currentCommitHash ? ` (${info.currentCommitHash.slice(0, 7)})` : ''} · 构建 ${buildId}`;
        }
      } catch (err) {
        statusMsg = `❌ 检查异常：${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-run-host-check')?.addEventListener('click', async () => {
      try {
        const res = await controller.runHostSelfCheck?.();
        hostCheckText = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
      } catch (err) {
        hostCheckText = `自检异常: ${err?.message || err}`;
      }
      renderContent(sheet);
    });

    sheet.bodyEl?.querySelector('#arc-do-refill')?.addEventListener('click', async () => {
      const floorInput = sheet.bodyEl?.querySelector('#arc-refill-floor');
      const startFloor = Math.max(0, Math.floor(Number(floorInput?.value) || 0));
      if (!confirm(`确认从第 #${startFloor} 楼起截断回退？（更早楼层与 P0 锁定项会保留，不自动补档）`)) return;
      setBusyMsg(`⏳ 正在从第 #${startFloor} 楼截断回退...`);
      try {
        await controller.triggerTruncateRefill(startFloor);
        statusMsg = `✅ 已从第 #${startFloor} 楼截断回退（如需重填请手动点「立即补档」）`;
        onMutated?.();
      } catch (err) {
        statusMsg = `❌ 截断回退失败：${err?.message || err}`;
      }
      renderContent(sheet);
    });
  };

  return openSheetDialog({
    id: 'arc-maintenance-modal',
    title: '🛠️ 手动维护与危险区',
    subtitle: '补档调度、全量账本导出导入、体检修复与截断回退',
    footerHtml: `<button type="button" class="arc-btn primary" id="arc-maint-close">完成</button>`,
    onMount: (sheet) => {
      renderContent(sheet);
      sheet.footerEl?.querySelector('#arc-maint-close')?.addEventListener('click', () => sheet.close('close'));
    },
  });
}
