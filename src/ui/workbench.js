/**
 * FoxFolio Main Workbench Shell (<dialog id="arc-ledger-modal">)
 * Mobile-first 4-tab bottom navigation / Desktop top navigation.
 * Preserves scroll position and never tears down nested Bottom Sheet dialogs on refresh.
 *
 * Pure Vanilla ES Module (Node-safe).
 */

import {
  escapeHtml,
  getCurrentUiThemeId,
  getThemeById,
  applyUiTheme,
  resolveUiAssetUrl,
} from './themes.js';
import {
  closeDialogWithTransition,
  installLightDismissFallback,
  supportsTopLayerExit,
  renderPill,
  showToast,
  copyTextToClipboard,
} from './dialog-kit.js';
import { renderHubTab } from './tab-hub.js';
import { renderMemoryTab } from './tab-memory.js';
import { renderPeersTab } from './tab-peers.js';
import { renderWorldTab } from './tab-world.js';

const TAB_PERSIST_KEY = 'arc_ledger_v2_last_tab_v5';
const VALID_TABS = new Set(['hub', 'memory', 'peers', 'world']);

function renderGlobalBanners({ controller, status, ctx }) {
  const settings = controller.getSettings();
  const errs = controller.getVisibleErrors?.() || [];
  const banners = [];

  if (settings.enabled === false) {
    banners.push(`
      <div class="arc-banner warn">
        <span>⏸️ 狐影笺接管已暂停（当前零注入、不干预对话）</span>
        <button type="button" class="arc-btn arc-btn-xs primary" id="arc-banner-enable-takeover">一键开启接管</button>
      </div>
    `);
  }

  if (status.updateInfo?.hasUpdate) {
    banners.push(`
      <div class="arc-banner info">
        <span>⬇️ 发现新版本可用，可一键拉取并自动刷新</span>
        <button type="button" class="arc-btn arc-btn-xs primary" id="arc-banner-install-update">立即更新</button>
      </div>
    `);
  }

  if (status.conflictState) {
    banners.push(`
      <div class="arc-banner warn">
        <span>⚠️ 检测到云端/本地账本版本冲突，请选择保留哪一份</span>
        <div class="arc-btn-group">
          <button type="button" class="arc-btn arc-btn-xs primary" id="arc-conflict-local">保留本地</button>
          <button type="button" class="arc-btn arc-btn-xs" id="arc-conflict-remote">采用远端</button>
        </div>
      </div>
    `);
  }

  if (!status.dirtyBannerIgnored && Array.isArray(status.dirtyFloors) && status.dirtyFloors.length > 0) {
    const earliestDirty = Math.min(...status.dirtyFloors);
    banners.push(`
      <div class="arc-banner warn">
        <span>📝 检测到第 #${earliestDirty} 楼等 ${status.dirtyFloors.length} 层正文被编辑/切换分支，建议从该楼重填</span>
        <div class="arc-btn-group">
          <button type="button" class="arc-btn arc-btn-xs primary" id="arc-dirty-refill" data-floor="${earliestDirty}">从此楼重填</button>
          <button type="button" class="arc-btn arc-btn-xs" id="arc-dirty-ignore">忽略</button>
        </div>
      </div>
    `);
  }

  if (Array.isArray(status.postDriftAlerts) && status.postDriftAlerts.length > 0) {
    banners.push(`
      <div class="arc-banner warn">
        <span>🛡️ ${escapeHtml(status.postDriftAlerts.map(a => a.message).join('；'))}</span>
        <button type="button" class="arc-btn arc-btn-xs" id="arc-dismiss-drift">知道了</button>
      </div>
    `);
  }

  if (status.hasDeleteUndo) {
    banners.push(`
      <div class="arc-banner info">
        <span>↩️ 刚触发过删楼截断，支持一键撤销恢复账本</span>
        <button type="button" class="arc-btn arc-btn-xs primary" id="arc-undo-delete">撤回截断</button>
      </div>
    `);
  }

  if (errs.length > 0) {
    const latest = errs[errs.length - 1];
    banners.push(`
      <div class="arc-banner error">
        <span>❌ ${escapeHtml(latest.summary || latest.message || '副模型调用异常')} ${errs.length > 1 ? `（共 ${errs.length} 条）` : ''}</span>
        <div class="arc-btn-group">
          <button type="button" class="arc-btn arc-btn-xs" id="arc-copy-err-json">📋 复制错误 JSON</button>
          <button type="button" class="arc-btn arc-btn-xs danger" id="arc-clear-errs">清除</button>
        </div>
      </div>
    `);
  }

  if (ctx?.chatMetadata?.arcLedger && !ctx?.chatMetadata?.arcLedgerV2) {
    banners.push(`
      <div class="arc-banner info">
        <span>🧹 检测到旧版 M0 遗留元数据</span>
        <button type="button" class="arc-btn arc-btn-xs" id="arc-purge-m0">一键清理旧版 M0 数据</button>
      </div>
    `);
  }

  return banners.join('');
}

