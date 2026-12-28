/**
 * FoxFolio 7-Slot API Configuration Modals
 * Replaces the old multi-tab accordion drawer with clean, focused Bottom Sheet / Modal dialogs.
 * Pure Vanilla ES Module (Node-safe for metadata helpers).
 */

import { escapeHtml } from './themes.js';
import {
  openSheetDialog,
  renderSwitch,
  renderPill,
  renderSegmentedControl,
  showToast,
} from './dialog-kit.js';
import { DEFAULT_RERANKER_CONFIG } from '../reranker.js';

export const API_SLOT_DEFS = Object.freeze([
  Object.freeze({
    id: 'main',
    icon: '🔎',
    title: '主副 API（查档 · 建表）',
    subtitle: '基础模型槽（必填），默认同时供查档、写档与 AI 建表复用',
    hasToggle: false,
    canInherit: false,
    testSlotKey: 'read',
  }),
  Object.freeze({
    id: 'observer',
    icon: '✍️',
    title: '写档观察员 (Observer)',
    subtitle: '后台自动抽取事实、人物、关系、伏笔与填表',
    hasToggle: true,
    toggleId: 'arc-auto-archive-enabled',
    toggleSettingKey: 'autoArchiveEnabled',
    canInherit: true,
    inheritLabel: '复用主副 API',
    testSlotKey: 'observer',
  }),
  Object.freeze({
    id: 'reflector',
    icon: '🧠',
    title: '周期反思 (Reflector)',
    subtitle: '100% 物理反全知，按角色视角复盘心境、态度与心结',
    hasToggle: true,
    toggleId: 'arc-reflector-enabled',
    toggleSettingKey: 'reflectorEnabled',
    canInherit: true,
    inheritLabel: '复用写档模型',
    testSlotKey: 'reflector',
  }),
  Object.freeze({
    id: 'epoch',
    icon: '📦',
    title: '宏观篇章压缩 (Epoch)',
    subtitle: '长局将早期观察折叠为阶段卷宗，避免上下文溢出',
    hasToggle: true,
    toggleId: 'arc-epoch-enabled',
    toggleSettingKey: 'epochCompactionEnabled',
    canInherit: true,
    inheritLabel: '复用上层模型',
    testSlotKey: 'epoch',
  }),
  Object.freeze({
    id: 'decision',
    icon: '⚡',
    title: '快速决策路由 (槽 2)',
    subtitle: '可选轻量模型：判断深度查档、审校叙事框架与防串台',
    hasToggle: true,
    toggleId: 'arc-dr-enabled',
    canInherit: false,
    testSlotKey: 'decision_router',
  }),
  Object.freeze({
    id: 'embedding',
    icon: '🧲',
    title: 'Embedding 向量召回 (槽 3)',
    subtitle: '可选语义向量检索，与本地 BM25 进行 RRF 混合融合',
    hasToggle: true,
    toggleId: 'arc-emb-enabled',
    canInherit: false,
    testSlotKey: 'embedding_recall',
  }),
  Object.freeze({
    id: 'reranker',
    icon: '🎯',
    title: 'Cross-Encoder 精排 (槽 4)',
    subtitle: '可选精排模型（如 BGE-Reranker），压轴重排召回候选',
    hasToggle: true,
    toggleId: 'arc-rr-enabled',
    canInherit: false,
    testSlotKey: 'reranker',
  }),
]);

function hasDirectCredentials(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (cfg.channel === 'profile') {
    return Boolean(String(cfg.profileId || '').trim());
  }
  return Boolean(String(cfg.baseUrl || '').trim() && String(cfg.apiKey || '').trim());
}

export function isSlotConfigured(slotId, settings = {}) {
  const s = settings || {};
  switch (slotId) {
    case 'main':
      return hasDirectCredentials(s.apiConfig);
    case 'observer':
      return s.observerApiConfig?.useSameAsMain !== false
        ? hasDirectCredentials(s.apiConfig)
        : hasDirectCredentials(s.observerApiConfig);
    case 'reflector':
      return s.reflectorApiConfig?.useSameAsObserver !== false
        ? isSlotConfigured('observer', s)
        : hasDirectCredentials(s.reflectorApiConfig);
    case 'epoch':
      return s.epochApiConfig?.useSameAsReflector !== false
        ? isSlotConfigured(s.reflectorEnabled === false ? 'observer' : 'reflector', s)
        : hasDirectCredentials(s.epochApiConfig);
    case 'decision':
      return hasDirectCredentials(s.decisionRouterConfig);
    case 'embedding':
      return hasDirectCredentials(s.embeddingRecallConfig);
    case 'reranker':
      return hasDirectCredentials(s.rerankerConfig);
    default:
      return false;
  }
}

