/**
 * FoxFolio Tab 1: Hub (中枢)
 * Clean mobile-first control center with ZERO inline <details> drawers:
 * - Smart One-Click Card (New Card / Takeover Old Card / Ready)
 * - Master Switch + 7-Slot Model & Feature Control Deck (big theme-fused switches + Config modal)
 * - Tool Popup Launchers (Runtime, 10 Prompts, Theme Studio, Trace Preview, Maintenance, Export Worldbook)
 *
 * Pure Vanilla ES Module (Node-safe).
 */

import { escapeHtml, getThemeById, getCurrentUiThemeId } from './themes.js';
import { previewCard } from '../card-preview.js';
import { openSheetDialog, renderSwitch, renderPill, showToast } from './dialog-kit.js';
import {
  API_SLOT_DEFS,
  isSlotConfigured,
  getSlotStatusMeta,
  openApiSlotModal,
} from './modals-api.js';
import {
  PROMPT_ITEMS,
  openRuntimeSettingsModal,
  openPromptCenterModal,
  openThemeModal,
  openTraceModal,
  openMaintenanceModal,
} from './modals-tools.js';

export function renderHubTab({
  container,
  controller,
  ctx = null,
  status = {},
  ledger = null,
  compiled = {},
  buildId = '',
  hardReloadAfterUpdate = null,
  onRefresh = null,
  onThemeChanged = null,
  onEntriesChanged = null,
} = {}) {
  if (!container || !controller) return;
  const settings = controller.getSettings();
  const rec = controller.getOneClickRecommendation?.() || { recommended: 'ready', chatLen: 0, pendingCount: 0 };
  const isBusy = Boolean(status.oneClickRunning || status.backfillRunning);
  const isTakeoverOn = settings.enabled !== false;
  const ocPct = status.oneClickRunning && status.oneClickProgress?.total > 0
    ? Math.round((status.oneClickProgress.current / status.oneClickProgress.total) * 100)
    : 0;

  const customizedPromptsCount = PROMPT_ITEMS.filter(
    p => String(settings.customPrompts?.[p.key] || '').trim().length > 0,
  ).length;
  const curTheme = getThemeById(getCurrentUiThemeId(controller));

  const recLabel = rec.recommended === 'new'
    ? '新对话就绪 · 建议先一键开新卡'
    : rec.recommended === 'takeover'
      ? `检测到 ${rec.chatLen} 楼历史 · 待补 ${rec.pendingCount} 楼`
      : '已就绪 · 正常聊天即可后台自动记账';

  container.innerHTML = `
    <section class="arc-card arc-smart-deck">
      <div class="arc-card-head">
        <div>
          <h2 class="arc-card-title-text">✨ 一键全自动流程</h2>
          <p class="arc-card-sub">${escapeHtml(recLabel)}</p>
        </div>
        ${renderPill(rec.recommended === 'ready' ? '已就绪' : '推荐', rec.recommended === 'ready' ? 'ok' : 'warn')}
      </div>

      <div class="arc-oneclick-row">
        <button type="button" class="arc-action-tile ${rec.recommended === 'new' ? 'is-featured' : ''}" id="arc-oneclick-new" ${isBusy ? 'disabled' : ''}>
          <span class="arc-action-tile-head">
            <strong>🚀 一键开新卡</strong>
            ${rec.recommended === 'new' ? renderPill('推荐', 'ok') : ''}
          </span>
          <small>开自动记账 → 读卡建表建人物 → 补初始行 → 刷新注入</small>
        </button>
        <button type="button" class="arc-action-tile ${rec.recommended === 'takeover' ? 'is-featured' : ''}" id="arc-oneclick-takeover" ${isBusy ? 'disabled' : ''}>
          <span class="arc-action-tile-head">
            <strong>⚡ 一键接管旧卡${rec.pendingCount > 0 ? ` (${rec.pendingCount}楼)` : ''}</strong>
            ${rec.recommended === 'takeover' ? renderPill('推荐', 'warn') : ''}
          </span>
          <small>读卡建表 → 自动批量补齐前文楼层 → 刷新静态宽前缀</small>
        </button>
      </div>

      ${status.oneClickRunning ? `
        <div class="arc-progress-wrap">
          <div class="arc-progress-label">
            <span>⏳ ${escapeHtml(status.oneClickStep || status.oneClickProgress?.label || '正在执行...')}</span>
            <strong>${ocPct}%</strong>
          </div>
          <div class="arc-progress-bar"><div class="arc-progress-fill" style="width:${ocPct}%;"></div></div>
        </div>
      ` : ''}
    </section>

    <section class="arc-card arc-control-deck ${isTakeoverOn ? '' : 'is-paused'}">
      <div class="arc-master-row">
        <div class="arc-master-info">
          <div class="arc-master-title">
            <span class="arc-slot-ico" aria-hidden="true">🦊</span>
            <strong>狐影笺接管总开关</strong>
            ${renderPill(isTakeoverOn ? '运行中' : '已暂停', isTakeoverOn ? 'ok' : 'muted')}
          </div>
          <small>${isTakeoverOn ? '已接管记忆注入与后台自动写档' : '关闭后零注入、不干预当前对话'}</small>
        </div>
        ${renderSwitch({
          id: 'arc-cfg-enabled',
          checked: isTakeoverOn,
          ariaLabel: '启用狐影笺接管',
          size: 'lg',
        })}
      </div>

      <div class="arc-deck-divider">
        <span>模型路由与功能开关</span>
        <small>点「配置」弹窗填 Key，大开关直接控启停</small>
      </div>

      <div class="arc-slot-list">
        ${API_SLOT_DEFS.map(def => {
          const meta = getSlotStatusMeta(def.id, settings);
          return `
            <div class="arc-slot-row ${meta.enabled ? 'is-on' : 'is-off'}" data-slot-row="${escapeHtml(def.id)}">
              <button type="button" class="arc-slot-main" data-open-slot="${escapeHtml(def.id)}" title="点击配置 ${escapeHtml(def.title)}">
                <span class="arc-slot-ico" aria-hidden="true">${def.icon}</span>
                <span class="arc-slot-text">
                  <span class="arc-slot-title-line">
                    <strong>${escapeHtml(def.title)}</strong>
                    ${renderPill(meta.badgeText, meta.badgeTone)}
                  </span>
                  <small>${escapeHtml(meta.detailText)}</small>
                </span>
              </button>
              <div class="arc-slot-controls">
                <button type="button" class="arc-btn arc-btn-sm" data-open-slot="${escapeHtml(def.id)}">配置</button>
                ${def.hasToggle
                  ? renderSwitch({
                      id: def.toggleId,
                      checked: meta.enabled,
                      ariaLabel: `开关 ${def.title}`,
                      dataAttrs: { toggleSlot: def.id },
                    })
                  : `<span class="arc-slot-required-tag">${meta.ready ? '✓ 核心' : '⚠️ 必填'}</span>`
                }
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </section>

    <section class="arc-card">
      <div class="arc-card-head">
        <div>
          <h2 class="arc-card-title-text">🧰 快捷工具箱</h2>
          <p class="arc-card-sub">全部采用独立干净弹窗，不把主界面拉长</p>
        </div>
      </div>

      <div class="arc-tool-grid">
        <button type="button" class="arc-tool-tile" id="arc-open-card-preview">
          <span class="arc-tool-ico" aria-hidden="true">🧭</span>
          <strong>角色卡适配</strong>
          <small>只读预览 · 不改设置</small>
        </button>

        <button type="button" class="arc-tool-tile" id="arc-open-runtime-modal">
          <span class="arc-tool-ico" aria-hidden="true">⚙️</span>
          <strong>运行与召回</strong>
          <small>模式 / 预算 / 节拍 / 回捞</small>
        </button>

        <button type="button" class="arc-tool-tile" id="arc-open-prompt-modal">
          <span class="arc-tool-ico" aria-hidden="true">📝</span>
          <strong>提示词中心</strong>
          <small>${customizedPromptsCount > 0 ? `已改 ${customizedPromptsCount}/${PROMPT_ITEMS.length}` : `全部 ${PROMPT_ITEMS.length} 项默认`}</small>
        </button>

        <button type="button" class="arc-tool-tile" id="arc-open-theme-modal">
          <span class="arc-tool-ico" aria-hidden="true">🎨</span>
          <strong>皮肤与开关</strong>
          <small>${escapeHtml(curTheme.name)} · ${escapeHtml(curTheme.mode)}</small>
        </button>

        <button type="button" class="arc-tool-tile" id="arc-open-trace-modal">
          <span class="arc-tool-ico" aria-hidden="true">🔍</span>
          <strong>轨迹与注入</strong>
          <small>宽前缀 ${compiled.staticTokens || 0}t · 黑匣子</small>
        </button>

        <button type="button" class="arc-tool-tile" id="arc-open-maint-modal">
          <span class="arc-tool-ico" aria-hidden="true">🛠️</span>
          <strong>维护与重填</strong>
          <small>补档 / 反思 / 砍头 / 导出</small>
        </button>

        <button type="button" class="arc-tool-tile" id="arc-hub-export-wb">
          <span class="arc-tool-ico" aria-hidden="true">📚</span>
          <strong>导出动态世界书</strong>
          <small>单次非绑定快照 · 防双注</small>
        </button>
      </div>
    </section>
  `;

  /* ---- Bindings ---- */
  container.querySelector('#arc-open-card-preview')?.addEventListener('click', () => {
    openCardPreview(getCurrentUiThemeId(controller), settings.mvuDedup !== false);
  });

  const runOneClick = async (mode) => {
    try {
      const res = await controller.runOneClickSetup({
        mode,
        batchSize: 20,
        onProgress: () => onRefresh?.({ preserveScroll: true }),
      });
      showToast(res?.ok ? (res.summary || '✅ 一键流程完成') : `❌ ${res?.error || '流程未完成'}`, res?.ok ? 'ok' : 'error', 3600);
    } catch (err) {
      showToast(`❌ 一键流程失败：${err?.message || err}`, 'error', 3600);
    } finally {
      onRefresh?.({ preserveScroll: true });
    }
  };

  container.querySelector('#arc-oneclick-new')?.addEventListener('click', () => {
    void runOneClick('new');
  });
  container.querySelector('#arc-oneclick-takeover')?.addEventListener('click', () => {
    void runOneClick('takeover');
  });

  container.querySelector('#arc-cfg-enabled')?.addEventListener('change', (e) => {
    const next = Boolean(e.target?.checked);
    controller.updateSettings({ enabled: next });
    onEntriesChanged?.();
    showToast(next ? '🟢 已开启狐影笺接管' : '⏸️ 已暂停狐影笺接管（零注入）', next ? 'ok' : 'info');
    onRefresh?.({ preserveScroll: true });
  });

  container.querySelectorAll('[data-open-slot]').forEach(btn => {
    btn.addEventListener('click', () => {
      openApiSlotModal({
        slotId: btn.dataset.openSlot,
        controller,
        ctx,
        onSaved: () => onRefresh?.({ preserveScroll: true }),
      });
    });
  });

  container.querySelectorAll('[data-toggle-slot]').forEach(input => {
    input.addEventListener('change', (e) => {
      const slotId = input.dataset.toggleSlot;
      const nextVal = Boolean(e.target?.checked);
      const curSettings = controller.getSettings();

      // Review Focus #1: Guard unconfigured optional slots (decision / embedding / reranker)
      if (nextVal && ['decision', 'embedding', 'reranker'].includes(slotId) && !isSlotConfigured(slotId, curSettings)) {
        input.checked = false;
        openApiSlotModal({
          slotId,
          controller,
          ctx,
          promptNotice: '该增强槽尚未填写接口地址与密钥，请补全下方信息并点击保存即可自动启用。',
          autoEnableOnSave: true,
          onSaved: () => onRefresh?.({ preserveScroll: true }),
        });
        return;
      }

      if (slotId === 'observer') {
        controller.updateSettings({ autoArchiveEnabled: nextVal });
      } else if (slotId === 'reflector') {
        controller.updateSettings({ reflectorEnabled: nextVal });
      } else if (slotId === 'epoch') {
        controller.updateSettings({ epochCompactionEnabled: nextVal });
      } else if (slotId === 'decision') {
        controller.updateSettings({
          decisionRouterConfig: { ...curSettings.decisionRouterConfig, enabled: nextVal },
        });
      } else if (slotId === 'embedding') {
        controller.updateSettings({
          embeddingRecallConfig: { ...curSettings.embeddingRecallConfig, enabled: nextVal },
        });
      } else if (slotId === 'reranker') {
        controller.updateSettings({
          rerankerConfig: { ...curSettings.rerankerConfig, enabled: nextVal },
        });
      }

      const def = API_SLOT_DEFS.find(d => d.id === slotId);
      showToast(`${nextVal ? '✅ 已开启' : '⏸️ 已关闭'} ${def?.title || slotId}`, nextVal ? 'ok' : 'info');
      onRefresh?.({ preserveScroll: true });
    });
  });

  container.querySelector('#arc-open-runtime-modal')?.addEventListener('click', () => {
    openRuntimeSettingsModal({ controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
  });
  container.querySelector('#arc-open-prompt-modal')?.addEventListener('click', () => {
    openPromptCenterModal({ controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
  });
  container.querySelector('#arc-open-theme-modal')?.addEventListener('click', () => {
    openThemeModal({
      controller,
      onThemeChanged: (nextId) => {
        onThemeChanged?.(nextId);
        onRefresh?.({ preserveScroll: true });
      },
      onEntriesChanged,
    });
  });
  container.querySelector('#arc-open-trace-modal')?.addEventListener('click', () => {
    openTraceModal({ controller, ctx, buildId });
  });
  container.querySelector('#arc-open-maint-modal')?.addEventListener('click', () => {
    openMaintenanceModal({
      controller,
      buildId,
      hardReloadAfterUpdate,
      onMutated: () => onRefresh?.({ preserveScroll: true }),
    });
  });
  container.querySelector('#arc-hub-export-wb')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await controller.syncDynamicWorldbookNow({ bindToChat: false });
      const ok = Boolean(res?.synced || res?.ok);
      showToast(
        ok ? `📚 已导出非绑定世界书快照（${res.entryCount ?? 0} 条目）` : `⚠️ ${res?.reason || res?.error || '导出未完成'}`,
        ok ? 'ok' : 'warn',
        3200,
      );
    } catch (err) {
      showToast(`❌ 导出失败：${err?.message || err}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

const previewReasons = {
  observed: '发现当前变量路径，未核实结算规则。',
  ambiguous: '存在多个候选路径，需确认各自用途。',
  declared: '卡片脚本声明了相关字段，当前数据未验证。',
  branch: '当前分支缺少独立快照，不沿用旧分支。',
  unknown: '未识别到受支持的路径，不能据此判断原卡没有该机制。',
};

export function renderCardPreview(ctx) {
  const preview = previewCard(ctx);
  if (!preview) return '<p class="arc-card-sub">请在单卡聊天中查看。</p>';
  const source = { message: '当前分支消息', metadata: '聊天元数据', unresolved: '分支待确认', none: '未发现本地快照' };
  return `<p class="arc-card-sub">当前生效：沿用原有设置，以下建议均未应用。仅检查本地常见字段，不读取正文或调用模型。</p>
    <p class="arc-card-sub">来源：${source[preview.source]}</p>
    ${preview.rows.map(row => `<section class="arc-card">
      <h2 class="arc-card-title-text">${row.label} · 建议${row.suggestion}</h2>
      <p class="arc-card-sub">候选管理方：${row.owner} · ${previewReasons[row.reason]}</p>
      ${row.paths.length ? `<p class="arc-card-sub" style="overflow-wrap:anywhere">${row.paths.map(escapeHtml).join('、')}</p>` : ''}
    </section>`).join('')}`;
}

export function openCardPreview(themeId, dedup) {
  const live = () => globalThis.SillyTavern?.getContext?.();
  const ctx = live();
  const events = ctx?.eventSource;
  const changes = new Set(['CHAT_CHANGED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED']
    .map(key => ctx?.event_types?.[key]).filter(Boolean));
  const detach = events?.off || events?.removeListener;
  let active = true;
  const refresh = () => {
    if (active) sheet.setBody(renderCardPreview(live()));
  };
  const invalidate = () => {
    active = false;
    sheet.setBody('');
    sheet.close('branch-change');
  };
  const sheet = openSheetDialog({
    id: 'arc-card-preview', themeId, title: '角色卡适配预览', subtitle: `本地只读 · 当前 MVU 去重设置：${dedup ? '开启' : '关闭'}`,
    bodyHtml: renderCardPreview(ctx),
    footerHtml: '<button type="button" class="arc-btn" data-refresh>重新检查</button>',
    onClose() {
      active = false;
      if (detach) for (const event of changes) detach.call(events, event, invalidate);
    },
  });
  if (!sheet) return;
  sheet.footerEl?.querySelector('[data-refresh]')?.addEventListener('click', refresh);
  if (events?.on && detach) for (const event of changes) events.on(event, invalidate);
}
