/**
 * FoxFolio Native <dialog> Sheet Kit, Accessible Tactile Switches & Helpers
 * Follows Modern Web Guidance: native <dialog> showModal(), closedby="any" with
 * Safari pointer-rect fallback, @starting-style + data-closing exit fallback,
 * accessible role="switch", and zero host scroll pollution.
 *
 * Pure Vanilla ES Module (Node-safe for pure HTML helpers).
 */

import { escapeHtml, getCurrentUiThemeId, resolveUiThemeId } from './themes.js';
import { getShadowContainer, getShadowRoot, queryShadowById } from './shadow-host.js';

let supportsDisplayTransitionCache;

function canTransitionDisplay() {
  if (supportsDisplayTransitionCache !== undefined) return supportsDisplayTransitionCache;
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    !window.CSS?.supports?.('transition-behavior', 'allow-discrete') ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransitionCache = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransitionCache;
}

export function supportsTopLayerExit() {
  if (typeof window === 'undefined') return false;
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

export async function closeDialogWithTransition(dialog, returnValue = '') {
  if (!dialog || !dialog.open) return;
  if (dialog.dataset.arcClosingNow === '1') return;
  dialog.dataset.arcClosingNow = '1';

  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    try {
      const animations = typeof dialog.getAnimations === 'function'
        ? dialog.getAnimations({ subtree: true })
        : [];
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map(a => a.finished)),
          new Promise(r => setTimeout(r, 320)),
        ]);
      }
    } catch {
      // ignore animation errors
    }
    dialog.removeAttribute('data-closing');
  }

  delete dialog.dataset.arcClosingNow;
  if (dialog.open) {
    try {
      dialog.close(returnValue);
    } catch {
      dialog.removeAttribute('open');
    }
  }
}

export function installLightDismissFallback(dialog, onCloseRequest = null) {
  if (typeof window === 'undefined' || !dialog) return;
  if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
    return;
  }
  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e)) {
      pressedOutside = false;
      if (typeof onCloseRequest === 'function') {
        onCloseRequest();
      } else {
        void closeDialogWithTransition(dialog);
      }
    } else {
      pressedOutside = false;
    }
  });
}

export function renderSwitch({
  id = '',
  checked = false,
  label = '',
  ariaLabel = '',
  disabled = false,
  dataAttrs = null,
  size = 'md',
  className = '',
} = {}) {
  const idAttr = id ? ` id="${escapeHtml(id)}"` : '';
  const checkedAttr = checked ? ' checked' : '';
  const disabledAttr = disabled ? ' disabled' : '';
  const ariaAttr = ariaLabel ? ` aria-label="${escapeHtml(ariaLabel)}"` : '';
  let dataStr = '';
  if (dataAttrs && typeof dataAttrs === 'object') {
    for (const [k, v] of Object.entries(dataAttrs)) {
      if (v === undefined || v === null) continue;
      const kebab = String(k).replace(/([A-Z])/g, '-$1').toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (!kebab) continue;
      dataStr += ` data-${kebab}="${escapeHtml(v)}"`;
    }
  }
  const sizeClass = size === 'lg' ? ' arc-switch-lg' : (size === 'sm' ? ' arc-switch-sm' : '');
  const extraClass = className ? ` ${escapeHtml(className)}` : '';
  const labelSpan = label ? `<span class="arc-switch-label">${escapeHtml(label)}</span>` : '';
  return `<label class="arc-switch${sizeClass}${extraClass}${disabled ? ' is-disabled' : ''}">${labelSpan}<input type="checkbox" role="switch" class="arc-switch-input"${idAttr}${checkedAttr}${disabledAttr}${ariaAttr}${dataStr}/><span class="arc-switch-track" aria-hidden="true"><span class="arc-switch-glow"></span><span class="arc-switch-thumb"></span></span></label>`;
}

