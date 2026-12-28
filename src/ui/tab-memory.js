/**
 * FoxFolio Tab 2: Memory (卷宗 — 观察流 | 伏笔线索 | 阶段篇章)
 * Mobile-first readable card stream with clean Edit/Add modals, quote deletion,
 * and per-observation truncate-refill shortcut.
 *
 * Pure Vanilla ES Module (Node-safe).
 */

import { escapeHtml } from './themes.js';
import {
  openSheetDialog,
  renderPill,
  renderSegmentedControl,
  renderSwitch,
  showToast,
} from './dialog-kit.js';
import { deleteObservationQuote, setEntityFieldLock } from '../ledger-store.js';
import { generateShortUid } from '../message-key.js';

const OBS_CAT_ZH = {
  event: '事件',
  interaction: '互动',
  promise: '承诺',
  secret: '秘密',
  state: '状态',
  dialogue: '对话',
  vision: '幻象',
  conflict: '冲突',
};

const FRAME_ZH = {
  present: '主线现实',
  flashback: '回忆闪回',
  dream: '梦境',
  hypothetical: '假设推演',
  ooc: '场外',
};

const THREAD_STATUS_ZH = {
  open: '推进中',
  armed: '待触发',
  dormant: '休眠中',
  resolved: '已回收',
  dropped: '已放弃',
};

function normThreadStatus(st) {
  const v = String(st || 'open').toLowerCase();
  return Object.prototype.hasOwnProperty.call(THREAD_STATUS_ZH, v) ? v : 'open';
}

function displayPeerName(ledger, ctx, pid) {
  if (pid === 'user') return String(ctx?.name1 || '').trim() || '主角';
  return ledger?.peers?.[pid]?.name || pid;
}

