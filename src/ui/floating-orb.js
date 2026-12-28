/**
 * FoxFolio Host Entry Points:
 * - Draggable Nano Banana Mascot Orb (#arc-ledger-topbar-badge)
 * - Illustrated-Header Native Popover Quick Menu (#arc-orb-quick-menu)
 * - SillyTavern Wand Menu Item (#arc-ledger-wand-item)
 * - SillyTavern Native Extension Settings Drawer (#arc-ledger-ext-drawer)
 *
 * Pure Vanilla ES Module (Node-safe).
 */

import {
  UI_THEMES,
  escapeHtml,
  getCurrentUiThemeId,
  getThemeById,
  applyUiTheme,
  setUiTheme,
  resolveUiAssetUrl,
} from './themes.js';
import { getShadowContainer, queryShadowById } from './shadow-host.js';
import {
  renderSwitch,
  renderPill,
  showToast,
  copyTextToClipboard,
  downloadJsonFile,
} from './dialog-kit.js';

const ORB_POS_KEY = 'arc_ledger_v2_orb_pos';

export function mountHostUiEntries({
  controller,
  buildId = '',
  hardReloadAfterUpdate = null,
  openWorkbench = null,
} = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !controller) {
    return { syncEntryPointVisibility: () => {}, updateTopbarBadge: () => {} };
  }

  applyUiTheme(getCurrentUiThemeId(controller));

  function updateTopbarBadge(status = controller.getRuntimeStatus()) {
    const el = queryShadowById('arc-ledger-topbar-badge');
    if (!el) return;
    const isDragging = el.classList.contains('dragging');
    const settings = controller.getSettings();
    const isHidden = settings.showFloatingOrb === false;
    const isPaused = settings.enabled === false;
    const hasUpdate = Boolean(status?.updateInfo?.hasUpdate);
    el.className = [
      (status?.sleeping || isPaused) ? 'sleeping' : (status?.state === 'busy' ? 'busy' : (status?.state === 'error' ? 'error' : '')),
      isDragging ? 'dragging' : '',
      isHidden ? 'arc-hidden' : '',
      hasUpdate ? 'has-update' : '',
    ].filter(Boolean).join(' ');
    const isPendingAbnormal = controller.isPendingBacklogAbnormal?.(status?.pendingFloors?.length || 0);
    const fullLabel = isPaused
      ? '狐影笺 · 未接管（已暂停）'
      : `狐影笺 · ${status?.label || '就绪'}${isPendingAbnormal ? ` · 待归档 ${status.pendingFloors.length} 楼` : ''}${hasUpdate ? ' · 有新版本' : ''}`;
    el.title = `${fullLabel}（单击打开快捷菜单，拖动可移动位置）`;
  }

  function syncEntryPointVisibility() {
    const settings = controller.getSettings();
    let showOrb = settings.showFloatingOrb !== false;
    let showWand = settings.showWandMenuEntry !== false;
    if (!showOrb && !showWand) {
      showWand = true;
      controller.updateSettings({ showWandMenuEntry: true });
    }

    const orb = queryShadowById('arc-ledger-topbar-badge');
    if (orb) orb.classList.toggle('arc-hidden', !showOrb);

    const wandItem = document.getElementById('arc-ledger-wand-item');
    if (wandItem) wandItem.style.display = showWand ? '' : 'none';

    const extEnabledChk = document.getElementById('arc-ext-enabled');
    if (extEnabledChk) extEnabledChk.checked = settings.enabled !== false;
    const extOrbChk = document.getElementById('arc-ext-show-orb');
    if (extOrbChk) extOrbChk.checked = showOrb;
    const extWandChk = document.getElementById('arc-ext-show-wand');
    if (extWandChk) extWandChk.checked = showWand;

    updateTopbarBadge(controller.getRuntimeStatus());
  }

  function mountFloatingOrb() {
    if (queryShadowById('arc-ledger-topbar-badge')) {
      syncEntryPointVisibility();
      return;
    }

    const badge = document.createElement('button');
    badge.id = 'arc-ledger-topbar-badge';
    badge.type = 'button';
    badge.setAttribute('aria-label', '打开狐影笺快捷菜单');
    badge.style.backgroundImage = `url('${resolveUiAssetUrl('assets/ui-mascot-orb.jpg')}')`;

    const applyPos = (left, top) => {
      const w = 54;
      const maxX = Math.max(8, window.innerWidth - w - 8);
      const maxY = Math.max(8, window.innerHeight - w - 8);
      const clampedX = Math.max(8, Math.min(maxX, Math.round(left)));
      const clampedY = Math.max(8, Math.min(maxY, Math.round(top)));
      badge.style.left = `${clampedX}px`;
      badge.style.top = `${clampedY}px`;
      return { left: clampedX, top: clampedY };
    };

    try {
      const saved = JSON.parse(localStorage.getItem(ORB_POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        applyPos(saved.left, saved.top);
      } else {
        applyPos(window.innerWidth - 68, Math.max(80, Math.round(window.innerHeight * 0.24)));
      }
    } catch {
      applyPos(window.innerWidth - 68, 120);
    }

    const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover');
    const supportsAnchor = Boolean(window.CSS?.supports?.('position-area', 'block-end'));

    const closeOrbQuickMenu = () => {
      const existing = queryShadowById('arc-orb-quick-menu');
      if (!existing) return;
      document.removeEventListener('pointerdown', onOutsideMenuPointer, true);
      document.removeEventListener('keydown', onMenuEsc);
      if (supportsPopover && existing.matches(':popover-open')) {
        try { existing.hidePopover(); } catch { /* ignore */ }
      }
      existing.remove();
    };

    const onOutsideMenuPointer = (e) => {
      const menu = queryShadowById('arc-orb-quick-menu');
      if (!menu) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(menu) || path.includes(badge) || menu.contains(e.target) || badge.contains(e.target)) return;
      closeOrbQuickMenu();
    };

    const onMenuEsc = (e) => {
      if (e.key === 'Escape') closeOrbQuickMenu();
    };

    const openOrbQuickMenu = () => {
      closeOrbQuickMenu();
      const status = controller.getRuntimeStatus();
      const ledger = controller.getActiveLedger();
      const settings = controller.getSettings();
      const curTheme = getThemeById(getCurrentUiThemeId(controller));
      const isTakeoverOn = settings.enabled !== false;
      const pendingCount = status.pendingFloors?.length || 0;
      const isPendingAbnormal = controller.isPendingBacklogAbnormal?.(pendingCount);
      const hasUpdate = Boolean(status.updateInfo?.hasUpdate);
      const rec = controller.getOneClickRecommendation?.() || { recommended: 'new', pendingCount: 0 };
      const oneClickMode = rec.recommended === 'takeover' ? 'takeover' : 'new';
      const oneClickLabel = oneClickMode === 'takeover'
        ? `⚡ 接管旧卡 (${rec.pendingCount || pendingCount}楼)`
        : '🚀 一键开新卡';
      const floorText = ledger ? `#${ledger.lastArchivedFloor}` : '未初始化';

      const menu = document.createElement('div');
      menu.id = 'arc-orb-quick-menu';
      menu.dataset.arcTheme = curTheme.id;
      if (supportsPopover) {
        menu.setAttribute('popover', 'auto');
      }

      menu.innerHTML = `
        <div class="arc-qm-hero" style="--arc-qm-art:url('${escapeHtml(resolveUiAssetUrl(curTheme.bannerRel))}');">
          <div class="arc-qm-hero-top">
            <img class="arc-qm-avatar" src="${escapeHtml(resolveUiAssetUrl('assets/ui-mascot-orb.jpg'))}" alt=""/>
            <div class="arc-qm-hero-meta">
              <strong>狐影笺 · 水位 ${escapeHtml(floorText)}</strong>
              <span>${!isTakeoverOn ? '已暂停 · 零注入' : (isPendingAbnormal ? `待补档 ${pendingCount} 楼` : '已接管 · 运行中')}</span>
            </div>
            ${renderSwitch({
              id: 'arc-qm-toggle-enabled',
              checked: isTakeoverOn,
              ariaLabel: '快捷开关狐影笺接管',
              size: 'sm',
            })}
          </div>
        </div>

        <div class="arc-qm-body">
          ${hasUpdate ? `
            <button type="button" class="arc-qm-btn primary arc-qm-full" id="arc-qm-update">
              <span>⬇️ 发现新版本 · 一键更新</span>
            </button>
          ` : ''}

          <button type="button" class="arc-qm-btn primary arc-qm-full" id="arc-qm-open-ui">
            <span>📖 打开工作台</span>
            ${renderPill('4 页签', 'accent')}
          </button>

          <button type="button" class="arc-qm-btn arc-qm-full" id="arc-qm-oneclick" ${(status.oneClickRunning || status.backfillRunning) ? 'disabled' : ''}>
            <span>${escapeHtml(oneClickLabel)}</span>
          </button>

          <div class="arc-qm-grid">
            <button type="button" class="arc-qm-btn" id="arc-qm-backfill" ${status.backfillRunning ? 'disabled' : ''}>
              <span>▶️ 补档</span>
              ${pendingCount > 0 ? renderPill(String(pendingCount), 'warn') : ''}
            </button>
            <button type="button" class="arc-qm-btn" id="arc-qm-refresh-static">
              <span>🔄 刷快照</span>
            </button>
            <button type="button" class="arc-qm-btn" id="arc-qm-reflect">
              <span>🧠 反思</span>
            </button>
            <button type="button" class="arc-qm-btn" id="arc-qm-epoch-compact">
              <span>📦 压缩</span>
            </button>
            <button type="button" class="arc-qm-btn" id="arc-qm-cycle-theme">
              <span>🎨 <b id="arc-qm-theme-name">${escapeHtml(curTheme.name)}</b></span>
            </button>
            <button type="button" class="arc-qm-btn" id="arc-qm-export-diag">
              <span>🐛 诊断包</span>
            </button>
          </div>
          <div class="arc-qm-msg" id="arc-qm-msg" style="display:none;"></div>
        </div>
      `;

      (getShadowContainer() || document.body).appendChild(menu);

      if (supportsPopover) {
        menu.addEventListener('toggle', ev => {
          if (ev.newState === 'closed') {
            setTimeout(() => {
              if (!menu.matches(':popover-open')) menu.remove();
            }, 180);
          }
        });
        try { menu.showPopover(); } catch { /* ignore */ }
      }

      if (!supportsAnchor) {
        const rect = badge.getBoundingClientRect();
        const mRect = menu.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        let left = rect.left + rect.width / 2 > vw / 2 ? rect.left - mRect.width - 10 : rect.right + 10;
        if (left < 10) left = Math.max(10, Math.min(vw - mRect.width - 10, rect.left));
        if (left + mRect.width > vw - 10) left = Math.max(10, vw - mRect.width - 10);
        let top = rect.top + rect.height / 2 > vh / 2 ? rect.bottom - mRect.height : rect.top;
        top = Math.max(10, Math.min(vh - mRect.height - 10, top));
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
      }

      const setMsg = (txt) => {
        const msgEl = menu.querySelector('#arc-qm-msg');
        if (!msgEl) return;
        msgEl.style.display = txt ? 'block' : 'none';
        msgEl.textContent = txt || '';
      };

      menu.querySelector('#arc-qm-toggle-enabled')?.addEventListener('change', (e) => {
        const nextEnabled = Boolean(e.target?.checked);
        controller.updateSettings({ enabled: nextEnabled });
        syncEntryPointVisibility();
        setMsg(nextEnabled ? '🟢 已开启狐影笺接管' : '⏸️ 已暂停接管（零注入）');
      });

      menu.querySelector('#arc-qm-update')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在拉取更新...');
        const res = await controller.installPluginUpdate();
        if (res?.ok && res.updated) {
          setMsg('更新完成，即将自动刷新...');
          setTimeout(() => { void hardReloadAfterUpdate?.(); }, 900);
          return;
        }
        setMsg(res?.ok ? res.message : `❌ ${res?.error || '更新失败'}`);
        btn.disabled = false;
      });

      menu.querySelector('#arc-qm-open-ui')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeOrbQuickMenu();
        setTimeout(() => { void openWorkbench?.(); }, 20);
      });

      menu.querySelector('#arc-qm-oneclick')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在启动一键流程...');
        try {
          const res = await controller.runOneClickSetup({
            mode: oneClickMode,
            batchSize: 20,
            onProgress: p => setMsg(`⏳ [${p.current}/${p.total}] ${p.label}`),
          });
          setMsg(res?.ok ? res.summary : `❌ ${res?.error || '流程未完成'}`);
        } catch (err) {
          setMsg(`❌ ${err?.message || err}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-backfill')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在补档...');
        try {
          await controller.runBackfill({ batchSize: 20 });
          setMsg(`✅ 补档完成（待归档 ${controller.getRuntimeStatus().pendingFloors?.length || 0}）`);
        } catch (err) {
          setMsg(`❌ ${err?.message || err}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-refresh-static')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const snap = await controller.refreshStaticPrefix();
          setMsg(snap ? `✅ 快照已刷新 (${snap.tokenEstimate ?? 0}t)` : '⚠️ 无活跃账本');
        } catch (err) {
          setMsg(`❌ ${err?.message || err}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-reflect')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在反思...');
        try {
          const res = await controller.runManualReflector({ onlyTouchedPeers: true });
          setMsg(res?.error ? `❌ ${res.error}` : (res?.ran ? `✅ 反思完成（更新 ${res.updatedRelations || 0} 条）` : 'ℹ️ 暂无新角色需反思'));
        } catch (err) {
          setMsg(`❌ ${err?.message || err}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-epoch-compact')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        setMsg('⏳ 正在压缩篇章...');
        try {
          const res = await controller.runManualEpochCompaction();
          setMsg(res?.error ? `❌ ${res.error}` : (res?.ran ? `✅ 已生成 ${res.createdEpochId || '新篇章'}` : 'ℹ️ 未达压缩阈值'));
        } catch (err) {
          setMsg(`❌ ${err?.message || err}`);
        } finally {
          btn.disabled = false;
        }
      });

      menu.querySelector('#arc-qm-cycle-theme')?.addEventListener('click', () => {
        const curIdx = UI_THEMES.findIndex(t => t.id === getCurrentUiThemeId(controller));
        const next = UI_THEMES[(curIdx + 1) % UI_THEMES.length];
        setUiTheme(controller, next.id);
        menu.dataset.arcTheme = next.id;
        const hero = menu.querySelector('.arc-qm-hero');
        if (hero) hero.style.setProperty('--arc-qm-art', `url('${resolveUiAssetUrl(next.bannerRel)}')`);
        const nameEl = menu.querySelector('#arc-qm-theme-name');
        if (nameEl) nameEl.textContent = next.name;
        setMsg(`🎨 已切换至「${next.name}」`);
      });

      menu.querySelector('#arc-qm-export-diag')?.addEventListener('click', async () => {
        const bundle = controller.exportDiagnosticBundle?.({ buildId });
        const dl = downloadJsonFile(`foxfolio-diag-${Date.now()}.json`, bundle);
        const cp = await copyTextToClipboard(JSON.stringify(bundle, null, 2));
        setMsg(dl.ok ? `✅ 已下载诊断包 (${dl.sizeKb} KB)` : (cp ? '✅ 已复制诊断 JSON' : '❌ 导出失败'));
      });

      if (!supportsPopover) {
        setTimeout(() => {
          document.addEventListener('pointerdown', onOutsideMenuPointer, true);
          document.addEventListener('keydown', onMenuEsc);
        }, 0);
      }
    };

    let dragging = false;
    let moved = false;
    let justDragged = false;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    badge.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragging = true;
      moved = false;
      justDragged = false;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      const rect = badge.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      badge.classList.add('dragging');
      badge.setPointerCapture?.(pointerId);
    });

    badge.addEventListener('pointermove', (e) => {
      if (!dragging || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 6) {
        moved = true;
        closeOrbQuickMenu();
      }
      if (moved) applyPos(origLeft + dx, origTop + dy);
    });

    const finishPointer = (e) => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      badge.classList.remove('dragging');
      try { badge.releasePointerCapture?.(pointerId); } catch { /* ignore */ }
      pointerId = null;
      if (moved) {
        justDragged = true;
        setTimeout(() => { justDragged = false; }, 220);
        const rect = badge.getBoundingClientRect();
        const saved = applyPos(rect.left, rect.top);
        try { localStorage.setItem(ORB_POS_KEY, JSON.stringify(saved)); } catch { /* ignore */ }
      }
    };

    badge.addEventListener('pointerup', finishPointer);
    badge.addEventListener('pointercancel', finishPointer);
    badge.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (justDragged) return;
      if (queryShadowById('arc-orb-quick-menu')) closeOrbQuickMenu();
      else openOrbQuickMenu();
    });
    window.addEventListener('resize', () => {
      closeOrbQuickMenu();
      const rect = badge.getBoundingClientRect();
      applyPos(rect.left, rect.top);
    });

    (getShadowContainer() || document.body).appendChild(badge);
    syncEntryPointVisibility();
  }

  function mountWandMenuEntry(attempt = 0) {
    if (document.getElementById('arc-ledger-wand-item')) {
      syncEntryPointVisibility();
      return;
    }
    const menu = document.getElementById('extensionsMenu');
    if (!menu) {
      if (attempt < 25) setTimeout(() => mountWandMenuEntry(attempt + 1), 400);
      return;
    }
    const item = document.createElement('div');
    item.id = 'arc-ledger-wand-item';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.title = '打开狐影笺 · FoxFolio 工作台';
    item.innerHTML = `<i class="fa-solid fa-book-open"></i><span>狐影笺 · FoxFolio</span>`;
    item.addEventListener('click', () => {
      menu.style.display = 'none';
      void openWorkbench?.();
    });
    menu.appendChild(item);
    syncEntryPointVisibility();
  }

  function mountExtensionSettingsDrawer(attempt = 0) {
    if (document.getElementById('arc-ledger-ext-drawer')) {
      syncEntryPointVisibility();
      return;
    }
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) {
      if (attempt < 25) setTimeout(() => mountExtensionSettingsDrawer(attempt + 1), 400);
      return;
    }

    const wrapper = document.createElement('div');
    wrapper.id = 'arc-ledger-ext-drawer';
    wrapper.className = 'extension_container';
    wrapper.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>📖 狐影笺 · FoxFolio</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="padding:8px 4px;">
          <div id="arc-ext-status-line" style="font-size:12px;opacity:0.85;margin-bottom:8px;">状态：就绪</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
            <button type="button" class="menu_button menu_button_icon" id="arc-ext-open-btn">
              <i class="fa-solid fa-book-open"></i>
              <span>打开狐影笺工作台</span>
            </button>
            <button type="button" class="menu_button menu_button_icon" id="arc-ext-check-update">
              <i class="fa-solid fa-rotate"></i>
              <span>检查/更新插件</span>
            </button>
          </div>
          <label class="checkbox_label" style="margin-bottom:4px;">
            <input type="checkbox" id="arc-ext-enabled" checked/>
            <span>启用狐影笺接管（关闭后零注入、不干预对话）</span>
          </label>
          <label class="checkbox_label" style="margin-bottom:4px;">
            <input type="checkbox" id="arc-ext-show-orb" checked/>
            <span>显示悬浮玉狐球</span>
          </label>
          <label class="checkbox_label" style="margin-bottom:4px;">
            <input type="checkbox" id="arc-ext-show-wand" checked/>
            <span>在魔法棒菜单显示入口</span>
          </label>
          <div style="font-size:11px;opacity:0.7;">悬浮球与魔法棒入口至少保留一个；此扩展面板入口始终保留。</div>
        </div>
      </div>
    `;

    container.appendChild(wrapper);

    wrapper.querySelector('#arc-ext-open-btn')?.addEventListener('click', () => { void openWorkbench?.(); });
    wrapper.querySelector('#arc-ext-enabled')?.addEventListener('change', (e) => {
      controller.updateSettings({ enabled: Boolean(e.target?.checked) });
      syncEntryPointVisibility();
    });
    wrapper.querySelector('#arc-ext-check-update')?.addEventListener('click', async () => {
      const line = document.getElementById('arc-ext-status-line');
      if (line) line.textContent = '状态：正在检查更新...';
      const info = await controller.checkForPluginUpdate({ force: true });
      if (!info?.ok) {
        if (line) line.textContent = `状态：检查失败 (${info?.error || '未知错误'})`;
      } else if (info.hasUpdate) {
        if (line) line.textContent = '状态：发现新版本，正在拉取更新...';
        const up = await controller.installPluginUpdate();
        if (up?.ok && up.updated) {
          if (line) line.textContent = '状态：更新完成，正在自动刷新...';
          setTimeout(() => { void hardReloadAfterUpdate?.(); }, 900);
          return;
        }
        if (line) line.textContent = `状态：${up?.ok ? up.message : (up?.error || '更新失败')}`;
      } else {
        if (line) line.textContent = `状态：已是最新版${info.currentCommitHash ? ` (${info.currentCommitHash.slice(0, 7)})` : ''}`;
      }
    });

    const handleDrawerToggle = (e) => {
      const orbChk = wrapper.querySelector('#arc-ext-show-orb');
      const wandChk = wrapper.querySelector('#arc-ext-show-wand');
      if (orbChk && wandChk && !orbChk.checked && !wandChk.checked) {
        e.target.checked = true;
        showToast('悬浮球与魔法棒快捷入口至少保留一个', 'warn');
        return;
      }
      controller.updateSettings({
        showFloatingOrb: Boolean(orbChk?.checked),
        showWandMenuEntry: Boolean(wandChk?.checked),
      });
      syncEntryPointVisibility();
    };
    wrapper.querySelector('#arc-ext-show-orb')?.addEventListener('change', handleDrawerToggle);
    wrapper.querySelector('#arc-ext-show-wand')?.addEventListener('change', handleDrawerToggle);

    controller.subscribeStatus((st) => {
      const line = document.getElementById('arc-ext-status-line');
      if (line) {
        const abnormal = controller.isPendingBacklogAbnormal?.(st?.pendingFloors?.length || 0);
        line.textContent = `状态：${st?.label || '就绪'}${abnormal ? ` · 待归档 ${st.pendingFloors.length} 楼` : ''}`;
      }
    });

    syncEntryPointVisibility();
  }

  controller.subscribeStatus(updateTopbarBadge);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      mountFloatingOrb();
      mountWandMenuEntry();
      mountExtensionSettingsDrawer();
    }, { once: true });
  } else {
    mountFloatingOrb();
    mountWandMenuEntry();
    mountExtensionSettingsDrawer();
  }

  return { syncEntryPointVisibility, updateTopbarBadge };
}