export function renderPill(text, tone = 'muted', extraClass = '') {
  const safeTone = ['ok', 'warn', 'danger', 'muted', 'accent'].includes(tone) ? tone : 'muted';
  const cls = extraClass ? ` ${escapeHtml(extraClass)}` : '';
  return `<span class="arc-pill ${safeTone}${cls}">${escapeHtml(text)}</span>`;
}

export function renderSegmentedControl({
  id = '',
  ariaLabel = '切换视图',
  options = [],
  activeValue = '',
  dataAttr = 'seg',
  extraClass = '',
} = {}) {
  const idAttr = id ? ` id="${escapeHtml(id)}"` : '';
  const safeAttr = String(dataAttr || 'seg').replace(/([A-Z])/g, '-$1').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'seg';
  const cls = extraClass ? ` ${escapeHtml(extraClass)}` : '';
  const btns = (Array.isArray(options) ? options : []).map(opt => {
    const val = String(opt?.value ?? '');
    const isActive = val === String(activeValue ?? '');
    const badge = opt?.badge !== undefined && opt?.badge !== '' && opt?.badge !== null
      ? `<span class="arc-seg-badge">${escapeHtml(opt.badge)}</span>`
      : '';
    return `<button type="button" class="arc-seg-btn arc-mode-seg-btn${isActive ? ' active' : ''}" data-${safeAttr}="${escapeHtml(val)}" aria-pressed="${isActive ? 'true' : 'false'}"><span>${escapeHtml(opt?.label ?? val)}</span>${badge}</button>`;
  }).join('');
  return `<div class="arc-seg${cls}" role="group" aria-label="${escapeHtml(ariaLabel)}"${idAttr}>${btns}</div>`;
}

let toastTimer = null;

export function showToast(message, tone = 'info', durationMs = 2600) {
  if (typeof document === 'undefined' || !document.body) return;
  const text = String(message || '').trim();
  if (!text) return;

  const mountHost = getShadowContainer() || document.body;
  let el = queryShadowById('arc-floating-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'arc-floating-toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    try {
      if (typeof el.showPopover === 'function') {
        el.setAttribute('popover', 'manual');
      }
    } catch {
      // Popover API unavailable
    }
    mountHost.appendChild(el);
  }
  const safeTone = ['info', 'ok', 'warn', 'error'].includes(tone) ? tone : 'info';
  el.className = `arc-toast ${safeTone} visible`;
  el.dataset.arcTheme = getCurrentUiThemeId();
  el.textContent = text;

  // Promote toast into Top Layer above any open <dialog>.showModal()
  try {
    if (typeof el.showPopover === 'function') {
      try { el.hidePopover(); } catch { /* not open yet */ }
      el.showPopover();
    } else {
      const sr = getShadowRoot();
      const openDialogs = sr ? sr.querySelectorAll('dialog[open]') : document.querySelectorAll('dialog[open]');
      const topHost = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : mountHost;
      if (el.parentElement !== topHost) topHost.appendChild(el);
    }
  } catch {
    // Fallback to normal flow
  }

  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el?.classList.remove('visible');
    try {
      if (typeof el?.hidePopover === 'function') el.hidePopover();
    } catch {
      // ignore
    }
  }, Math.max(1200, Number(durationMs) || 2600));
}

export async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  if (!str) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    if (typeof document === 'undefined' || !document.body) return false;
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function downloadJsonFile(filename, objOrString) {
  try {
    const jsonText = typeof objOrString === 'string'
      ? objOrString
      : JSON.stringify(objOrString, null, 2);
    const sizeKb = Math.max(1, Math.round(jsonText.length / 1024));
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document === 'undefined') {
      return { ok: false, sizeKb, error: '当前环境不支持文件下载' };
    }
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return { ok: true, filename, sizeKb };
  } catch (err) {
    return { ok: false, sizeKb: 0, error: err?.message || '下载失败' };
  }
}

let sheetSeq = 0;

/**
 * Opens a responsive native <dialog> (Bottom Sheet on mobile, centered modal on desktop).
 */
