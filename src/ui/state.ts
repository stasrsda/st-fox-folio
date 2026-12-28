/**
 * FoxFolio v3 Reactive UI State Store (@preact/signals)
 *
 * Bridges the core controller's status/ledger/settings snapshots into fine-grained
 * Preact Signals so UI components update only changed DOM nodes without losing
 * input focus or scroll position.
 */

import { signal, batch } from '@preact/signals';
import type { RuntimeStatus, ExtensionSettings, Ledger, PostDriftAlert } from '../types/index.js';

export interface VisibleErrorItem {
  slot?: string;
  summary?: string;
  message?: string;
  timestamp?: number;
}

export const statusSignal = signal<Partial<RuntimeStatus>>({});
export const settingsSignal = signal<Partial<ExtensionSettings>>({});
export const ledgerSignal = signal<Ledger | null>(null);
export const visibleErrorsSignal = signal<VisibleErrorItem[]>([]);
export const driftAlertsSignal = signal<PostDriftAlert[]>([]);
export const activeTabSignal = signal<'hub' | 'memory' | 'peers' | 'world'>('hub');
export const themeIdSignal = signal<string>('ivory');
export const uiRevisionSignal = signal<number>(0);

export function syncSignalsFromController(controller: Record<string, any> | null): void {
  if (!controller) return;
  const status = controller.getRuntimeStatus?.() || {};
  const settings = controller.getSettings?.() || {};
  const ledger = controller.getActiveLedger?.() || null;
  const errs = controller.getVisibleErrors?.() || [];

  batch(() => {
    statusSignal.value = { ...status };
    settingsSignal.value = { ...settings };
    ledgerSignal.value = ledger;
    visibleErrorsSignal.value = Array.isArray(errs) ? [...errs] : [];
    driftAlertsSignal.value = Array.isArray(status.postDriftAlerts) ? [...status.postDriftAlerts] : [];
    uiRevisionSignal.value = uiRevisionSignal.value + 1;
  });
}

export function bindControllerToSignals(controller: Record<string, any> | null): () => void {
  if (!controller) return () => {};
  syncSignalsFromController(controller);
  if (typeof controller.subscribeStatus === 'function') {
    return controller.subscribeStatus(() => {
      syncSignalsFromController(controller);
    });
  }
  return () => {};
}
