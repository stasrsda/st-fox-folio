/**
 * FoxFolio v3 Native Shadow DOM Host & Style Isolation Manager
 *
 * Mounts all FoxFolio UI (Floating Orb, Workbench <dialog>, Bottom Sheets, Toasts)
 * inside a single ShadowRoot (`#foxfolio-shadow-host`) with a Shadow-scoped stylesheet link,
 * completely insulating FoxFolio from SillyTavern global theme CSS overrides without
 * duplicating CSS inside the JS bundle.
 */

export const SHADOW_HOST_ID = 'foxfolio-shadow-host';

let cachedHost: HTMLElement | null = null;
let cachedShadowRoot: ShadowRoot | null = null;
let cachedContainer: HTMLElement | null = null;

/**
 * Ensures the persistent Shadow DOM host is attached to `document.body` and styled.
 * Returns `null` safely in headless Node.js environments or DOM mocks without `attachShadow`.
 */
export function ensureShadowHost(themeId = ''): {
  host: HTMLElement;
  shadowRoot: ShadowRoot;
  container: HTMLElement;
} | null {
  if (typeof document === 'undefined' || !document.body) return null;

  if (cachedHost && cachedHost.isConnected && cachedShadowRoot && cachedContainer) {
    if (themeId) {
      cachedContainer.dataset.arcTheme = themeId;
    }
    return { host: cachedHost, shadowRoot: cachedShadowRoot, container: cachedContainer };
  }

  let host = document.getElementById(SHADOW_HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = SHADOW_HOST_ID;
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
    document.body.appendChild(host);
  }

  if (typeof host.attachShadow !== 'function') {
    return null;
  }

  const shadowRoot = host.shadowRoot || host.attachShadow({ mode: 'open' });

  let styleEl = shadowRoot.querySelector('style[data-foxfolio-styles]') as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-foxfolio-styles', '1');
    styleEl.textContent = [
      ':host { all: initial; font-size: 14px; line-height: 1.5; font-family: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }',
      '*, *::before, *::after { box-sizing: border-box; }',
      '.arc-shadow-root { pointer-events: none; max-width: 100%; }',
      '.arc-shadow-root > * { pointer-events: auto; }',
    ].join('\n');
    shadowRoot.appendChild(styleEl);
  }

  let linkEl = shadowRoot.querySelector('link[data-foxfolio-css]') as HTMLLinkElement | null;
  if (!linkEl) {
    linkEl = document.createElement('link');
    linkEl.rel = 'stylesheet';
    linkEl.setAttribute('data-foxfolio-css', '1');
    try {
      const existingDocLink = [...document.querySelectorAll('link[rel="stylesheet"]')].find(
        (el) => (el as HTMLLinkElement).href?.includes('/st-arc-ledger/style.css') || (el as HTMLLinkElement).href?.includes('/st-fox-folio/style.css'),
      ) as HTMLLinkElement | undefined;
      const base = String(import.meta.url || '').replace(/\/(?:dist\/[^/?#]+|src\/[^?#]+|index\.js)(?:[?#].*)?$/, '/');
      linkEl.href = existingDocLink?.href || new URL('style.css', base || import.meta.url).href;
    } catch {
      linkEl.href = './style.css';
    }
    shadowRoot.appendChild(linkEl);
  }

  let container = shadowRoot.querySelector('.arc-shadow-root') as HTMLElement | null;
  if (!container) {
    container = document.createElement('div');
    container.className = 'arc-shadow-root';
    shadowRoot.appendChild(container);
  }

  if (themeId) {
    container.dataset.arcTheme = themeId;
  } else if (document.documentElement?.dataset?.arcTheme) {
    container.dataset.arcTheme = document.documentElement.dataset.arcTheme;
  }

  cachedHost = host;
  cachedShadowRoot = shadowRoot;
  cachedContainer = container;

  return { host, shadowRoot, container };
}

export function getShadowRoot(): ShadowRoot | null {
  return ensureShadowHost()?.shadowRoot || null;
}

export function getShadowContainer(): HTMLElement | null {
  return ensureShadowHost()?.container || (typeof document !== 'undefined' ? document.body : null);
}

export function queryShadowById(id: string): HTMLElement | null {
  if (!id || typeof document === 'undefined') return null;
  const sr = cachedShadowRoot || document.getElementById(SHADOW_HOST_ID)?.shadowRoot || null;
  if (sr) {
    const inShadow = sr.getElementById(id);
    if (inShadow) return inShadow;
  }
  return document.getElementById(id);
}

export function applyShadowTheme(themeId: string): void {
  if (!themeId) return;
  const res = ensureShadowHost(themeId);
  if (res) {
    res.container.dataset.arcTheme = themeId;
    res.shadowRoot.querySelectorAll('dialog').forEach((d) => {
      (d as HTMLElement).dataset.arcTheme = themeId;
    });
  }
}

export function resetShadowHostCacheForTests(): void {
  cachedHost = null;
  cachedShadowRoot = null;
  cachedContainer = null;
}
