/**
 * FoxFolio UI Theme Registry & Shared Pure Utilities
 * Pure Vanilla ES Module (Node-safe, zero runtime dependencies).
 */

import { applyShadowTheme } from './shadow-host.js';

export const UI_THEME_STORAGE_KEY = 'arc_ledger_v2_ui_theme';

export const UI_THEMES = Object.freeze([
  Object.freeze({
    id: 'ivory_jade',
    name: '玉狐素笺',
    mode: '浅色',
    colorScheme: 'light',
    desc: '净白宣纸 · 玉青金箔轻绘',
    switchDesc: '玉青金芒流光开关',
    bannerRel: 'assets/ui-banner-ivory.jpg',
    mascotRel: 'assets/ui-mascot-orb.jpg',
    swatch: ['#fcfbf7', '#2f6858', '#c89b4b'],
  }),
  Object.freeze({
    id: 'midnight_star',
    name: '玄夜星笺',
    mode: '深色',
    colorScheme: 'dark',
    desc: '深靛夜空 · 金月星辉轻绘',
    switchDesc: '星夜金月微光开关',
    bannerRel: 'assets/ui-banner-midnight.jpg',
    mascotRel: 'assets/ui-mascot-orb.jpg',
    swatch: ['#111622', '#263452', '#dfb86c'],
  }),
  Object.freeze({
    id: 'crimson_sakura',
    name: '绯樱暮雪',
    mode: '深色',
    colorScheme: 'dark',
    desc: '暖黑漆器 · 暮樱金缮轻绘',
    switchDesc: '绯樱暖焰流光开关',
    bannerRel: 'assets/ui-banner-sakura.jpg',
    mascotRel: 'assets/ui-mascot-orb.jpg',
    swatch: ['#171115', '#522534', '#e38a8c'],
  }),
  Object.freeze({
    id: 'ink_bamboo',
    name: '墨竹水韵',
    mode: '浅色',
    colorScheme: 'light',
    desc: '清雅青瓷 · 极简护眼水墨',
    switchDesc: '烟雨青瓷淡墨开关',
    bannerRel: 'assets/theme-ink-bamboo.jpg',
    mascotRel: 'assets/ui-mascot-orb.jpg',
    swatch: ['#f5f7f6', '#2e5954', '#7e9c92'],
  }),
  Object.freeze({
    id: 'cyber_nebula',
    name: '星辉秘境',
    mode: '深色',
    colorScheme: 'dark',
    desc: '深空青紫 · 现代极光终端',
    switchDesc: '青紫极光脉冲开关',
    bannerRel: 'assets/theme-cyber-nebula.jpg',
    mascotRel: 'assets/ui-mascot-orb.jpg',
    swatch: ['#0d121c', '#266a78', '#8b7cf6'],
  }),
]);

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function resolveUiAssetUrl(relPath) {
  const clean = String(relPath || '').replace(/^\.?\//, '');
  try {
    const base = String(import.meta.url || '').replace(/\/(?:dist\/[^/?#]+|src\/[^?#]+|index\.js)(?:[?#].*)?$/, '/');
    return new URL(clean, base || import.meta.url).href;
  } catch {
    return `./${clean}`;
  }
}

export function resolveUiThemeId(raw) {
  const id = String(raw || '').trim();
  return UI_THEMES.some(t => t.id === id) ? id : 'ivory_jade';
}

export function getThemeById(raw) {
  const id = resolveUiThemeId(raw);
  return UI_THEMES.find(t => t.id === id) || UI_THEMES[0];
}

export function getCurrentUiThemeId(controller = null) {
  const fromSettings = controller?.getSettings?.()?.uiTheme;
  if (fromSettings && UI_THEMES.some(t => t.id === fromSettings)) return fromSettings;
  try {
    if (typeof localStorage !== 'undefined') {
      const cached = localStorage.getItem(UI_THEME_STORAGE_KEY);
      if (cached && UI_THEMES.some(t => t.id === cached)) return cached;
    }
  } catch {
    // ignore storage access errors
  }
  return 'ivory_jade';
}

export function applyUiTheme(themeId) {
  const valid = resolveUiThemeId(themeId);
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.arcTheme = valid;
    for (const el of document.querySelectorAll('#arc-ledger-modal, .arc-sheet-dialog, #arc-orb-quick-menu')) {
      el.dataset.arcTheme = valid;
    }
    applyShadowTheme(valid);
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(UI_THEME_STORAGE_KEY, valid);
    }
  } catch {
    // ignore
  }
  return valid;
}

export function setUiTheme(controller, themeId) {
  const valid = applyUiTheme(themeId);
  controller?.updateSettings?.({ uiTheme: valid });
  return valid;
}