export function openSheetDialog({
  id = '',
  title = '',
  subtitle = '',
  wide = false,
  fullscreenMobile = false,
  themeId = '',
  bodyHtml = '',
  footerHtml = '',
  onMount = null,
  onClose = null,
} = {}) {
  if (typeof document === 'undefined' || !document.body) {
    return null;
  }

  const sheetId = id || `arc-sheet-${++sheetSeq}`;
  const existing = queryShadowById(sheetId);
  if (existing) {
    try {
      if (existing.open) existing.close();
    } catch {
      // ignore
    }
    existing.remove();
  }

  const titleId = `${sheetId}-title`;
  const dialog = document.createElement('dialog');
  dialog.id = sheetId;
  dialog.className = `arc-sheet-dialog${wide ? ' is-wide' : ''}${fullscreenMobile ? ' is-full-mobile' : ''}`;
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', titleId);
  dialog.dataset.arcTheme = resolveUiThemeId(themeId || document.documentElement?.dataset?.arcTheme || getCurrentUiThemeId());

  dialog.innerHTML = `
    <div class="arc-sheet-surface">
      <div class="arc-sheet-handle" aria-hidden="true"><span></span></div>
      <header class="arc-sheet-header">
        <div class="arc-sheet-head-text">
          <h1 id="${escapeHtml(titleId)}" class="arc-sheet-title">${escapeHtml(title)}</h1>
          ${subtitle ? `<p class="arc-sheet-subtitle">${escapeHtml(subtitle)}</p>` : ''}
        </div>
        <button type="button" class="arc-icon-btn arc-sheet-close" aria-label="关闭弹窗" title="关闭 (Esc)">✕</button>
      </header>
      <div class="arc-sheet-body">${bodyHtml}</div>
      ${footerHtml ? `<footer class="arc-sheet-footer">${footerHtml}</footer>` : ''}
    </div>
  `;

  const mountHost = getShadowContainer() || document.body;
  mountHost.appendChild(dialog);

  const requestClose = (retVal = '') => {
    void closeDialogWithTransition(dialog, retVal);
  };

  dialog.querySelector('.arc-sheet-close')?.addEventListener('click', () => requestClose('close'));
  dialog.addEventListener('cancel', (ev) => {
    if (!supportsTopLayerExit()) {
      ev.preventDefault();
      requestClose('cancel');
    }
  });
  installLightDismissFallback(dialog, () => requestClose('backdrop'));

  dialog.addEventListener('close', () => {
    const rv = dialog.returnValue || '';
    dialog.returnValue = '';
    try {
      onClose?.(rv);
    } finally {
      setTimeout(() => {
        if (!dialog.open) dialog.remove();
      }, 240);
    }
  });

  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }

  const api = {
    dialog,
    bodyEl: dialog.querySelector('.arc-sheet-body'),
    footerEl: dialog.querySelector('.arc-sheet-footer'),
    close: requestClose,
    setTitle: (nextTitle, nextSub = undefined) => {
      const tEl = dialog.querySelector('.arc-sheet-title');
      if (tEl) tEl.textContent = String(nextTitle ?? '');
      if (nextSub !== undefined) {
        const sEl = dialog.querySelector('.arc-sheet-subtitle');
        if (sEl) sEl.textContent = String(nextSub ?? '');
      }
    },
    setBody: (html) => {
      const b = dialog.querySelector('.arc-sheet-body');
      if (b) b.innerHTML = html;
    },
    setFooter: (html) => {
      const surface = dialog.querySelector('.arc-sheet-surface');
      let f = dialog.querySelector('.arc-sheet-footer');
      if (!html) {
        f?.remove();
        api.footerEl = null;
        return;
      }
      if (!f && surface) {
        f = document.createElement('footer');
        f.className = 'arc-sheet-footer';
        surface.appendChild(f);
      }
      if (f) {
        f.innerHTML = html;
        api.footerEl = f;
      }
    },
  };

  if (typeof onMount === 'function') {
    onMount(api);
  }
  return api;
}