export async function openWorkbenchModal({
  controller,
  buildId = '',
  hardReloadAfterUpdate = null,
  initialTab = '',
  onEntriesChanged = null,
} = {}) {
  if (typeof document === 'undefined' || !document.body || !controller) return;

  const existing = document.getElementById('arc-ledger-modal');
  if (existing) {
    try {
      if (existing.open) existing.close();
    } catch {
      // ignore
    }
    existing.remove();
  }

  const curThemeId = applyUiTheme(getCurrentUiThemeId(controller));

  if (!controller.getActiveLedger() && !controller.getRuntimeStatus().sleeping) {
    await controller.onChatChanged();
  } else if (!controller.getRuntimeStatus().sleeping) {
    await controller.refreshMvuNow();
  }
  if (!controller.getRuntimeStatus().sleeping) {
    await controller.syncWaterlineNow();
  }

  let activeTab = VALID_TABS.has(initialTab) ? initialTab : 'hub';
  if (!initialTab) {
    try {
      const saved = localStorage.getItem(TAB_PERSIST_KEY);
      if (VALID_TABS.has(saved)) activeTab = saved;
    } catch {
      // ignore
    }
  }

  const uiState = {
    memorySubTab: 'observations',
    obsSearch: '',
    obsFloorFilter: '',
    obsCatFilter: 'ALL',
    obsFrameFilter: 'ALL',
    peersSubTab: 'roster',
    worldSubTab: 'tables',
  };

  const dialog = document.createElement('dialog');
  dialog.id = 'arc-ledger-modal';
  dialog.className = 'arc-workbench-dialog';
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', 'arc-modal-title-text');
  dialog.dataset.arcTheme = curThemeId;

  const mascotUrl = resolveUiAssetUrl('assets/ui-mascot-orb.jpg');

  dialog.innerHTML = `
    <div class="arc-workbench-shell">
      <header class="arc-wb-header" id="arc-wb-header">
        <div class="arc-wb-brand">
          <img class="arc-wb-emblem" src="${escapeHtml(mascotUrl)}" alt="狐影笺"/>
          <div class="arc-wb-title-block">
            <div class="arc-wb-title-line">
              <h1 id="arc-modal-title-text" class="arc-wb-brand-name">狐影笺 · FoxFolio</h1>
              <span class="arc-version-pill" id="arc-wb-build">${escapeHtml(buildId ? buildId.slice(-6) : 'v2')}</span>
            </div>
            <div class="arc-wb-kpi-row" id="arc-wb-kpi-row"></div>
          </div>
        </div>
        <div class="arc-wb-header-actions" id="arc-wb-header-actions"></div>
      </header>

      <div class="arc-wb-banners" id="arc-wb-banners"></div>

      <nav class="arc-wb-nav" role="tablist" aria-label="狐影笺主导航" id="arc-wb-nav"></nav>

      <main class="arc-wb-body" id="arc-tab-content" role="tabpanel"></main>
    </div>
  `;

  document.body.appendChild(dialog);

  const requestClose = () => {
    void closeDialogWithTransition(dialog, 'close');
  };

  dialog.addEventListener('cancel', (ev) => {
    if (!supportsTopLayerExit()) {
      ev.preventDefault();
      requestClose();
    }
  });
  installLightDismissFallback(dialog, requestClose);

  const renderHeaderAndNav = () => {
    const ctx = globalThis?.SillyTavern?.getContext?.() || null;
    const ledger = controller.getActiveLedger();
    const status = controller.getRuntimeStatus();
    const compiled = controller.getLastCompiledSnapshot?.() || { staticTokens: 0, budgetTokens: 18000 };
    const theme = getThemeById(getCurrentUiThemeId(controller));
    dialog.dataset.arcTheme = theme.id;

    const headerEl = dialog.querySelector('#arc-wb-header');
    if (headerEl) {
      headerEl.style.setProperty('--arc-header-art', `url('${resolveUiAssetUrl(theme.bannerRel)}')`);
    }

    const staticPct = compiled.budgetTokens > 0
      ? Math.min(100, Math.round(((compiled.staticTokens || 0) / compiled.budgetTokens) * 100))
      : 0;
    const waterline = ledger ? `#${ledger.lastArchivedFloor}` : '未初始化';
    const kpiRow = dialog.querySelector('#arc-wb-kpi-row');
    if (kpiRow) {
      kpiRow.innerHTML = `
        ${renderPill(`水位 ${waterline}`, ledger ? 'ok' : 'muted')}
        ${renderPill(`快照 ${compiled.staticTokens || 0}t (${staticPct}%)`, 'accent')}
      `;
    }

    const pendingCount = status.pendingFloors?.length || 0;
    const abnormalPending = controller.isPendingBacklogAbnormal?.(pendingCount);
    const hdrActions = dialog.querySelector('#arc-wb-header-actions');
    if (hdrActions) {
      hdrActions.innerHTML = `
        <button type="button" class="arc-btn arc-btn-sm ${abnormalPending ? 'primary' : ''}" id="arc-hdr-backfill" ${status.backfillRunning ? 'disabled' : ''} title="一键补档待归档楼层">▶️ 补档${pendingCount > 0 ? ` (${pendingCount})` : ''}</button>
        <button type="button" class="arc-icon-btn" id="arc-hdr-refresh-static" title="立即刷新静态宽前缀快照" aria-label="刷新快照">🔄</button>
        ${status.recallInFlight ? `<button type="button" class="arc-btn arc-btn-sm danger" id="arc-abort-recall">⏭️ 跳过</button>` : ''}
        <button type="button" class="arc-icon-btn arc-btn-close" id="arc-close-modal" title="关闭工作台 (Esc)" aria-label="关闭工作台">✕</button>
      `;
      hdrActions.querySelector('#arc-close-modal')?.addEventListener('click', requestClose);
      hdrActions.querySelector('#arc-abort-recall')?.addEventListener('click', () => controller.abortCurrentRecall());
      hdrActions.querySelector('#arc-hdr-refresh-static')?.addEventListener('click', async () => {
        const snap = await controller.refreshStaticPrefix();
        showToast(snap ? `✅ 静态快照已刷新 (${snap.tokenEstimate ?? 0}t)` : '⚠️ 暂无活跃账本', snap ? 'ok' : 'warn');
        renderAll({ preserveScroll: true });
      });
      hdrActions.querySelector('#arc-hdr-backfill')?.addEventListener('click', async () => {
        showToast('⏳ 正在后台补档...', 'info');
        try {
          await controller.runBackfill({ batchSize: 20 });
          showToast('✅ 补档完成', 'ok');
        } catch (err) {
          showToast(`❌ 补档失败：${err?.message || err}`, 'error');
        }
        renderAll({ preserveScroll: true });
      });
    }

    const bannersEl = dialog.querySelector('#arc-wb-banners');
    if (bannersEl) {
      bannersEl.innerHTML = renderGlobalBanners({ controller, status, ctx });
      bannersEl.querySelector('#arc-banner-enable-takeover')?.addEventListener('click', () => {
        controller.updateSettings({ enabled: true });
        onEntriesChanged?.();
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-banner-install-update')?.addEventListener('click', async (e) => {
        e.currentTarget.disabled = true;
        const up = await controller.installPluginUpdate();
        if (up?.ok && up.updated) {
          showToast('✅ 更新完成，即将刷新页面...', 'ok');
          setTimeout(() => { void hardReloadAfterUpdate?.(); }, 900);
        } else {
          showToast(up?.ok ? up.message : `❌ ${up?.error || '更新失败'}`, 'warn');
          renderAll({ preserveScroll: true });
        }
      });
      bannersEl.querySelector('#arc-conflict-local')?.addEventListener('click', async () => {
        await controller.resolveConflict('local');
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-conflict-remote')?.addEventListener('click', async () => {
        await controller.resolveConflict('remote');
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-dirty-refill')?.addEventListener('click', async (e) => {
        const f = Number(e.currentTarget.dataset.floor);
        if (Number.isFinite(f)) await controller.triggerTruncateRefill(f);
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-dirty-ignore')?.addEventListener('click', () => {
        controller.dismissDirtyBanner();
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-dismiss-drift')?.addEventListener('click', () => {
        controller.dismissPostDriftAlerts?.();
        renderAll({ preserveScroll: true });
      });

      bannersEl.querySelector('#arc-undo-delete')?.addEventListener('click', async () => {
        await controller.undoLastDeleteTruncate();
        showToast('↩️ 已恢复截断前账本', 'ok');
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-copy-err-json')?.addEventListener('click', async () => {
        const ok = await copyTextToClipboard(JSON.stringify(controller.getVisibleErrors(), null, 2));
        showToast(ok ? '✅ 已复制报错 JSON' : '复制失败', ok ? 'ok' : 'warn');
      });
      bannersEl.querySelector('#arc-clear-errs')?.addEventListener('click', () => {
        controller.clearVisibleErrors();
        renderAll({ preserveScroll: true });
      });
      bannersEl.querySelector('#arc-purge-m0')?.addEventListener('click', async () => {
        await controller.purgeLegacyMetadata();
        showToast('🧹 已清理旧版 M0 数据', 'ok');
        renderAll({ preserveScroll: true });
      });
    }

    const obsCount = ledger?.observations?.length || 0;
    const peerCount = Object.values(ledger?.peers || {}).filter(p => p && p.status !== 'merged').length;
    const tblCount = Object.keys(ledger?.customTables || {}).length;
    const tabs = [
      { id: 'hub', icon: '🎛️', label: '中枢', badge: '' },
      { id: 'memory', icon: '📜', label: '卷宗', badge: obsCount > 0 ? String(obsCount) : '' },
      { id: 'peers', icon: '💞', label: '人物', badge: peerCount > 0 ? String(peerCount) : '' },
      { id: 'world', icon: '🗺️', label: '世界', badge: tblCount > 0 ? String(tblCount) : '' },
    ];

    const navEl = dialog.querySelector('#arc-wb-nav');
    if (navEl) {
      navEl.innerHTML = tabs.map(t => {
        const isSel = activeTab === t.id;
        return `
          <button type="button" role="tab" id="arc-tab-${t.id}" aria-selected="${isSel ? 'true' : 'false'}" aria-controls="arc-tab-content" tabindex="${isSel ? '0' : '-1'}" class="arc-nav-tab${isSel ? ' active' : ''}" data-tab="${t.id}">
            <span class="arc-nav-ico" aria-hidden="true">${t.icon}</span>
            <span class="arc-nav-label">${t.label}</span>
            ${t.badge ? `<span class="arc-nav-badge">${escapeHtml(t.badge)}</span>` : ''}
          </button>
        `;
      }).join('');

      navEl.querySelectorAll('.arc-nav-tab').forEach(btn => {
        btn.addEventListener('click', () => {
          const next = btn.dataset.tab;
          if (!VALID_TABS.has(next) || next === activeTab) return;
          activeTab = next;
          try { localStorage.setItem(TAB_PERSIST_KEY, activeTab); } catch { /* ignore */ }
          renderAll({ preserveScroll: false });
        });
      });
    }
  };

  const renderActiveTabBody = ({ preserveScroll = true } = {}) => {
    const bodyEl = dialog.querySelector('#arc-tab-content');
    if (!bodyEl) return;
    const prevTop = preserveScroll ? bodyEl.scrollTop : 0;
    const ctx = globalThis?.SillyTavern?.getContext?.() || null;
    const ledger = controller.getActiveLedger();
    const status = controller.getRuntimeStatus();
    const compiled = controller.getLastCompiledSnapshot?.() || { staticTokens: 0, budgetTokens: 18000 };

    bodyEl.setAttribute('aria-labelledby', `arc-tab-${activeTab}`);

    if (activeTab === 'hub') {
      renderHubTab({
        container: bodyEl,
        controller,
        ctx,
        status,
        ledger,
        compiled,
        buildId,
        hardReloadAfterUpdate,
        onRefresh: renderAll,
        onThemeChanged: (nextId) => {
          dialog.dataset.arcTheme = nextId;
          renderHeaderAndNav();
        },
        onEntriesChanged,
      });
    } else if (activeTab === 'memory') {
      renderMemoryTab({
        container: bodyEl,
        controller,
        ctx,
        ledger,
        uiState,
        onRefresh: renderAll,
      });
    } else if (activeTab === 'peers') {
      renderPeersTab({
        container: bodyEl,
        controller,
        ctx,
        ledger,
        uiState,
        onRefresh: renderAll,
      });
    } else if (activeTab === 'world') {
      renderWorldTab({
        container: bodyEl,
        controller,
        ctx,
        ledger,
        uiState,
        onRefresh: renderAll,
      });
    }

    bodyEl.scrollTop = prevTop;
  };

  const renderAll = ({ preserveScroll = true } = {}) => {
    if (!dialog.isConnected) return;
    renderHeaderAndNav();
    renderActiveTabBody({ preserveScroll });
  };

  const unsub = controller.subscribeStatus(() => {
    if (!dialog.isConnected || !dialog.open) return;
    // Only refresh header/banners and Hub progress if open, never clobbering focused inputs
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT');
    renderHeaderAndNav();
    if (!isTyping && activeTab === 'hub') {
      renderActiveTabBody({ preserveScroll: true });
    }
  });

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    unsub?.();
    setTimeout(() => {
      if (!dialog.open) dialog.remove();
    }, 240);
  });

  renderAll({ preserveScroll: false });

  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
}