export function getSlotStatusMeta(slotId, settings = {}) {
  const s = settings || {};
  const mainModel = s.apiConfig?.channel === 'profile'
    ? (s.apiConfig?.profileId || '未选预设')
    : (s.apiConfig?.model || '未填模型');

  if (slotId === 'main') {
    const ready = isSlotConfigured('main', s);
    const modeTag = s.readMode === 'pure_wide_prefix'
      ? '模式1·纯宽前缀'
      : (s.readMode === 'native_main_tools' ? '模式3·原生工具' : '模式2·查档子代理');
    return {
      enabled: true,
      ready,
      badgeText: ready ? '已就绪' : '待配置',
      badgeTone: ready ? 'ok' : 'warn',
      detailText: ready ? `${modeTag} · ${mainModel}` : '请点击配置填入接口地址与密钥',
    };
  }

  if (slotId === 'observer') {
    const enabled = s.autoArchiveEnabled !== false;
    const inherit = s.observerApiConfig?.useSameAsMain !== false;
    const ready = isSlotConfigured('observer', s);
    const modelStr = inherit
      ? `复用主槽 (${mainModel})`
      : `${s.observerApiConfig?.model || '未填模型'}${s.observerApiConfig?.stream ? ' · SSE' : ''}`;
    return {
      enabled,
      ready,
      badgeText: !enabled ? '仅手动' : (inherit ? '复用主槽' : '独立模型'),
      badgeTone: !enabled ? 'muted' : (ready ? 'ok' : 'warn'),
      detailText: enabled ? `自动记账开 · ${modelStr}` : `自动记账已关 · ${modelStr}`,
    };
  }

  if (slotId === 'reflector') {
    const enabled = s.reflectorEnabled !== false;
    const inherit = s.reflectorApiConfig?.useSameAsObserver !== false;
    const ready = isSlotConfigured('reflector', s);
    const billingLabel = s.reflectorBillingMode === 'request' ? '按次模式' : '按量模式';
    const modelStr = inherit ? '复用写档' : (s.reflectorApiConfig?.model || '独立模型');
    return {
      enabled,
      ready,
      badgeText: !enabled ? '已关闭' : (inherit ? '复用写档' : '独立模型'),
      badgeTone: !enabled ? 'muted' : (ready ? 'ok' : 'warn'),
      detailText: enabled ? `${billingLabel} · ${modelStr}` : '已关闭（0 次反思调用）',
    };
  }

  if (slotId === 'epoch') {
    const enabled = s.epochCompactionEnabled !== false;
    const inherit = s.epochApiConfig?.useSameAsReflector !== false;
    const ready = isSlotConfigured('epoch', s);
    const modelStr = inherit ? '复用上层' : (s.epochApiConfig?.model || '独立模型');
    return {
      enabled,
      ready,
      badgeText: !enabled ? '已关闭' : (inherit ? '复用上层' : '独立模型'),
      badgeTone: !enabled ? 'muted' : (ready ? 'ok' : 'warn'),
      detailText: enabled ? `长局自动折叠 · ${modelStr}` : '已关闭（仅保留原始观察）',
    };
  }

  if (slotId === 'decision') {
    const cfg = s.decisionRouterConfig || {};
    const enabled = Boolean(cfg.enabled);
    const ready = hasDirectCredentials(cfg);
    return {
      enabled,
      ready,
      badgeText: enabled ? (ready ? '已开启' : '缺密钥') : '未启用',
      badgeTone: enabled ? (ready ? 'ok' : 'warn') : 'muted',
      detailText: enabled ? `${cfg.model || '未填模型'} · ${cfg.provider || 'auto'}` : (ready ? `已配置 (${cfg.model || '待选'}) · 点击右侧开启` : '可选 · 开启后协助查档门控与框架审校'),
    };
  }

  if (slotId === 'embedding') {
    const cfg = s.embeddingRecallConfig || {};
    const enabled = Boolean(cfg.enabled);
    const ready = hasDirectCredentials(cfg);
    return {
      enabled,
      ready,
      badgeText: enabled ? (ready ? '已开启' : '缺密钥') : '未启用',
      badgeTone: enabled ? (ready ? 'ok' : 'warn') : 'muted',
      detailText: enabled ? `${cfg.model || '未填模型'} · ${cfg.provider || 'gemini'}` : (ready ? `已配置 (${cfg.model || '待选'}) · 点击右侧开启` : '可选 · 开启后启用向量 + BM25 混合召回'),
    };
  }

  if (slotId === 'reranker') {
    const cfg = s.rerankerConfig || {};
    const enabled = Boolean(cfg.enabled);
    const ready = hasDirectCredentials(cfg);
    return {
      enabled,
      ready,
      badgeText: enabled ? (ready ? '已开启' : '缺密钥') : '未启用',
      badgeTone: enabled ? (ready ? 'ok' : 'warn') : 'muted',
      detailText: enabled ? `${cfg.model || DEFAULT_RERANKER_CONFIG.model}` : (ready ? `已配置 (${cfg.model || DEFAULT_RERANKER_CONFIG.model})` : '可选 · Cross-Encoder 精排，提升长局召回精度'),
    };
  }

  return { enabled: false, ready: false, badgeText: '未知', badgeTone: 'muted', detailText: '' };
}

const fetchedModelsCache = {
  main: [],
  observer: [],
  reflector: [],
  epoch: [],
  decision: [],
  embedding: [],
  reranker: [],
};

