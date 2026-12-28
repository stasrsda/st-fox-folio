/**
 * FoxFolio v3 Reactive Global Banners Component (Preact + Signals TSX)
 *
 * Fine-grained reactive banner strip rendered inside the Workbench header.
 * Updates live via Preact Signals without re-rendering the active tab body.
 */

import { render } from 'preact';
import {
  statusSignal,
  settingsSignal,
  visibleErrorsSignal,
  driftAlertsSignal,
  syncSignalsFromController,
} from '../state.js';

export interface WorkbenchBannersProps {
  controller: Record<string, any>;
  ctx?: Record<string, any> | null;
  hardReloadAfterUpdate?: (() => Promise<void> | void) | null;
  onRefresh?: () => void;
  onToast?: (msg: string, level?: string) => void;
  onCopyText?: (text: string) => Promise<boolean>;
}

export function WorkbenchBanners({
  controller,
  ctx = null,
  hardReloadAfterUpdate = null,
  onRefresh,
  onToast,
  onCopyText,
}: WorkbenchBannersProps) {
  const status = statusSignal.value || {};
  const settings = settingsSignal.value || {};
  const errs = visibleErrorsSignal.value || [];
  const driftAlerts = driftAlertsSignal.value || [];

  const dirtyFloors = Array.isArray((status as any).dirtyFloors) ? (status as any).dirtyFloors as number[] : [];
  const showDirty = !(status as any).dirtyBannerIgnored && dirtyFloors.length > 0;
  const earliestDirty = showDirty ? Math.min(...dirtyFloors) : 0;
  const hasM0Legacy = Boolean(ctx?.chatMetadata?.arcLedger && !ctx?.chatMetadata?.arcLedgerV2);

  const notifyMutated = () => {
    syncSignalsFromController(controller);
    onRefresh?.();
  };

  return (
    <>
      {settings.enabled === false && (
        <div class="arc-banner warn">
          <span>⏸️ 狐影笺接管已暂停（当前零注入、不干预对话）</span>
          <button
            type="button"
            class="arc-btn arc-btn-xs primary"
            id="arc-banner-enable-takeover"
            onClick={() => {
              controller.updateSettings?.({ enabled: true });
              onToast?.('✅ 已开启狐影笺接管', 'ok');
              notifyMutated();
            }}
          >
            一键开启接管
          </button>
        </div>
      )}

      {(status as any).updateInfo?.hasUpdate && (
        <div class="arc-banner info">
          <span>⬇️ 发现新版本可用，可一键拉取并自动刷新</span>
          <button
            type="button"
            class="arc-btn arc-btn-xs primary"
            id="arc-banner-install-update"
            onClick={async () => {
              onToast?.('⏳ 正在拉取更新...', 'info');
              const up = await controller.installPluginUpdate?.();
              if (up?.ok && up.updated) {
                onToast?.('✅ 更新完成，即将刷新...', 'ok');
                if (typeof hardReloadAfterUpdate === 'function') {
                  setTimeout(() => { void hardReloadAfterUpdate(); }, 700);
                }
              } else {
                onToast?.(up?.ok ? up.message : `❌ ${up?.error || '更新失败'}`, up?.ok ? 'info' : 'error');
              }
            }}
          >
            立即更新
          </button>
        </div>
      )}

      {Boolean(status.conflictState) && (
        <div class="arc-banner warn">
          <span>⚠️ 检测到云端/本地账本版本冲突，请选择保留哪一份</span>
          <div class="arc-btn-group">
            <button
              type="button"
              class="arc-btn arc-btn-xs primary"
              id="arc-conflict-local"
              onClick={async () => {
                await controller.resolveConflict?.('local');
                onToast?.('✅ 已保留本地版本', 'ok');
                notifyMutated();
              }}
            >
              保留本地
            </button>
            <button
              type="button"
              class="arc-btn arc-btn-xs"
              id="arc-conflict-remote"
              onClick={async () => {
                await controller.resolveConflict?.('remote');
                onToast?.('✅ 已采用远端版本', 'ok');
                notifyMutated();
              }}
            >
              采用远端
            </button>
          </div>
        </div>
      )}

      {showDirty && (
        <div class="arc-banner warn">
          <span>
            📝 检测到第 #{earliestDirty} 楼等 {dirtyFloors.length} 层正文被编辑/切换分支，建议从该楼重填
          </span>
          <div class="arc-btn-group">
            <button
              type="button"
              class="arc-btn arc-btn-xs primary"
              id="arc-dirty-refill"
              data-floor={String(earliestDirty)}
              onClick={async () => {
                await controller.triggerTruncateRefill?.(earliestDirty);
                onToast?.(`✂️ 已从第 #${earliestDirty} 楼截断回退`, 'ok');
                notifyMutated();
              }}
            >
              从此楼重填
            </button>
            <button
              type="button"
              class="arc-btn arc-btn-xs"
              id="arc-dirty-ignore"
              onClick={() => {
                controller.dismissDirtyBanner?.();
                notifyMutated();
              }}
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {driftAlerts.length > 0 && (
        <div class="arc-banner warn">
          <span>🛡️ {driftAlerts.map(a => a.message).join('；')}</span>
          <button
            type="button"
            class="arc-btn arc-btn-xs"
            id="arc-dismiss-drift"
            onClick={() => {
              controller.dismissPostDriftAlerts?.();
              notifyMutated();
            }}
          >
            知道了
          </button>
        </div>
      )}

      {Boolean((status as any).hasDeleteUndo) && (
        <div class="arc-banner info">
          <span>↩️ 刚触发过删楼截断，支持一键撤销恢复账本</span>
          <button
            type="button"
            class="arc-btn arc-btn-xs primary"
            id="arc-undo-delete"
            onClick={async () => {
              const ok = await controller.undoLastDeleteTruncate?.();
              onToast?.(ok ? '✅ 已撤回删楼截断' : '⚠️ 无法撤回', ok ? 'ok' : 'warn');
              notifyMutated();
            }}
          >
            撤回截断
          </button>
        </div>
      )}

      {errs.length > 0 && (
        <div class="arc-banner error">
          <span>
            ❌ {errs[errs.length - 1]?.summary || errs[errs.length - 1]?.message || '副模型调用异常'}
            {errs.length > 1 ? `（共 ${errs.length} 条）` : ''}
          </span>
          <div class="arc-btn-group">
            <button
              type="button"
              class="arc-btn arc-btn-xs"
              id="arc-copy-err-json"
              onClick={async () => {
                const payload = JSON.stringify(errs, null, 2);
                const ok = onCopyText ? await onCopyText(payload) : false;
                onToast?.(ok ? '✅ 已复制错误 JSON' : '❌ 复制失败', ok ? 'ok' : 'error');
              }}
            >
              📋 复制错误 JSON
            </button>
            <button
              type="button"
              class="arc-btn arc-btn-xs danger"
              id="arc-clear-errs"
              onClick={() => {
                controller.clearVisibleErrors?.();
                notifyMutated();
              }}
            >
              清除
            </button>
          </div>
        </div>
      )}

      {hasM0Legacy && (
        <div class="arc-banner info">
          <span>🧹 检测到旧版 M0 遗留元数据</span>
          <button
            type="button"
            class="arc-btn arc-btn-xs"
            id="arc-purge-m0"
            onClick={async () => {
              await controller.purgeLegacyMetadata?.();
              onToast?.('✅ 已清理旧版 M0 数据', 'ok');
              notifyMutated();
            }}
          >
            一键清理旧版 M0 数据
          </button>
        </div>
      )}
    </>
  );
}

/**
 * Mounts (or updates) the Preact reactive banners into a target DOM container.
 */
export function mountWorkbenchBanners(container: HTMLElement | null, props: WorkbenchBannersProps): () => void {
  if (!container) return () => {};
  render(<WorkbenchBanners {...props} />, container);
  return () => {
    render(null, container);
  };
}