function openObservationEditorModal({ obs, ledger, controller, onSaved }) {
  if (!obs || !ledger) return;
  const knownText = Array.isArray(obs.knownBy) ? obs.knownBy.join(', ') : '';
  const isLocked = obs.userLocked === true || (Array.isArray(obs.lockedFields) && obs.lockedFields.includes('fact'));

  openSheetDialog({
    id: `arc-obs-edit-${obs.id}`,
    title: `✏️ 编辑观察 #${obs.sourceFloor ?? '?'}楼`,
    subtitle: `ID: ${obs.id}`,
    bodyHtml: `
      <label class="arc-field">
        <span>客观事实摘要 (fact)</span>
        <textarea class="arc-textarea" id="arc-edit-obs-fact" rows="4">${escapeHtml(obs.fact || '')}</textarea>
      </label>
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>分类</span>
          <select class="arc-select" id="arc-edit-obs-cat">
            ${Object.entries(OBS_CAT_ZH).map(([k, v]) => `<option value="${k}" ${(obs.category || 'event') === k ? 'selected' : ''}>${v} (${k})</option>`).join('')}
          </select>
        </label>
        <label class="arc-field">
          <span>叙事框架 (frame)</span>
          <select class="arc-select" id="arc-edit-obs-frame">
            <option value="present" ${(obs.frame || 'present') === 'present' ? 'selected' : ''}>主线现实 (present)</option>
            <option value="flashback" ${obs.frame === 'flashback' ? 'selected' : ''}>回忆闪回 (flashback)</option>
            <option value="dream" ${obs.frame === 'dream' ? 'selected' : ''}>梦境 (dream)</option>
            <option value="hypothetical" ${obs.frame === 'hypothetical' ? 'selected' : ''}>假设推演 (hypothetical)</option>
            <option value="ooc" ${obs.frame === 'ooc' ? 'selected' : ''}>场外 (ooc)</option>
          </select>
        </label>
      </div>
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>可见边界 (visibility)</span>
          <select class="arc-select" id="arc-edit-obs-vis">
            <option value="spoken" ${(obs.visibility || 'spoken') === 'spoken' ? 'selected' : ''}>公开 spoken</option>
            <option value="private_to_subset" ${obs.visibility === 'private_to_subset' ? 'selected' : ''}>小范围私密 private_to_subset</option>
            <option value="inner_only" ${obs.visibility === 'inner_only' ? 'selected' : ''}>内心独白 inner_only</option>
          </select>
        </label>
        <label class="arc-field">
          <span>显著度 salience (0.0~1.0)</span>
          <input class="arc-input" type="number" step="0.05" min="0" max="1" id="arc-edit-obs-sal" value="${escapeHtml(obs.salience ?? 0.45)}"/>
        </label>
      </div>
      <label class="arc-field">
        <span>知情角色 ID（逗号分隔，主角写 user）</span>
        <input class="arc-input" id="arc-edit-obs-known" value="${escapeHtml(knownText)}"/>
      </label>
      <div class="arc-sheet-row">
        <div class="arc-sheet-row-info">
          <strong>🔒 P0 锁定此条事实</strong>
          <small>锁定后后台自动写档/重填不会覆写该条目</small>
        </div>
        ${renderSwitch({ id: 'arc-edit-obs-lock', checked: isLocked, ariaLabel: 'P0 锁定此条观察' })}
      </div>
    `,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-obs-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-obs-save">💾 保存修改</button>
    `,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-obs-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-obs-save')?.addEventListener('click', async () => {
        const b = sheet.bodyEl;
        const nextFact = b.querySelector('#arc-edit-obs-fact')?.value?.trim() || '';
        if (!nextFact) {
          showToast('事实摘要不能为空', 'warn');
          return;
        }
        obs.fact = nextFact;
        obs.category = b.querySelector('#arc-edit-obs-cat')?.value || 'event';
        obs.frame = b.querySelector('#arc-edit-obs-frame')?.value || 'present';
        obs.visibility = b.querySelector('#arc-edit-obs-vis')?.value || 'spoken';
        const sal = Number(b.querySelector('#arc-edit-obs-sal')?.value);
        if (Number.isFinite(sal)) obs.salience = Math.max(0, Math.min(1, sal));
        const knownRaw = b.querySelector('#arc-edit-obs-known')?.value || '';
        obs.knownBy = knownRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean);

        const wantLock = Boolean(b.querySelector('#arc-edit-obs-lock')?.checked);
        obs.userLocked = wantLock;
        setEntityFieldLock(ledger, 'observation', obs.id, 'fact', obs.fact, wantLock ? { locked: true } : { locked: false });
        ledger.staticPrefixSnapshot = null;
        ledger.updatedAt = Date.now();

        await controller.saveActiveLedger({ immediate: true });
        showToast('✅ 已更新观察记录', 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

function openThreadEditorModal({ thread = null, ledger, controller, onSaved }) {
  const isNew = !thread;
  const target = thread || {
    id: `th_${generateShortUid()}`,
    title: '',
    detail: '',
    type: 'plot_mystery',
    status: 'open',
    involvedPeers: [],
    triggerCues: [],
  };

  openSheetDialog({
    id: `arc-thread-edit-${target.id}`,
    title: isNew ? '➕ 新建伏笔线索' : '✏️ 编辑伏笔线索',
    bodyHtml: `
      <label class="arc-field">
        <span>线索标题</span>
        <input class="arc-input" id="arc-th-title" value="${escapeHtml(target.title || '')}" placeholder="如：药库欠银去向"/>
      </label>
      <label class="arc-field">
        <span>详细说明</span>
        <textarea class="arc-textarea" id="arc-th-detail" rows="4">${escapeHtml(target.detail || '')}</textarea>
      </label>
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>状态</span>
          <select class="arc-select" id="arc-th-status">
            ${Object.entries(THREAD_STATUS_ZH).map(([k, v]) => `<option value="${k}" ${normThreadStatus(target.status) === k ? 'selected' : ''}>${v}</option>`).join('')}
          </select>
        </label>
        <label class="arc-field">
          <span>类型</span>
          <input class="arc-input" id="arc-th-type" value="${escapeHtml(target.type || 'plot_mystery')}"/>
        </label>
      </div>
      <label class="arc-field">
        <span>触发关键词（逗号分隔）</span>
        <input class="arc-input" id="arc-th-cues" value="${escapeHtml((target.triggerCues || []).join(', '))}"/>
      </label>
      <label class="arc-field">
        <span>涉及角色 ID（逗号分隔）</span>
        <input class="arc-input" id="arc-th-peers" value="${escapeHtml((target.involvedPeers || []).join(', '))}"/>
      </label>
    `,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-th-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-th-save">💾 保存</button>
    `,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-th-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-th-save')?.addEventListener('click', async () => {
        const b = sheet.bodyEl;
        const title = b.querySelector('#arc-th-title')?.value?.trim() || '';
        if (!title) {
          showToast('请填写线索标题', 'warn');
          return;
        }
        target.title = title;
        target.detail = b.querySelector('#arc-th-detail')?.value?.trim() || '';
        target.status = normThreadStatus(b.querySelector('#arc-th-status')?.value);
        target.type = b.querySelector('#arc-th-type')?.value?.trim() || 'plot_mystery';
        target.triggerCues = (b.querySelector('#arc-th-cues')?.value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
        target.involvedPeers = (b.querySelector('#arc-th-peers')?.value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);

        if (isNew) {
          if (!Array.isArray(ledger.threads)) ledger.threads = [];
          ledger.threads.push(target);
        }
        await controller.saveActiveLedger({ immediate: true });
        showToast(isNew ? '✅ 已新建伏笔线索' : '✅ 已保存伏笔线索', 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

export function renderMemoryTab({
  container,
  controller,
  ctx = null,
  ledger = null,
  uiState = {},
  onRefresh = null,
} = {}) {
  if (!container || !controller) return;
  if (!ledger) {
    container.innerHTML = `<div class="arc-empty-card">当前暂无活跃账本（请先打开单人角色卡对话，或在中枢页点击一键开新卡）</div>`;
    return;
  }

  const subTab = uiState.memorySubTab || 'observations'; // 'observations' | 'threads' | 'epochs'
  const obsList = Array.isArray(ledger.observations) ? ledger.observations : [];
  const threadsList = Array.isArray(ledger.threads) ? ledger.threads : [];
  const epochsList = Array.isArray(ledger.epochs) ? ledger.epochs : [];
  const sagasList = Array.isArray(ledger.sagas) ? ledger.sagas : [];
  const openThreadCount = threadsList.filter(t => ['open', 'armed'].includes(normThreadStatus(t.status))).length;

  const segHtml = `
    <div class="arc-subnav-bar">
      ${renderSegmentedControl({
        id: 'arc-memory-seg',
        ariaLabel: '卷宗分类',
        activeValue: subTab,
        dataAttr: 'memSeg',
        options: [
          { value: 'observations', label: '观察流', badge: String(obsList.length) },
          { value: 'threads', label: '伏笔线索', badge: openThreadCount > 0 ? String(openThreadCount) : String(threadsList.length) },
          { value: 'epochs', label: '阶段篇章', badge: String(epochsList.length + sagasList.length) },
          { value: 'chronicle', label: '📜 编年史', badge: '' },
        ],
      })}
    </div>
  `;

  let bodyHtml = '';

  if (subTab === 'observations') {
    const qFloor = String(uiState.obsFloorFilter || '').trim();
    const qCat = uiState.obsCatFilter || 'ALL';
    const qFrame = uiState.obsFrameFilter || 'ALL';
    const qText = String(uiState.obsSearch || '').trim().toLowerCase();
    const onlyActive = Boolean(uiState.obsOnlyActive);

    const filtered = obsList.filter(o => {
      if (!o) return false;
      if (onlyActive && o.archived) return false;
      if (qFloor && String(o.sourceFloor ?? '') !== qFloor) return false;
      if (qCat !== 'ALL' && (o.category || 'event') !== qCat) return false;
      if (qFrame !== 'ALL' && (o.frame || 'present') !== qFrame) return false;
      if (qText) {
        const hay = `${o.fact || ''} ${(o.knownBy || []).map(pid => displayPeerName(ledger, ctx, pid)).join(' ')}`.toLowerCase();
        if (!hay.includes(qText)) return false;
      }
      return true;
    }).slice().reverse();

    const categories = [...new Set(obsList.map(o => o?.category).filter(Boolean))];

    bodyHtml = `
      <div class="arc-filter-bar">
        <input class="arc-input arc-filter-search" type="search" id="arc-obs-search" placeholder="搜索事实或知情角色..." value="${escapeHtml(uiState.obsSearch || '')}"/>
        <input class="arc-input arc-filter-floor" type="number" id="arc-obs-floor" placeholder="楼层" value="${escapeHtml(qFloor)}"/>
        <select class="arc-select arc-filter-select" id="arc-obs-cat" aria-label="按分类筛选">
          <option value="ALL" ${qCat === 'ALL' ? 'selected' : ''}>全部分类</option>
          ${categories.map(c => `<option value="${escapeHtml(c)}" ${qCat === c ? 'selected' : ''}>${escapeHtml(OBS_CAT_ZH[c] || c)}</option>`).join('')}
        </select>
        <select class="arc-select arc-filter-select" id="arc-obs-frame" aria-label="按叙事框架筛选">
          <option value="ALL" ${qFrame === 'ALL' ? 'selected' : ''}>全部框架</option>
          ${Object.entries(FRAME_ZH).map(([k, v]) => `<option value="${k}" ${qFrame === k ? 'selected' : ''}>${v}</option>`).join('')}
        </select>
        <label class="arc-inline-check">
          <input type="checkbox" id="arc-obs-only-active" ${onlyActive ? 'checked' : ''}/>
          <span>仅看未归档</span>
        </label>
      </div>

      ${filtered.length === 0
        ? `<div class="arc-empty-card">当前筛选条件下暂无观察记录</div>`
        : `<div class="arc-card-stack">
            ${filtered.slice(0, 120).map(o => {
              const knownNames = (o.knownBy || []).map(pid => displayPeerName(ledger, ctx, pid));
              const quotes = Array.isArray(o.verifiedQuotes) ? o.verifiedQuotes : [];
              const sal = Number(o.salience);
              const beliefEntries = o.beliefOverrides && typeof o.beliefOverrides === 'object'
                ? Object.entries(o.beliefOverrides).filter(([, v]) => v && v.content)
                : [];
              const rumorEntries = o.conflictRumors && typeof o.conflictRumors === 'object'
                ? Object.entries(o.conflictRumors).filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
                : [];
              return `
                <article class="arc-record-card ${o.pinned ? 'is-pinned' : ''} ${o.archived ? 'is-archived' : ''}">
                  <div class="arc-record-head">
                    <div class="arc-pill-row">
                      ${renderPill(`#${o.sourceFloor ?? '?'}楼`, 'accent')}
                      ${renderPill(OBS_CAT_ZH[o.category] || o.category || '事件', 'muted')}
                      ${o.frame && o.frame !== 'present' ? renderPill(FRAME_ZH[o.frame] || o.frame, 'warn') : ''}
                      ${Number.isFinite(sal) && sal >= 0.85 ? renderPill(`★ 里程碑 ${sal.toFixed(2)}`, 'warn') : ''}
                      ${o.pinned ? renderPill('📌 置顶', 'ok') : ''}
                      ${o.archived ? renderPill('已折叠', 'muted') : ''}
                    </div>
                    <div class="arc-record-actions">
                      <button type="button" class="arc-icon-btn" data-pin-obs="${escapeHtml(o.id)}" title="${o.pinned ? '取消置顶' : '置顶观察'}" aria-label="置顶">📌</button>
                      <button type="button" class="arc-icon-btn" data-edit-obs="${escapeHtml(o.id)}" title="编辑观察" aria-label="编辑">✏️</button>
                      ${Number.isInteger(o.sourceFloor) ? `<button type="button" class="arc-icon-btn" data-refill-from="${o.sourceFloor}" title="从此楼截断回退" aria-label="从此楼截断">✂️</button>` : ''}
                      <button type="button" class="arc-icon-btn danger" data-del-obs="${escapeHtml(o.id)}" title="删除观察" aria-label="删除">🗑️</button>
                    </div>
                  </div>

                  <p class="arc-record-fact">${escapeHtml(o.fact || '')}</p>

                  ${knownNames.length > 0 ? `
                    <div class="arc-record-meta">
                      <span>知情：${escapeHtml(knownNames.join('、'))}</span>
                      ${o.visibility && o.visibility !== 'spoken' ? renderPill(o.visibility === 'inner_only' ? '内心独白' : '私密子集', 'warn') : ''}
                    </div>
                  ` : ''}

                  ${beliefEntries.length > 0 ? `
                    <div class="arc-record-meta">
                      ${renderPill('误信/传闻', 'warn')}
                      <span>${escapeHtml(beliefEntries.map(([pid, v]) => `${displayPeerName(ledger, ctx, pid)}：「${v.content}」`).join('；'))}</span>
                    </div>
                  ` : ''}

                  ${rumorEntries.length > 0 ? `
                    <div class="arc-record-meta">
                      ${renderPill('冲突传闻', 'accent')}
                      <span>${escapeHtml(rumorEntries.map(([pid, arr]) => `${displayPeerName(ledger, ctx, pid)}：${arr.map(x => `「${x?.content || ''}」`).join('')}`).join('；'))}</span>
                    </div>
                  ` : ''}

                  ${quotes.length > 0 ? `
                    <div class="arc-quote-list">
                      ${quotes.map((q, qIdx) => {
                        if (!q || !q.text) return '';
                        const spk = q.speaker ? `${displayPeerName(ledger, ctx, q.speaker)}：` : '';
                        return `
                          <div class="arc-quote-chip">
                            <span>「${escapeHtml(spk)}${escapeHtml(q.text)}」</span>
                            <button type="button" class="arc-quote-del" data-del-quote-obs="${escapeHtml(o.id)}" data-del-quote-idx="${qIdx}" title="删除此条语料（移除八股）" aria-label="删除语料">✕</button>
                          </div>
                        `;
                      }).join('')}
                    </div>
                  ` : ''}
                </article>
              `;
            }).join('')}
            ${filtered.length > 120 ? `<div class="arc-hint-line">已展示最新 120 条（共 ${filtered.length} 条），可使用上方楼层或关键词精准筛选。</div>` : ''}
          </div>`
      }
    `;
  } else if (subTab === 'threads') {
    bodyHtml = `
      <div class="arc-inline-bar">
        <span class="arc-muted">未完伏笔、承诺与被打断事件状态机</span>
        <button type="button" class="arc-btn primary" id="arc-add-thread-btn">➕ 新建线索</button>
      </div>
      ${threadsList.length === 0
        ? `<div class="arc-empty-card">暂无伏笔线索</div>`
        : `<div class="arc-card-stack">
            ${threadsList.map(th => {
              const st = normThreadStatus(th.status);
              const tone = st === 'armed' ? 'warn' : (st === 'open' ? 'ok' : 'muted');
              return `
                <article class="arc-record-card">
                  <div class="arc-record-head">
                    <div class="arc-pill-row">
                      ${renderPill(THREAD_STATUS_ZH[st], tone)}
                      <strong>${escapeHtml(th.title || th.id)}</strong>
                    </div>
                    <div class="arc-record-actions">
                      <select class="arc-select arc-select-compact" data-thread-status="${escapeHtml(th.id)}" aria-label="更改线索状态">
                        ${Object.entries(THREAD_STATUS_ZH).map(([k, v]) => `<option value="${k}" ${st === k ? 'selected' : ''}>${v}</option>`).join('')}
                      </select>
                      <button type="button" class="arc-icon-btn" data-edit-thread="${escapeHtml(th.id)}" aria-label="编辑线索">✏️</button>
                      <button type="button" class="arc-icon-btn danger" data-del-thread="${escapeHtml(th.id)}" aria-label="删除线索">🗑️</button>
                    </div>
                  </div>
                  ${th.detail ? `<p class="arc-record-fact">${escapeHtml(th.detail)}</p>` : ''}
                  ${(th.triggerCues || []).length > 0 ? `<div class="arc-record-meta">触发词：${escapeHtml(th.triggerCues.join(' / '))}</div>` : ''}
                </article>
              `;
            }).join('')}
          </div>`
      }
    `;
  } else if (subTab === 'chronicle') {
    const povPeerId = uiState.chroniclePov || 'ALL';
    const activePeers = Object.values(ledger.peers || {}).filter(p => p && p.id !== 'user' && p.status !== 'merged');
    const overrides = (ledger.worldState?.canonicalOverrides || []).filter(o => o && o.active !== false);
    const milestones = obsList
      .filter(o => o && !o.supersededBy && (o.pinned || (Number(o.salience) || 0) >= 0.75 || o.category === 'secret' || o.category === 'conflict'))
      .sort((a, b) => (a.sourceFloor ?? 0) - (b.sourceFloor ?? 0));

    const timelineItems = [];
    for (const sg of sagasList) {
      timelineItems.push({ floor: sg.startFloor ?? 0, kind: 'saga', title: sg.title, text: sg.summary, badge: '大卷', tone: 'accent' });
    }
    for (const ep of epochsList.filter(e => e && !e.foldedIntoSagaId)) {
      timelineItems.push({ floor: ep.startFloor ?? 0, kind: 'epoch', title: `${ep.title} (#${ep.startFloor}~${ep.endFloor}楼)`, text: ep.summary, badge: '篇章', tone: 'ok' });
    }
    for (const ov of overrides) {
      timelineItems.push({ floor: ov.sourceFloor ?? 0, kind: 'override', title: ov.subject || '世界既定现实', text: ov.summary, badge: '不可逆变故', tone: 'danger' });
    }
    for (const m of milestones) {
      if (povPeerId === 'ALL') {
        timelineItems.push({
          floor: m.sourceFloor ?? 0,
          kind: 'milestone',
          title: m.pinned ? '置顶里程碑' : (OBS_CAT_ZH[m.category] || '关键事件'),
          text: m.fact,
          badge: m.pinned ? '📌 置顶' : `显著度 ${Number(m.salience || 0).toFixed(2)}`,
          tone: m.pinned ? 'ok' : 'accent',
          meta: `知情：${(m.knownBy || []).map(pid => displayPeerName(ledger, ctx, pid)).join('、') || '全员'}`,
        });
      } else {
        const kb = Array.isArray(m.knownBy) ? m.knownBy : [];
        const ov = m.beliefOverrides && Object.prototype.hasOwnProperty.call(m.beliefOverrides, povPeerId)
          ? m.beliefOverrides[povPeerId]
          : null;
        if (kb.includes(povPeerId)) {
          timelineItems.push({ floor: m.sourceFloor ?? 0, kind: 'known', title: '亲历 / 已知', text: m.fact, badge: '✅ 已知', tone: 'ok' });
        } else if (ov?.content) {
          timelineItems.push({ floor: m.sourceFloor ?? 0, kind: 'belief', title: '当前主观认知（误信）', text: ov.content, badge: '🌫️ 误信视角', tone: 'warn' });
        } else {
          timelineItems.push({ floor: m.sourceFloor ?? 0, kind: 'blind', title: '处于该信息之外（盲区）', text: m.fact, badge: '🙈 盲区', tone: 'muted' });
        }
      }
    }
    timelineItems.sort((a, b) => (a.floor ?? 0) - (b.floor ?? 0));

    bodyHtml = `
      <div class="arc-filter-bar">
        <label style="display:flex;align-items:center;gap:8px;width:100%;">
          <span style="font-size:12px;white-space:nowrap;">👁️ 叙事视角：</span>
          <select class="arc-select" id="arc-chronicle-pov" style="flex:1;">
            <option value="ALL" ${povPeerId === 'ALL' ? 'selected' : ''}>🌐 全局上帝视角（大卷 · 篇章 · 里程碑 · 重大变故）</option>
            ${activePeers.map(p => `<option value="${escapeHtml(p.id)}" ${povPeerId === p.id ? 'selected' : ''}>👤 ${escapeHtml(p.name)} 视角（检验反全知：已知 / 误信 / 盲区）</option>`).join('')}
          </select>
        </label>
      </div>
      ${timelineItems.length === 0
        ? `<div class="arc-empty-card">暂无编年史节点（随着剧情推进，篇章、世界重大变故与高显著度里程碑会自动汇入此处）</div>`
        : `<div class="arc-card-stack">
            ${timelineItems.map(it => `
              <article class="arc-record-card">
                <div class="arc-record-head">
                  <div class="arc-pill-row">
                    ${renderPill(`#${it.floor}楼`, 'muted')}
                    ${renderPill(it.badge, it.tone)}
                    <strong>${escapeHtml(it.title)}</strong>
                  </div>
                </div>
                <p class="arc-record-fact">${escapeHtml(it.text || '')}</p>
                ${it.meta ? `<div class="arc-record-meta"><span>${escapeHtml(it.meta)}</span></div>` : ''}
              </article>
            `).join('')}
          </div>`
      }
    `;
  } else {
    bodyHtml = `
      <div class="arc-inline-bar">
        <span class="arc-muted">长局早期观察压缩形成的宏观阶段卷宗（原观察永不删除）</span>
        <button type="button" class="arc-btn primary" id="arc-tab-manual-epoch">📦 立即压缩篇章</button>
      </div>
      ${epochsList.length === 0 && sagasList.length === 0
        ? `<div class="arc-empty-card">尚无已压缩的阶段篇章（长局观察达到预算阈值后自动或手动生成）</div>`
        : `<div class="arc-card-stack">
            ${sagasList.slice().reverse().map(sg => `
              <article class="arc-record-card">
                <div class="arc-record-head">
                  <div class="arc-pill-row">
                    ${renderPill(`📜 史诗 #${sg.startFloor ?? '?'}~#${sg.endFloor ?? '?'}楼`, 'gold')}
                    <strong>${escapeHtml(sg.title || sg.id || '宏观史诗')}</strong>
                  </div>
                  ${renderPill(`${(sg.foldedEpochIds || []).length} 篇章`, 'muted')}
                </div>
                <p class="arc-record-fact">${escapeHtml(sg.summary || sg.narrative || '')}</p>
              </article>
            `).join('')}
            ${epochsList.slice().reverse().map(ep => `
              <article class="arc-record-card">
                <div class="arc-record-head">
                  <div class="arc-pill-row">
                    ${renderPill(`#${ep.startFloor ?? ep.floorStart ?? '?'}~#${ep.endFloor ?? ep.floorEnd ?? '?'}楼`, 'accent')}
                    <strong>${escapeHtml(ep.title || ep.id || '阶段卷宗')}</strong>
                  </div>
                  ${renderPill(`${(ep.foldedObservationIds || ep.sourceObsIds || []).length} 条归档`, 'muted')}
                </div>
                <p class="arc-record-fact">${escapeHtml(ep.summary || ep.narrative || '')}</p>
              </article>
            `).join('')}
          </div>`
      }
    `;
  }

  container.innerHTML = segHtml + bodyHtml;

  /* ---- Bindings ---- */

  container.querySelectorAll('[data-mem-seg]').forEach(btn => {
    btn.addEventListener('click', () => {
      uiState.memorySubTab = btn.dataset.memSeg || 'observations';
      onRefresh?.({ preserveScroll: false });
    });
  });

  container.querySelector('#arc-chronicle-pov')?.addEventListener('change', (e) => {
    uiState.chroniclePov = e.target.value || 'ALL';
    onRefresh?.({ preserveScroll: true });
  });

  if (subTab === 'observations') {
    let searchTimer = null;
    const searchEl = container.querySelector('#arc-obs-search');
    searchEl?.addEventListener('input', (e) => {
      uiState.obsSearch = e.target?.value || '';
      const caret = e.target?.selectionStart ?? uiState.obsSearch.length;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        onRefresh?.({ preserveScroll: true });
        const nextInput = container.querySelector('#arc-obs-search');
        if (nextInput) {
          nextInput.focus();
          try { nextInput.setSelectionRange(caret, caret); } catch { /* ignore */ }
        }
      }, 220);
    });
    container.querySelector('#arc-obs-only-active')?.addEventListener('change', (e) => {
      uiState.obsOnlyActive = Boolean(e.target?.checked);
      onRefresh?.({ preserveScroll: true });
    });
    container.querySelector('#arc-obs-floor')?.addEventListener('change', (e) => {
      uiState.obsFloorFilter = e.target?.value || '';
      onRefresh?.({ preserveScroll: true });
    });
    container.querySelector('#arc-obs-cat')?.addEventListener('change', (e) => {
      uiState.obsCatFilter = e.target?.value || 'ALL';
      onRefresh?.({ preserveScroll: true });
    });
    container.querySelector('#arc-obs-frame')?.addEventListener('change', (e) => {
      uiState.obsFrameFilter = e.target?.value || 'ALL';
      onRefresh?.({ preserveScroll: true });
    });

    container.querySelectorAll('[data-pin-obs]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const obs = obsList.find(o => o.id === btn.dataset.pinObs);
        if (!obs) return;
        obs.pinned = !obs.pinned;
        await controller.saveActiveLedger({ immediate: true });
        showToast(obs.pinned ? '📌 已置顶观察' : '已取消置顶', 'info');
        onRefresh?.({ preserveScroll: true });
      });
    });

    container.querySelectorAll('[data-edit-obs]').forEach(btn => {
      btn.addEventListener('click', () => {
        const obs = obsList.find(o => o.id === btn.dataset.editObs);
        if (obs) openObservationEditorModal({ obs, ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
      });
    });

    container.querySelectorAll('[data-refill-from]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const floor = Number(btn.dataset.refillFrom);
        if (!Number.isInteger(floor)) return;
        if (!confirm(`确认从第 #${floor} 楼起截断回退？（仅截断不自动重填，如需重填请手动点补档）`)) return;
        await controller.triggerTruncateRefill(floor);
        showToast(`✂️ 已从第 #${floor} 楼截断回退（可随时手动点补档重填）`, 'ok');
        onRefresh?.({ preserveScroll: true });
      });
    });

    container.querySelectorAll('[data-del-obs]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = obsList.findIndex(o => o.id === btn.dataset.delObs);
        if (idx < 0 || !confirm('确认删除这条观察记录？')) return;
        obsList.splice(idx, 1);
        await controller.saveActiveLedger({ immediate: true });
        showToast('🗑️ 已删除观察记录', 'info');
        onRefresh?.({ preserveScroll: true });
      });
    });

    container.querySelectorAll('[data-del-quote-obs]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const obsId = btn.dataset.delQuoteObs;
        const qIdx = Number(btn.dataset.delQuoteIdx);
        const res = deleteObservationQuote(ledger, obsId, { quoteIndex: qIdx });
        if (res?.deleted) {
          ledger.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: true });
          showToast('🗑️ 已删除该条原声语料（已 P0 锁定防回流）', 'ok');
          onRefresh?.({ preserveScroll: true });
        }
      });
    });
  }

  if (subTab === 'threads') {
    container.querySelector('#arc-add-thread-btn')?.addEventListener('click', () => {
      openThreadEditorModal({ ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
    });
    container.querySelectorAll('[data-thread-status]').forEach(sel => {
      sel.addEventListener('change', async () => {
        const th = threadsList.find(t => t.id === sel.dataset.threadStatus);
        if (!th) return;
        th.status = normThreadStatus(sel.value);
        await controller.saveActiveLedger({ immediate: true });
        showToast(`✅ 状态已更新为「${THREAD_STATUS_ZH[th.status]}」`, 'ok');
        onRefresh?.({ preserveScroll: true });
      });
    });
    container.querySelectorAll('[data-edit-thread]').forEach(btn => {
      btn.addEventListener('click', () => {
        const th = threadsList.find(t => t.id === btn.dataset.editThread);
        if (th) openThreadEditorModal({ thread: th, ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
      });
    });
    container.querySelectorAll('[data-del-thread]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = threadsList.findIndex(t => t.id === btn.dataset.delThread);
        if (idx < 0 || !confirm('确认删除该伏笔线索？')) return;
        threadsList.splice(idx, 1);
        await controller.saveActiveLedger({ immediate: true });
        showToast('🗑️ 已删除伏笔线索', 'info');
        onRefresh?.({ preserveScroll: true });
      });
    });
  }

  if (subTab === 'epochs') {
    container.querySelector('#arc-tab-manual-epoch')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await controller.runManualEpochCompaction();
        showToast(
          res?.error ? `❌ ${res.error}` : (res?.ran ? `✅ 已生成新篇章 ${res.createdEpochId || ''}` : 'ℹ️ 暂未达到压缩阈值'),
          res?.error ? 'error' : 'ok',
        );
        onRefresh?.({ preserveScroll: true });
      } finally {
        btn.disabled = false;
      }
    });
  }
}