export function openApiSlotModal({
  slotId,
  controller,
  ctx = null,
  promptNotice = '',
  autoEnableOnSave = false,
  onSaved = null,
} = {}) {
  const def = API_SLOT_DEFS.find(d => d.id === slotId);
  if (!def || !controller) return null;

  const settings = controller.getSettings();
  let draftEnabled = getSlotStatusMeta(slotId, settings).enabled || Boolean(autoEnableOnSave);
  let draftChannel = settings.apiConfig?.channel || 'direct';
  let draftInherit = slotId === 'observer'
    ? settings.observerApiConfig?.useSameAsMain !== false
    : slotId === 'reflector'
      ? settings.reflectorApiConfig?.useSameAsObserver !== false
      : slotId === 'epoch'
        ? settings.epochApiConfig?.useSameAsReflector !== false
        : false;
  let showKeyPlain = false;
  let statusMsg = '';
  let selectedPresetId = '';
  let presetNameDraft = '';

  const getInitialValues = () => {
    const s = controller.getSettings();
    if (slotId === 'main') {
      return {
        baseUrl: s.apiConfig?.baseUrl || '',
        apiKey: s.apiConfig?.apiKey || '',
        model: s.apiConfig?.model || '',
        profileId: s.apiConfig?.profileId || '',
      };
    }
    if (slotId === 'observer') {
      return {
        baseUrl: s.observerApiConfig?.baseUrl || '',
        apiKey: s.observerApiConfig?.apiKey || '',
        model: s.observerApiConfig?.model || '',
        stream: Boolean(s.observerApiConfig?.stream),
      };
    }
    if (slotId === 'reflector') {
      return {
        baseUrl: s.reflectorApiConfig?.baseUrl || '',
        apiKey: s.reflectorApiConfig?.apiKey || '',
        model: s.reflectorApiConfig?.model || '',
        billingMode: s.reflectorBillingMode || 'token',
        triggerMode: s.reflectorTriggerMode || 'interval',
      };
    }
    if (slotId === 'epoch') {
      return {
        baseUrl: s.epochApiConfig?.baseUrl || '',
        apiKey: s.epochApiConfig?.apiKey || '',
        model: s.epochApiConfig?.model || '',
      };
    }
    if (slotId === 'decision') {
      return {
        baseUrl: s.decisionRouterConfig?.baseUrl || '',
        apiKey: s.decisionRouterConfig?.apiKey || '',
        model: s.decisionRouterConfig?.model || '',
        provider: s.decisionRouterConfig?.provider || 'auto',
        strictHaltOnError: Boolean(s.decisionRouterConfig?.strictHaltOnError),
        sendFloorTextInAudit: Boolean(s.decisionRouterConfig?.sendFloorTextInAudit),
      };
    }
    if (slotId === 'embedding') {
      return {
        baseUrl: s.embeddingRecallConfig?.baseUrl || '',
        apiKey: s.embeddingRecallConfig?.apiKey || '',
        model: s.embeddingRecallConfig?.model || '',
        provider: s.embeddingRecallConfig?.provider || 'gemini',
        strictHaltOnError: Boolean(s.embeddingRecallConfig?.strictHaltOnError),
      };
    }
    return {
      baseUrl: s.rerankerConfig?.baseUrl || '',
      apiKey: s.rerankerConfig?.apiKey || '',
      model: s.rerankerConfig?.model || DEFAULT_RERANKER_CONFIG.model,
      strictHaltOnError: Boolean(s.rerankerConfig?.strictHaltOnError),
    };
  };

  let formVals = getInitialValues();

  const buildBodyHtml = () => {
    const models = fetchedModelsCache[slotId] || [];
    const profiles = ctx?.extensionSettings?.connectionManager?.profiles || [];
    const providerId = slotId === 'decision'
      ? 'arc-dr-provider'
      : (slotId === 'embedding' ? 'arc-emb-provider' : '');

    const showCredentialsForm = !def.canInherit || !draftInherit;
    const isProfileChannel = slotId === 'main' && draftChannel === 'profile';

    return `
      ${promptNotice ? `<div class="arc-notice warn">${escapeHtml(promptNotice)}</div>` : ''}

      ${def.hasToggle ? `
        <div class="arc-sheet-row arc-sheet-highlight">
          <div class="arc-sheet-row-info">
            <strong>启用「${escapeHtml(def.title)}」</strong>
            <small>${escapeHtml(def.subtitle)}</small>
          </div>
          ${renderSwitch({
            id: 'arc-slot-modal-enabled',
            checked: draftEnabled,
            ariaLabel: `启用 ${def.title}`,
            size: 'lg',
          })}
        </div>
      ` : ''}

      ${def.canInherit ? `
        <div class="arc-field-block">
          <div class="arc-field-label">模型来源</div>
          ${renderSegmentedControl({
            id: 'arc-slot-source-seg',
            ariaLabel: `${def.title} 模型来源`,
            activeValue: draftInherit ? 'inherit' : 'custom',
            dataAttr: 'slotSource',
            options: [
              { value: 'inherit', label: `🔗 ${def.inheritLabel}（推荐）` },
              { value: 'custom', label: '🎛️ 单独配置密钥与模型' },
            ],
          })}
        </div>
      ` : ''}

      ${slotId === 'reflector' ? `
        <div class="arc-form-grid">
          <label class="arc-field">
            <span>计费优化模式（100% 物理反全知 · 无人数上限）</span>
            <select class="arc-select" id="arc-slot-refl-billing">
              <option value="token" ${formVals.billingMode !== 'request' ? 'selected' : ''}>按量模式（Token 优先 · 极限瘦身 · 阈值 1.2）</option>
              <option value="request" ${formVals.billingMode === 'request' ? 'selected' : ''}>按次模式（次数优先 · 攒批深吃 · 阈值 2.4）</option>
            </select>
          </label>
          <label class="arc-field">
            <span>自动触发方式</span>
            <select class="arc-select" id="arc-slot-refl-trigger">
              <option value="interval" ${formVals.triggerMode !== 'salience' ? 'selected' : ''}>固定楼层间隔（0 = 仅手动反思）</option>
              <option value="salience" ${formVals.triggerMode === 'salience' ? 'selected' : ''}>显著度事件驱动（平淡期 0 次，大事自动触发）</option>
            </select>
          </label>
        </div>
      ` : ''}

      ${def.canInherit && draftInherit ? `
        <div class="arc-inherit-box">
          当前已自动继承上层模型配置，无需重复填写接口地址与密钥。如需独立指定更快/更强模型，点上方「单独配置」即可。
        </div>
      ` : ''}

      ${showCredentialsForm ? `
        ${(() => {
          const presets = controller.getApiPresets?.() || [];
          return `
            <div class="arc-card" style="padding:10px 12px;margin-bottom:10px;">
              <div style="font-size:12px;font-weight:600;margin-bottom:6px;">📑 API 方案（跨槽通用 · 一键保存/切换）</div>
              <div class="arc-input-group" style="margin-bottom:6px;">
                <select class="arc-select" id="arc-slot-preset-select" aria-label="选择已保存 API 方案">
                  <option value="">-- 选择已保存方案切换（共 ${presets.length} 个）--</option>
                  ${presets.map(p => `<option value="${escapeHtml(p.id)}" ${selectedPresetId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}${p.model ? ` · ${escapeHtml(p.model)}` : (p.profileId ? ` · ${escapeHtml(p.profileId)}` : '')}</option>`).join('')}
                </select>
                <button type="button" class="arc-btn danger" id="arc-slot-preset-del" ${selectedPresetId ? '' : 'disabled'} title="删除当前选中的方案">🗑️</button>
              </div>
              <div class="arc-input-group">
                <input class="arc-input" id="arc-slot-preset-name" placeholder="输入方案名（如 DeepSeek / Gemini-Flash）" value="${escapeHtml(presetNameDraft)}"/>
                <button type="button" class="arc-btn" id="arc-slot-preset-save">💾 存为方案</button>
              </div>
            </div>
          `;
        })()}

        ${slotId === 'main' ? `
          <label class="arc-field">
            <span>连接通道</span>
            <select class="arc-select" id="arc-slot-channel">
              <option value="direct" ${draftChannel === 'direct' ? 'selected' : ''}>独立 OpenAI 兼容直连</option>
              <option value="profile" ${draftChannel === 'profile' ? 'selected' : ''}>复用酒馆 Connection Profile（免跨域推荐）</option>
            </select>
          </label>
        ` : ''}

        ${providerId ? `
          <label class="arc-field">
            <span>接口协议</span>
            <select class="arc-select" id="${providerId}">
              <option value="auto" ${formVals.provider === 'auto' ? 'selected' : ''}>自动识别 (Auto)</option>
              <option value="gemini" ${formVals.provider === 'gemini' ? 'selected' : ''}>Google Gemini 原生协议</option>
              <option value="openai" ${formVals.provider === 'openai' ? 'selected' : ''}>OpenAI 兼容协议</option>
            </select>
          </label>
        ` : ''}

        ${isProfileChannel ? `
          <label class="arc-field">
            <span>酒馆 Connection Profile ID</span>
            <input class="arc-input" id="arc-slot-profile-id" list="arc-slot-profile-list" placeholder="选择或输入酒馆连接预设 ID" value="${escapeHtml(formVals.profileId)}"/>
            <datalist id="arc-slot-profile-list">
              ${profiles.map(p => `<option value="${escapeHtml(p.id || p.name || '')}">${escapeHtml(p.name || p.id || '')}</option>`).join('')}
            </datalist>
          </label>
        ` : `
          <label class="arc-field">
            <span>接口地址（Base URL）</span>
            <input class="arc-input" type="url" inputmode="url" id="arc-slot-url" placeholder="${slotId === 'reranker' ? '如 https://api.siliconflow.cn/v1' : '如 https://api.example.com/v1'}" value="${escapeHtml(formVals.baseUrl)}"/>
          </label>

          <label class="arc-field">
            <span>API 密钥（API Key）</span>
            <div class="arc-input-group">
              <input class="arc-input" type="${showKeyPlain ? 'text' : 'password'}" autocomplete="new-password" id="arc-slot-key" placeholder="sk-..."/>
              <button type="button" class="arc-btn arc-btn-ghost" id="arc-slot-toggle-key" aria-label="${showKeyPlain ? '隐藏密钥' : '显示密钥'}" title="${showKeyPlain ? '隐藏密钥' : '显示密钥'}">${showKeyPlain ? '🙈' : '👁️'}</button>
            </div>
          </label>

          <label class="arc-field">
            <span>模型名称（Model）</span>
            <div class="arc-input-group">
              <input class="arc-input" id="arc-slot-model" list="arc-slot-models-dl" placeholder="${slotId === 'reranker' ? 'BAAI/bge-reranker-v2-m3' : '如 gemini-2.5-flash / gpt-4o-mini'}" value="${escapeHtml(formVals.model)}"/>
              <button type="button" class="arc-btn" id="arc-slot-fetch-models">📥 拉取</button>
            </div>
            <datalist id="arc-slot-models-dl">
              ${models.map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
            </datalist>
          </label>

          ${models.length > 0 ? `
            <label class="arc-field">
              <span>快速从已拉取列表选择（共 ${models.length} 个）</span>
              <select class="arc-select" id="arc-slot-model-pick">
                <option value="">-- 点击快速填入模型名 --</option>
                ${models.map(m => `<option value="${escapeHtml(m)}" ${formVals.model === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
              </select>
            </label>
          ` : ''}
        `}

        ${slotId === 'observer' ? `
          <div class="arc-sheet-row">
            <div class="arc-sheet-row-info">
              <strong>流式传输 SSE</strong>
              <small>防部分中转 100s~120s 网关超时断连</small>
            </div>
            ${renderSwitch({
              id: 'arc-slot-obs-stream',
              checked: Boolean(formVals.stream),
              ariaLabel: '启用写档流式传输 SSE',
            })}
          </div>
        ` : ''}

        ${['decision', 'embedding', 'reranker'].includes(slotId) ? `
          <div class="arc-sheet-row">
            <div class="arc-sheet-row-info">
              <strong>严格报错中断</strong>
              <small>调用失败时弹窗中断，而非静默降级为本地算法</small>
            </div>
            ${renderSwitch({
              id: 'arc-slot-strict',
              checked: Boolean(formVals.strictHaltOnError),
              ariaLabel: '严格报错中断',
            })}
          </div>
        ` : ''}

        ${slotId === 'embedding' ? (() => {
          const activeLedger = controller.getActiveLedger?.();
          const embStore = activeLedger?.embeddingIndex && typeof activeLedger.embeddingIndex === 'object'
            ? activeLedger.embeddingIndex
            : {};
          const vecCount = Object.keys(embStore).filter(k => k !== '_meta').length;
          const meta = embStore._meta;
          const metaDesc = meta?.model
            ? `${meta.model}${meta.dim ? ` · ${meta.dim}维` : ''}`
            : (vecCount > 0 ? '旧版未标记模型（下次归档将自动重建）' : '尚未建立向量缓存');
          return `
            <div class="arc-sheet-row">
              <div class="arc-sheet-row-info">
                <strong>本卡向量缓存（${vecCount} 条）</strong>
                <small>${escapeHtml(metaDesc)}</small>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                <button type="button" class="arc-btn arc-btn-sm" id="arc-slot-rebuild-emb-btn">⚡ 提取向量</button>
                <button type="button" class="arc-btn arc-btn-sm danger-ghost" id="arc-slot-clear-emb-btn" ${vecCount === 0 ? 'disabled' : ''}>🧹 清空向量</button>
              </div>
            </div>
          `;
        })() : ''}

        ${slotId === 'decision' ? `
          <div class="arc-sheet-row">
            <div class="arc-sheet-row-info">
              <strong>审核时附带原始楼层正文</strong>
              <small>默认关闭以防部分审查严格的模型误拒，按需开启</small>
            </div>
            ${renderSwitch({
              id: 'arc-slot-dr-floor-text',
              checked: Boolean(formVals.sendFloorTextInAudit),
              ariaLabel: '审核时附带原始楼层正文',
            })}
          </div>
        ` : ''}
      ` : ''}

      <div id="arc-slot-status" class="arc-slot-status ${statusMsg ? '' : 'is-empty'}">${escapeHtml(statusMsg)}</div>
    `;
  };

  const readCurrentInputs = (bodyEl) => {
    if (!bodyEl) return;
    const enEl = bodyEl.querySelector('#arc-slot-modal-enabled');
    if (enEl) draftEnabled = Boolean(enEl.checked);
    const chEl = bodyEl.querySelector('#arc-slot-channel');
    if (chEl) draftChannel = chEl.value || 'direct';
    const urlEl = bodyEl.querySelector('#arc-slot-url');
    if (urlEl) formVals.baseUrl = urlEl.value.trim();
    const keyEl = bodyEl.querySelector('#arc-slot-key');
    if (keyEl) formVals.apiKey = keyEl.value.trim();
    const modelEl = bodyEl.querySelector('#arc-slot-model');
    if (modelEl) formVals.model = modelEl.value.trim();
    const profEl = bodyEl.querySelector('#arc-slot-profile-id');
    if (profEl) formVals.profileId = profEl.value.trim();
    const streamEl = bodyEl.querySelector('#arc-slot-obs-stream');
    if (streamEl) formVals.stream = Boolean(streamEl.checked);
    const billEl = bodyEl.querySelector('#arc-slot-refl-billing');
    if (billEl) formVals.billingMode = billEl.value || 'token';
    const trigEl = bodyEl.querySelector('#arc-slot-refl-trigger');
    if (trigEl) formVals.triggerMode = trigEl.value || 'interval';
    const provEl = bodyEl.querySelector('#arc-dr-provider, #arc-emb-provider');
    if (provEl) formVals.provider = provEl.value || 'auto';
    const strictEl = bodyEl.querySelector('#arc-slot-strict');
    if (strictEl) formVals.strictHaltOnError = Boolean(strictEl.checked);
    const floorTextEl = bodyEl.querySelector('#arc-slot-dr-floor-text');
    if (floorTextEl) formVals.sendFloorTextInAudit = Boolean(floorTextEl.checked);
    const pNameEl = bodyEl.querySelector('#arc-slot-preset-name');
    if (pNameEl) presetNameDraft = pNameEl.value.trim();
  };

  const buildPatch = ({ forProbeOnly = false } = {}) => {
    const prev = controller.getSettings();
    const safeOptionalEnabled = (prevEnabled) => {
      if (!forProbeOnly) return draftEnabled;
      return Boolean(formVals.baseUrl) ? true : prevEnabled;
    };
    if (slotId === 'main') {
      return {
        apiConfig: {
          ...prev.apiConfig,
          channel: draftChannel,
          baseUrl: formVals.baseUrl,
          apiKey: formVals.apiKey,
          model: formVals.model,
          profileId: formVals.profileId,
        },
      };
    }
    if (slotId === 'observer') {
      return {
        autoArchiveEnabled: forProbeOnly ? (prev.autoArchiveEnabled !== false) : draftEnabled,
        observerApiConfig: {
          ...prev.observerApiConfig,
          useSameAsMain: draftInherit,
          baseUrl: formVals.baseUrl,
          apiKey: formVals.apiKey,
          model: formVals.model,
          stream: Boolean(formVals.stream),
        },
      };
    }
    if (slotId === 'reflector') {
      return {
        reflectorEnabled: forProbeOnly ? (prev.reflectorEnabled !== false) : draftEnabled,
        reflectorBillingMode: formVals.billingMode,
        reflectorTriggerMode: formVals.triggerMode,
        reflectorApiConfig: {
          ...prev.reflectorApiConfig,
          useSameAsObserver: draftInherit,
          baseUrl: formVals.baseUrl,
          apiKey: formVals.apiKey,
          model: formVals.model,
        },
      };
    }
    if (slotId === 'epoch') {
      return {
        epochCompactionEnabled: forProbeOnly ? (prev.epochCompactionEnabled !== false) : draftEnabled,
        epochApiConfig: {
          ...prev.epochApiConfig,
          useSameAsReflector: draftInherit,
          baseUrl: formVals.baseUrl,
          apiKey: formVals.apiKey,
          model: formVals.model,
        },
      };
    }
    if (slotId === 'decision') {
      return {
        decisionRouterConfig: {
          ...prev.decisionRouterConfig,
          enabled: safeOptionalEnabled(Boolean(prev.decisionRouterConfig?.enabled)),
          provider: formVals.provider || 'auto',
          baseUrl: formVals.baseUrl,
          apiKey: formVals.apiKey,
          model: formVals.model,
          dimensions: null,
          strictHaltOnError: Boolean(formVals.strictHaltOnError),
          sendFloorTextInAudit: Boolean(formVals.sendFloorTextInAudit),
        },
      };
    }
    if (slotId === 'embedding') {
      return {
        embeddingRecallConfig: {
          ...prev.embeddingRecallConfig,
          enabled: safeOptionalEnabled(Boolean(prev.embeddingRecallConfig?.enabled)),
          provider: formVals.provider || 'gemini',
          baseUrl: formVals.baseUrl,
          apiKey: formVals.apiKey,
          model: formVals.model,
          dimensions: null,
          strictHaltOnError: Boolean(formVals.strictHaltOnError),
        },
      };
    }
    return {
      rerankerConfig: {
        ...prev.rerankerConfig,
        enabled: safeOptionalEnabled(Boolean(prev.rerankerConfig?.enabled)),
        baseUrl: formVals.baseUrl,
        apiKey: formVals.apiKey,
        model: formVals.model || DEFAULT_RERANKER_CONFIG.model,
        strictHaltOnError: Boolean(formVals.strictHaltOnError),
      },
    };
  };

  const footerHtml = `
    <button type="button" class="arc-btn" id="arc-slot-test-btn">🧪 测试连接</button>
    <div class="arc-spacer"></div>
    <button type="button" class="arc-btn arc-btn-ghost" id="arc-slot-cancel-btn">取消</button>
    <button type="button" class="arc-btn primary" id="arc-slot-save-btn">💾 保存配置</button>
  `;

  return openSheetDialog({
    id: `arc-api-slot-modal-${slotId}`,
    title: `${def.icon} ${def.title}`,
    subtitle: def.subtitle,
    bodyHtml: buildBodyHtml(),
    footerHtml,
    onMount: (sheet) => {
      const snapshotLiveSlotSettings = () => {
        const s = controller.getSettings();
        const clone = (o) => (o && typeof o === 'object' ? JSON.parse(JSON.stringify(o)) : {});
        if (slotId === 'main') return { apiConfig: clone(s.apiConfig) };
        if (slotId === 'observer') return { autoArchiveEnabled: s.autoArchiveEnabled !== false, observerApiConfig: clone(s.observerApiConfig) };
        if (slotId === 'reflector') return { reflectorEnabled: s.reflectorEnabled !== false, reflectorApiConfig: clone(s.reflectorApiConfig) };
        if (slotId === 'epoch') return { epochCompactionEnabled: s.epochCompactionEnabled !== false, epochApiConfig: clone(s.epochApiConfig) };
        if (slotId === 'decision') return { decisionRouterConfig: clone(s.decisionRouterConfig) };
        if (slotId === 'embedding') return { embeddingRecallConfig: clone(s.embeddingRecallConfig) };
        return { rerankerConfig: clone(s.rerankerConfig) };
      };

      const bindBody = () => {
        const body = sheet.bodyEl;
        if (!body) return;
        const keyInput = body.querySelector('#arc-slot-key');
        if (keyInput) keyInput.value = formVals.apiKey || '';

        body.querySelectorAll('[data-slot-source]').forEach(btn => {
          btn.addEventListener('click', () => {
            readCurrentInputs(body);
            draftInherit = btn.dataset.slotSource === 'inherit';
            sheet.setBody(buildBodyHtml());
            bindBody();
          });
        });

        body.querySelector('#arc-slot-channel')?.addEventListener('change', () => {
          readCurrentInputs(body);
          sheet.setBody(buildBodyHtml());
          bindBody();
        });

        body.querySelector('#arc-slot-preset-select')?.addEventListener('change', (e) => {
          const pid = e.target?.value || '';
          selectedPresetId = pid;
          if (!pid) {
            sheet.setBody(buildBodyHtml());
            bindBody();
            return;
          }
          const preset = (controller.getApiPresets?.() || []).find(p => p.id === pid);
          if (!preset) return;
          if (slotId === 'main' && preset.channel) {
            draftChannel = preset.channel === 'profile' ? 'profile' : 'direct';
          }
          formVals.baseUrl = preset.baseUrl || '';
          formVals.apiKey = preset.apiKey || '';
          formVals.model = preset.model || '';
          if (slotId === 'main') formVals.profileId = preset.profileId || '';
          if (slotId === 'observer' && typeof preset.stream === 'boolean') formVals.stream = preset.stream;
          if ((slotId === 'decision' || slotId === 'embedding') && preset.provider) formVals.provider = preset.provider;
          presetNameDraft = preset.name || '';
          showToast(`✅ 已切换方案「${preset.name}」，点右下角保存生效`, 'ok');
          sheet.setBody(buildBodyHtml());
          bindBody();
        });

        body.querySelector('#arc-slot-preset-save')?.addEventListener('click', () => {
          readCurrentInputs(body);
          const name = String(presetNameDraft || '').trim() || formVals.model || '未命名方案';
          const res = controller.saveApiPreset?.({
            name,
            channel: slotId === 'main' ? draftChannel : 'direct',
            baseUrl: formVals.baseUrl,
            apiKey: formVals.apiKey,
            model: formVals.model,
            profileId: formVals.profileId || '',
            provider: formVals.provider || 'auto',
            stream: Boolean(formVals.stream),
          });
          if (res?.ok) {
            selectedPresetId = res.preset.id;
            presetNameDraft = res.preset.name;
            showToast(res.updated ? `✅ 已覆盖更新方案「${res.preset.name}」` : `✅ 已保存新方案「${res.preset.name}」`, 'ok');
            sheet.setBody(buildBodyHtml());
            bindBody();
          } else {
            showToast(`⚠️ 保存失败：${res?.error || '请输入方案名'}`, 'warn');
          }
        });

        body.querySelector('#arc-slot-preset-del')?.addEventListener('click', () => {
          if (!selectedPresetId) return;
          const target = (controller.getApiPresets?.() || []).find(p => p.id === selectedPresetId);
          const res = controller.deleteApiPreset?.(selectedPresetId);
          if (res?.ok) {
            selectedPresetId = '';
            presetNameDraft = '';
            showToast(`🗑️ 已删除方案「${target?.name || ''}」`, 'ok');
            sheet.setBody(buildBodyHtml());
            bindBody();
          }
        });

        body.querySelector('#arc-slot-toggle-key')?.addEventListener('click', () => {
          readCurrentInputs(body);
          showKeyPlain = !showKeyPlain;
          sheet.setBody(buildBodyHtml());
          bindBody();
        });

        body.querySelector('#arc-slot-model-pick')?.addEventListener('change', (e) => {
          const picked = e.target?.value || '';
          if (!picked) return;
          formVals.model = picked;
          const mInput = body.querySelector('#arc-slot-model');
          if (mInput) mInput.value = picked;
        });

        body.querySelector('#arc-slot-clear-emb-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const res = await controller.clearEmbeddingIndex?.();
            if (res?.ok) {
              statusMsg = `🧹 已清空本卡 ${res.cleared} 条向量缓存，下次归档或补档将按当前模型重建`;
              showToast(`已清空 ${res.cleared} 条向量缓存`, 'ok');
            } else {
              statusMsg = `❌ 清空失败：${res?.error || '未知错误'}`;
            }
          } catch (err) {
            statusMsg = `❌ 清空异常：${err?.message || err}`;
          } finally {
            sheet.setBody(buildBodyHtml());
            bindBody();
          }
        });

        body.querySelector('#arc-slot-rebuild-emb-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          readCurrentInputs(body);
          if (!formVals.baseUrl || !formVals.apiKey) {
            statusMsg = '⚠️ 请先填写完整的接口地址与 API 密钥，再提取向量';
            const stEl = body.querySelector('#arc-slot-status');
            if (stEl) {
              stEl.textContent = statusMsg;
              stEl.classList.remove('is-empty');
            }
            return;
          }
          const prevSlotSnapshot = snapshotLiveSlotSettings();
          controller.updateSettings(buildPatch({ forProbeOnly: true }));
          btn.disabled = true;
          statusMsg = '⏳ 正在为本卡所有观察/篇章/伏笔提取向量，请稍候...';
          const stEl = body.querySelector('#arc-slot-status');
          if (stEl) {
            stEl.textContent = statusMsg;
            stEl.classList.remove('is-empty');
          }
          try {
            const res = await controller.rebuildEmbeddingIndex?.();
            if (res?.ok) {
              statusMsg = `✅ 向量提取完成：${res.indexed}/${res.total} 条${res.model ? ` · ${res.model}` : ''}${res.dim ? ` (${res.dim}维)` : ''}`;
              showToast(`向量提取完成（${res.indexed} 条）`, 'ok');
            } else {
              statusMsg = `❌ 提取失败：${res?.error || '未知错误'}`;
            }
          } catch (err) {
            statusMsg = `❌ 提取异常：${err?.message || err}`;
          } finally {
            controller.updateSettings(prevSlotSnapshot);
            sheet.setBody(buildBodyHtml());
            bindBody();
          }
        });

        body.querySelector('#arc-slot-fetch-models')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          readCurrentInputs(body);
          const prevSlotSnapshot = snapshotLiveSlotSettings();
          controller.updateSettings(buildPatch({ forProbeOnly: true }));
          btn.disabled = true;
          statusMsg = '⏳ 正在拉取可用模型列表...';
          const stEl = body.querySelector('#arc-slot-status');
          if (stEl) {
            stEl.textContent = statusMsg;
            stEl.classList.remove('is-empty');
          }
          try {
            const res = await controller.fetchSlotModels(def.testSlotKey);
            const list = Array.isArray(res) ? res : (Array.isArray(res?.models) ? res.models : null);
            if (list && list.length > 0) {
              fetchedModelsCache[slotId] = list;
              statusMsg = `✅ 拉取成功：共 ${list.length} 个模型`;
            } else if (Array.isArray(list)) {
              statusMsg = '⚠️ 接口返回空模型列表，请手动输入模型名';
            } else {
              statusMsg = `❌ 拉取失败：${res?.error || '请检查地址与密钥'}`;
            }
          } catch (err) {
            statusMsg = `❌ 拉取异常：${err?.message || err}`;
          } finally {
            controller.updateSettings(prevSlotSnapshot);
            sheet.setBody(buildBodyHtml());
            bindBody();
          }
        });
      };

      bindBody();

      sheet.footerEl?.querySelector('#arc-slot-cancel-btn')?.addEventListener('click', () => {
        sheet.close('cancel');
      });

      sheet.footerEl?.querySelector('#arc-slot-test-btn')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        readCurrentInputs(sheet.bodyEl);
        const prevSlotSnapshot = snapshotLiveSlotSettings();
        controller.updateSettings(buildPatch({ forProbeOnly: true }));
        btn.disabled = true;
        const stEl = sheet.bodyEl?.querySelector('#arc-slot-status');
        if (stEl) {
          stEl.textContent = '⏳ 正在发送连通性测试...';
          stEl.classList.remove('is-empty');
        }
        try {
          const res = await controller.testSlotConnection(def.testSlotKey);
          const errText = typeof res?.error === 'string'
            ? res.error
            : (res?.error?.message || res?.message || '未知错误');
          statusMsg = res?.ok
            ? `✅ 连接成功${res.latencyMs ? `（${res.latencyMs}ms）` : ''}${res.sample ? ` · ${res.sample}` : ''}`
            : `❌ 连接失败：${errText}`;
        } catch (err) {
          statusMsg = `❌ 测试异常：${err?.message || err}`;
        } finally {
          controller.updateSettings(prevSlotSnapshot);
          btn.disabled = false;
          const nextSt = sheet.bodyEl?.querySelector('#arc-slot-status');
          if (nextSt) {
            nextSt.textContent = statusMsg;
            nextSt.classList.remove('is-empty');
          }
        }
      });

      sheet.footerEl?.querySelector('#arc-slot-save-btn')?.addEventListener('click', () => {
        readCurrentInputs(sheet.bodyEl);
        if (['decision', 'embedding', 'reranker'].includes(slotId) && draftEnabled) {
          if (!formVals.baseUrl || !formVals.apiKey) {
            statusMsg = '⚠️ 请先填写完整的接口地址与 API 密钥，再启用该增强槽';
            const stEl = sheet.bodyEl?.querySelector('#arc-slot-status');
            if (stEl) {
              stEl.textContent = statusMsg;
              stEl.classList.remove('is-empty');
            }
            return;
          }
        }
        controller.updateSettings(buildPatch());
        showToast(`✅ 已保存「${def.title}」配置`, 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}
