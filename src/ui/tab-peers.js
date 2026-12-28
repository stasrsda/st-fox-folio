/**
 * FoxFolio Tab 3: Peers (人物 — 人物图鉴 | 关系与心结) + Peer Dossier Modal + Interactive SVG Relation Graph Modal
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
import {
  mergePeerAliases,
  setEntityFieldLock,
  deleteObservationQuote,
} from '../ledger-store.js';
import { listPeerVoiceCorpus } from '../compiler.js';
import { generateShortUid } from '../message-key.js';
import { buildRelationGraphView } from '../relation-graph.js';

const TIER_ZH = { core: '核心人物', recurring: '常驻人物', transient: '初登场' };
const STATUS_ZH = { active: '活跃', dormant: '休眠', deceased: '已故' };
const INTENSITY_ZH = { high: '高张力', medium: '中张力', low: '低张力' };

function displayPeerName(ledger, ctx, pid) {
  if (pid === 'user') return String(ctx?.name1 || '').trim() || '主角';
  return ledger?.peers?.[pid]?.name || pid;
}

function findPeerCustomTableRows(ledger, peerId) {
  const peer = ledger?.peers?.[peerId];
  const matchSet = new Set([String(peerId || '').trim().toLowerCase()]);
  if (peer?.name) matchSet.add(String(peer.name).trim().toLowerCase());
  for (const a of Array.isArray(peer?.aliases) ? peer.aliases : []) {
    if (typeof a === 'string' && a.trim()) matchSet.add(a.trim().toLowerCase());
  }
  const out = [];
  for (const table of Object.values(ledger?.customTables || {})) {
    const schema = table?.schema;
    if (!schema || !Array.isArray(table.rows)) continue;
    const pk = String(schema.primaryKey || '').trim();
    const isPeerTable = /^(?:peer_?id|character|char_?id|role|name)$/i.test(pk)
      || (schema.columns || []).some(c => /^peer_?id$/i.test(String(c?.key || '')));
    if (!isPeerTable) continue;
    for (const row of table.rows) {
      if (!row || typeof row !== 'object') continue;
      const vals = [row[pk], row.peer_id, row.peerId, row.name]
        .map(v => String(v ?? '').trim().toLowerCase())
        .filter(Boolean);
      if (vals.some(v => matchSet.has(v))) {
        out.push({ schema, row });
        break;
      }
    }
  }
  return out;
}

function openRelationEditorModal({ rel = null, ledger, ctx, controller, onSaved }) {
  const isNew = !rel;
  const activePeers = Object.values(ledger?.peers || {}).filter(p => p && p.id !== 'user' && p.status !== 'merged');
  const peerOptions = [
    { id: 'user', name: displayPeerName(ledger, ctx, 'user') },
    ...activePeers.map(p => ({ id: p.id, name: `${p.name} (${p.id})` })),
  ];
  const target = rel || {
    fromId: activePeers[0]?.id || 'user',
    toId: 'user',
    label: '',
    surfaceAttitude: '',
    innerAttitude: '',
    emotionalArc: '',
    openKnots: [],
    secretsWithheld: [],
    debtsAndPromises: [],
  };

  openSheetDialog({
    id: 'arc-rel-editor-modal',
    title: isNew ? '➕ 新增有向关系' : '✏️ 编辑有向关系',
    bodyHtml: `
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>关系主体 (from)</span>
          <select class="arc-select" id="arc-rel-from" ${isNew ? '' : 'disabled'}>
            ${peerOptions.map(p => `<option value="${escapeHtml(p.id)}" ${target.fromId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
          </select>
        </label>
        <label class="arc-field">
          <span>指向对象 (to)</span>
          <select class="arc-select" id="arc-rel-to" ${isNew ? '' : 'disabled'}>
            ${peerOptions.map(p => `<option value="${escapeHtml(p.id)}" ${target.toId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
          </select>
        </label>
      </div>
      <label class="arc-field">
        <span>身份关系称谓（如：未婚妻、药铺掌柜、宿敌）</span>
        <input class="arc-input" id="arc-rel-label" value="${escapeHtml(target.label || '')}"/>
      </label>
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>表层态度</span>
          <input class="arc-input" id="arc-rel-surface" value="${escapeHtml(target.surfaceAttitude || '')}"/>
        </label>
        <label class="arc-field">
          <span>内在真实态度</span>
          <input class="arc-input" id="arc-rel-inner" value="${escapeHtml(target.innerAttitude || '')}"/>
        </label>
      </div>
      <label class="arc-field">
        <span>关系演变脉络</span>
        <textarea class="arc-textarea" id="arc-rel-arc" rows="2">${escapeHtml(target.emotionalArc || '')}</textarea>
      </label>
      <label class="arc-field">
        <span>隐瞒的秘密（每行一条）</span>
        <textarea class="arc-textarea" id="arc-rel-secrets" rows="2">${escapeHtml((target.secretsWithheld || []).join('\n'))}</textarea>
      </label>
      <label class="arc-field">
        <span>人情债与约定（每行一条）</span>
        <textarea class="arc-textarea" id="arc-rel-debts" rows="2">${escapeHtml((target.debtsAndPromises || []).join('\n'))}</textarea>
      </label>
    `,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-rel-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-rel-save">💾 保存关系</button>
    `,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-rel-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-rel-save')?.addEventListener('click', async () => {
        const b = sheet.bodyEl;
        const fromId = b.querySelector('#arc-rel-from')?.value || target.fromId;
        const toId = b.querySelector('#arc-rel-to')?.value || target.toId;
        if (!fromId || !toId || fromId === toId) {
          showToast('关系主体与对象不能相同', 'warn');
          return;
        }
        target.fromId = fromId;
        target.toId = toId;
        target.label = b.querySelector('#arc-rel-label')?.value?.trim() || '';
        target.surfaceAttitude = b.querySelector('#arc-rel-surface')?.value?.trim() || '';
        target.innerAttitude = b.querySelector('#arc-rel-inner')?.value?.trim() || '';
        target.emotionalArc = b.querySelector('#arc-rel-arc')?.value?.trim() || '';
        target.secretsWithheld = (b.querySelector('#arc-rel-secrets')?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        target.debtsAndPromises = (b.querySelector('#arc-rel-debts')?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);

        if (!Array.isArray(ledger.relations)) ledger.relations = [];
        if (isNew) {
          const existing = ledger.relations.find(r => r.fromId === fromId && r.toId === toId);
          if (existing) {
            Object.assign(existing, target);
          } else {
            ledger.relations.push({
              id: generateShortUid('rel'),
              sourceFloor: ledger.lastArchivedFloor ?? 0,
              updatedFloor: ledger.lastArchivedFloor ?? 0,
              attitudeHistory: [],
              sharedHabits: [],
              lockedFields: [],
              fieldLockFloors: {},
              userLocked: false,
              ...target,
            });
          }
        }
        ledger.staticPrefixSnapshot = null;
        ledger.updatedAt = Date.now();
        await controller.saveActiveLedger({ immediate: true });
        showToast('✅ 已保存有向关系', 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

function openAliasMergeModal({ ledger, controller, onSaved }) {
  const peers = Object.values(ledger?.peers || {}).filter(p => p && p.id !== 'user' && p.status !== 'merged');
  if (peers.length < 2) {
    showToast('至少需要 2 位活跃角色才可合并别名', 'warn');
    return;
  }

  openSheetDialog({
    id: 'arc-alias-merge-modal',
    title: '🔀 一键合并别名角色',
    subtitle: '将误拆出的别名角色（如「黑衣人」与「沈砚」）安全并入主角色',
    bodyHtml: `
      <label class="arc-field">
        <span>被合并的别名角色（将标记为 merged）</span>
        <select class="arc-select" id="arc-merge-from">
          ${peers.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)})</option>`).join('')}
        </select>
      </label>
      <label class="arc-field">
        <span>保留的目标主角色</span>
        <select class="arc-select" id="arc-merge-to">
          ${peers.map((p, i) => `<option value="${escapeHtml(p.id)}" ${i === 1 ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.id)})</option>`).join('')}
        </select>
      </label>
      <div class="arc-notice info">合并后，源角色的别名、关系、观察知情列表和伏笔归属会自动迁移至目标主角色。</div>
    `,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-merge-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-merge-confirm">🔀 确认合并</button>
    `,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-merge-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-merge-confirm')?.addEventListener('click', async () => {
        const fromId = sheet.bodyEl?.querySelector('#arc-merge-from')?.value;
        const toId = sheet.bodyEl?.querySelector('#arc-merge-to')?.value;
        if (!fromId || !toId || fromId === toId) {
          showToast('请选择两个不同的角色', 'warn');
          return;
        }
        mergePeerAliases(ledger, fromId, toId);
        await controller.saveActiveLedger({ immediate: true });
        showToast('✅ 角色别名已合并', 'ok');
        onSaved?.();
        sheet.close('merged');
      });
    },
  });
}

function openRelationGraphModal({ ledger, ctx, controller, onRefresh }) {
  let selectedPeerId = 'user';
  let searchQuery = '';
  let factionFilter = 'ALL';
  let hideTransient = false;
  let zoom = 1;

  const renderGraph = (sheet) => {
    const view = buildRelationGraphView({
      ledger,
      selectedPeerId,
      userName: displayPeerName(ledger, ctx, 'user'),
      searchQuery,
      activeFactionFilter: factionFilter,
      hideTransientAndDormant: hideTransient,
      width: 760,
      height: 440,
    });
    const legendItems = Array.isArray(view.legendItems) ? view.legendItems : [];

    sheet.setBody(`
      <div class="arc-filter-bar" style="margin-bottom:10px;">
        <input class="arc-input arc-filter-search" type="search" id="arc-graph-search" placeholder="搜索节点名..." value="${escapeHtml(searchQuery)}"/>
        ${legendItems.length > 1 ? `
          <select class="arc-select arc-filter-select" id="arc-graph-faction">
            <option value="ALL">全部阵营 / 分组</option>
            ${legendItems.filter(l => l.key !== '__user__').map(l => `<option value="${escapeHtml(l.key)}" ${factionFilter === l.key ? 'selected' : ''}>${escapeHtml(l.label)}</option>`).join('')}
          </select>
        ` : ''}
        <label class="arc-inline-check">
          <input type="checkbox" id="arc-graph-hide-transient" ${hideTransient ? 'checked' : ''}/>
          <span>隐藏初登场/休眠</span>
        </label>
        <div class="arc-btn-group">
          <button type="button" class="arc-btn arc-btn-sm" id="arc-graph-zoom-out" aria-label="缩小">－</button>
          <button type="button" class="arc-btn arc-btn-sm" id="arc-graph-zoom-reset">${Math.round(zoom * 100)}%</button>
          <button type="button" class="arc-btn arc-btn-sm" id="arc-graph-zoom-in" aria-label="放大">＋</button>
        </div>
      </div>

      <div class="arc-graph-stage">
        <div class="arc-graph-zoom-wrap" style="transform:scale(${zoom});transform-origin:center center;">
          ${view.svgHtml || '<div class="arc-empty-card">暂无可绘制节点</div>'}
        </div>
      </div>

      ${selectedPeerId && selectedPeerId !== 'user' && ledger.peers?.[selectedPeerId] ? `
        <div class="arc-inline-bar" style="margin-top:10px;">
          <span>已选中：<strong>${escapeHtml(ledger.peers[selectedPeerId].name)}</strong> · ${escapeHtml(ledger.peers[selectedPeerId].currentMindset || ledger.peers[selectedPeerId].summary || '')}</span>
          <button type="button" class="arc-btn primary" id="arc-graph-open-dossier">📖 查看完整详档</button>
        </div>
      ` : `<p class="arc-hint-line">共 ${view.nodeCount || 0} 位节点 · ${view.edgeCount || 0} 组关联。点击任意节点居中高亮，再点「查看完整详档」。</p>`}
    `);

    sheet.bodyEl?.querySelector('#arc-graph-search')?.addEventListener('change', (e) => {
      searchQuery = e.target?.value || '';
      renderGraph(sheet);
    });
    sheet.bodyEl?.querySelector('#arc-graph-faction')?.addEventListener('change', (e) => {
      factionFilter = e.target?.value || 'ALL';
      renderGraph(sheet);
    });
    sheet.bodyEl?.querySelector('#arc-graph-hide-transient')?.addEventListener('change', (e) => {
      hideTransient = Boolean(e.target?.checked);
      renderGraph(sheet);
    });
    sheet.bodyEl?.querySelector('#arc-graph-zoom-in')?.addEventListener('click', () => {
      zoom = Math.min(2.2, +(zoom + 0.2).toFixed(2));
      renderGraph(sheet);
    });
    sheet.bodyEl?.querySelector('#arc-graph-zoom-out')?.addEventListener('click', () => {
      zoom = Math.max(0.6, +(zoom - 0.2).toFixed(2));
      renderGraph(sheet);
    });
    sheet.bodyEl?.querySelector('#arc-graph-zoom-reset')?.addEventListener('click', () => {
      zoom = 1;
      renderGraph(sheet);
    });
    sheet.bodyEl?.querySelectorAll('[data-peer-id]').forEach(g => {
      g.addEventListener('click', () => {
        selectedPeerId = g.dataset.peerId || 'user';
        renderGraph(sheet);
      });
    });
    sheet.bodyEl?.querySelector('#arc-graph-open-dossier')?.addEventListener('click', () => {
      const pid = selectedPeerId;
      sheet.close('dossier');
      openPeerDossierModal({ peerId: pid, controller, ctx, ledger, onRefresh });
    });
  };

  openSheetDialog({
    id: 'arc-relation-graph-modal',
    title: '🕸️ 交互式人物关系图谱',
    subtitle: '点击节点高亮关联脉络，支持阵营过滤与缩放',
    wide: true,
    fullscreenMobile: true,
    footerHtml: `<button type="button" class="arc-btn primary" id="arc-graph-close">关闭</button>`,
    onMount: (sheet) => {
      renderGraph(sheet);
      sheet.footerEl?.querySelector('#arc-graph-close')?.addEventListener('click', () => sheet.close('close'));
    },
  });
}

export function openPeerDossierModal({ peerId, controller, ctx = null, ledger = null, onRefresh = null } = {}) {
  if (peerId === 'user' && ledger && !ledger.peers?.user) {
    if (!ledger.peers || typeof ledger.peers !== 'object') ledger.peers = {};
    ledger.peers.user = {
      id: 'user',
      isUser: true,
      name: displayPeerName(ledger, ctx, 'user'),
      aliases: [],
      tier: 'core',
      status: 'active',
      mergedInto: null,
      role: '主角',
      factionIds: [],
      currentLocationId: null,
      sourceFloor: 0,
      lastSeenFloor: ledger.lastArchivedFloor ?? 0,
      mentionCount: 1,
      interactionCount: 1,
      summary: '',
      currentMindset: '',
      appearance: '',
      appearanceHistory: [],
      epistemicNotes: [],
      lockedFields: [],
      fieldLockFloors: {},
      userLocked: false,
    };
  }
  const peer = ledger?.peers?.[peerId];
  if (!peer) return null;

  const isUserPeer = peerId === 'user';
  const userName = displayPeerName(ledger, ctx, 'user');

  const renderDossier = (sheet) => {
    const corpus = listPeerVoiceCorpus(ledger, peerId, { activeCount: isUserPeer ? 5 : 2, userName });
    const tableRows = findPeerCustomTableRows(ledger, peerId);
    const rels = (ledger.relations || []).filter(r => r && (r.fromId === peerId || r.toId === peerId));
    const peerThreads = (ledger.threads || []).filter(t => Array.isArray(t.involvedPeers) && t.involvedPeers.includes(peerId));
    const appHistory = Array.isArray(peer.appearanceHistory) ? peer.appearanceHistory : [];
    const isLocked = peer.userLocked === true || (Array.isArray(peer.lockedFields) && peer.lockedFields.includes('summary'));

    sheet.setBody(`
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>人物分层</span>
          <select class="arc-select" id="arc-dos-tier">
            <option value="core" ${peer.tier === 'core' ? 'selected' : ''}>核心人物 (core)</option>
            <option value="recurring" ${peer.tier === 'recurring' ? 'selected' : ''}>常驻人物 (recurring)</option>
            <option value="transient" ${peer.tier === 'transient' ? 'selected' : ''}>初登场 (transient)</option>
          </select>
        </label>
        <label class="arc-field">
          <span>当前状态</span>
          <select class="arc-select" id="arc-dos-status">
            <option value="active" ${(peer.status || 'active') === 'active' ? 'selected' : ''}>活跃 (active)</option>
            <option value="dormant" ${peer.status === 'dormant' ? 'selected' : ''}>休眠 (dormant)</option>
            <option value="deceased" ${peer.status === 'deceased' ? 'selected' : ''}>已故 (deceased)</option>
          </select>
        </label>
      </div>

      <div class="arc-form-grid">
        <label class="arc-field">
          <span>身份定位 (role)</span>
          <input class="arc-input" id="arc-dos-role" value="${escapeHtml(peer.role || '')}"/>
        </label>
        <label class="arc-field">
          <span>当前心境 (currentMindset)</span>
          <input class="arc-input" id="arc-dos-mindset" value="${escapeHtml(peer.currentMindset || '')}"/>
        </label>
      </div>

      <label class="arc-field">
        <span>人物简述 (summary)</span>
        <textarea class="arc-textarea" id="arc-dos-summary" rows="2">${escapeHtml(peer.summary || '')}</textarea>
      </label>

      <div class="arc-form-grid">
        <label class="arc-field">
          <span>核心诉求 (goals · 每行一条，最多2条)</span>
          <textarea class="arc-textarea" id="arc-dos-goals" rows="2" placeholder="角色眼下最想做成/保住的事...">${escapeHtml((Array.isArray(peer.goals) ? peer.goals : []).join('\n'))}</textarea>
        </label>
        <label class="arc-field">
          <span>不可让步底线 (redLines · 每行一条，最多2条)</span>
          <textarea class="arc-textarea" id="arc-dos-redlines" rows="2" placeholder="角色绝不妥协的底线或忌讳...">${escapeHtml((Array.isArray(peer.redLines) ? peer.redLines : []).join('\n'))}</textarea>
        </label>
      </div>

      <label class="arc-field">
        <span>外貌 / 衣着 / 体态特征 (appearance)</span>
        <textarea class="arc-textarea" id="arc-dos-appearance" rows="3" placeholder="由写档观察员自动摘录或手动填写...">${escapeHtml(peer.appearance || '')}</textarea>
      </label>
      ${appHistory.length > 0 ? `
        <div class="arc-history-box">
          <strong>外貌演变历史 (${appHistory.length})</strong>
          ${appHistory.slice(-5).reverse().map(h => `<div class="arc-history-item">#${escapeHtml(String(h.floor ?? '?'))}楼：${escapeHtml(h.prevValue ?? h.text ?? h.value ?? '')}</div>`).join('')}
        </div>
      ` : ''}

      <div class="arc-sheet-row" style="margin:8px 0 12px;">
        <div class="arc-sheet-row-info">
          <strong>🔒 P0 锁定人物档案</strong>
          <small>开启后后台自动写档/反思不会覆写该人物基础简介</small>
        </div>
        ${renderSwitch({ id: 'arc-dos-lock', checked: isLocked, ariaLabel: 'P0 锁定人物档案' })}
      </div>

      <div class="arc-section-heading">🗣️ ${isUserPeer ? '主角原声语料库（@D1 默认激活前 5 条，防抢话 OOC）' : '角色原声语料库'} (${corpus.length}) · 点 ✕ 可清除八股台词</div>
      ${corpus.length === 0
        ? `<div class="arc-empty-card">暂无已校验的角色原声语料</div>`
        : `<div class="arc-quote-list">
            ${corpus.map(item => `
              <div class="arc-quote-chip ${item.isActiveAnchor ? 'is-anchor' : ''}">
                <span>
                  ${item.isActiveAnchor ? renderPill('@D1 生效锚点', 'ok') : ''}
                  ${Number.isFinite(item.floor) ? `<em>#${item.floor}楼</em> ` : ''}
                  「${escapeHtml(item.fullText || item.text)}」
                </span>
                <button type="button" class="arc-quote-del" data-dos-del-obs="${escapeHtml(item.obsId)}" data-dos-del-qidx="${item.quoteIndex}" title="删除此条语料" aria-label="删除语料">✕</button>
              </div>
            `).join('')}
          </div>`
      }

      ${tableRows.length > 0 ? `
        <div class="arc-section-heading">📋 关联自定义表状态 (${tableRows.length})</div>
        <div class="arc-card-stack">
          ${tableRows.map(({ schema, row }) => `
            <div class="arc-mini-card">
              <div class="arc-mini-card-head"><strong>${escapeHtml(schema.name || schema.tableId)}</strong></div>
              <div class="arc-mini-card-body">
                ${(schema.columns || []).filter(c => row[c.key] !== undefined && row[c.key] !== '').map(c =>
                  `<span class="arc-kv-chip"><b>${escapeHtml(c.label || c.key)}:</b> ${escapeHtml(Array.isArray(row[c.key]) ? row[c.key].join('、') : row[c.key])}</span>`,
                ).join('')}
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}

      <div class="arc-section-heading">💞 关联关系与心结 (${rels.length})</div>
      ${rels.length === 0
        ? `<div class="arc-empty-card">暂无关联关系</div>`
        : `<div class="arc-card-stack">
            ${rels.map((r, rIdx) => {
              const knots = (r.openKnots || []).filter(k => k && (k.status || 'open') === 'open');
              return `
                <div class="arc-mini-card">
                  <div class="arc-mini-card-head">
                    <strong>${escapeHtml(displayPeerName(ledger, ctx, r.fromId))} → ${escapeHtml(displayPeerName(ledger, ctx, r.toId))}</strong>
                    ${r.label ? renderPill(r.label, 'accent') : ''}
                  </div>
                  <div class="arc-mini-card-body">
                    ${r.surfaceAttitude ? `<div>表层：${escapeHtml(r.surfaceAttitude)}</div>` : ''}
                    ${r.innerAttitude ? `<div>内在：${escapeHtml(r.innerAttitude)}</div>` : ''}
                    ${(r.secretsWithheld || []).length > 0 ? `<div>🔒 隐瞒：${escapeHtml(r.secretsWithheld.join('；'))}</div>` : ''}
                    ${(r.debtsAndPromises || []).length > 0 ? `<div>🤝 债约：${escapeHtml(r.debtsAndPromises.join('；'))}</div>` : ''}
                    ${knots.map(k => `<div class="arc-knot-line">⚡ 心结(${INTENSITY_ZH[k.intensity] || '中'})：${escapeHtml(k.desc || '')}</div>`).join('')}
                  </div>
                </div>
              `;
            }).join('')}
          </div>`
      }

      ${peerThreads.length > 0 ? `
        <div class="arc-section-heading">🧵 关联伏笔线索 (${peerThreads.length})</div>
        <div class="arc-card-stack">
          ${peerThreads.map(t => `<div class="arc-mini-card"><strong>${escapeHtml(t.title || t.id)}</strong><div class="arc-mini-card-body">${escapeHtml(t.detail || '')}</div></div>`).join('')}
        </div>
      ` : ''}
    `);

    sheet.bodyEl?.querySelectorAll('[data-dos-del-obs]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const res = deleteObservationQuote(ledger, btn.dataset.dosDelObs, { quoteIndex: Number(btn.dataset.dosDelQidx) });
        if (res?.deleted) {
          ledger.staticPrefixSnapshot = null;
          await controller.saveActiveLedger({ immediate: true });
          showToast('🗑️ 已删除该条角色语料', 'ok');
          onRefresh?.({ preserveScroll: true });
          renderDossier(sheet);
        }
      });
    });
  };

  return openSheetDialog({
    id: `arc-peer-dossier-${peerId}`,
    title: `👤 ${peer.name || peerId}`,
    subtitle: `ID: ${peerId}${(peer.aliases || []).length ? ` · 别名: ${peer.aliases.join(' / ')}` : ''}`,
    wide: true,
    fullscreenMobile: true,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-dos-cancel">关闭</button>
      <button type="button" class="arc-btn primary" id="arc-dos-save">💾 保存人物修改</button>
    `,
    onMount: (sheet) => {
      renderDossier(sheet);
      sheet.footerEl?.querySelector('#arc-dos-cancel')?.addEventListener('click', () => sheet.close('close'));
      sheet.footerEl?.querySelector('#arc-dos-save')?.addEventListener('click', async () => {
        const b = sheet.bodyEl;
        peer.tier = b.querySelector('#arc-dos-tier')?.value || peer.tier || 'transient';
        peer.status = b.querySelector('#arc-dos-status')?.value || 'active';
        peer.role = b.querySelector('#arc-dos-role')?.value?.trim() || '';
        peer.currentMindset = b.querySelector('#arc-dos-mindset')?.value?.trim() || '';
        peer.summary = b.querySelector('#arc-dos-summary')?.value?.trim() || '';
        peer.goals = (b.querySelector('#arc-dos-goals')?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 2);
        peer.redLines = (b.querySelector('#arc-dos-redlines')?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 2);
        peer.appearance = b.querySelector('#arc-dos-appearance')?.value?.trim() || '';

        const wantLock = Boolean(b.querySelector('#arc-dos-lock')?.checked);
        peer.userLocked = wantLock;
        setEntityFieldLock(ledger, 'peer', peerId, 'summary', peer.summary, wantLock ? { locked: true } : { locked: false });
        ledger.staticPrefixSnapshot = null;
        ledger.updatedAt = Date.now();

        await controller.saveActiveLedger({ immediate: true });
        showToast(`✅ 已保存「${peer.name || peerId}」档案`, 'ok');
        onRefresh?.({ preserveScroll: true });
        sheet.close('saved');
      });
    },
  });
}

export function renderPeersTab({
  container,
  controller,
  ctx = null,
  ledger = null,
  uiState = {},
  onRefresh = null,
} = {}) {
  if (!container || !controller) return;
  if (!ledger) {
    container.innerHTML = `<div class="arc-empty-card">当前暂无活跃账本</div>`;
    return;
  }

  const subTab = uiState.peersSubTab || 'roster'; // 'roster' | 'relations'
  const allPeers = Object.values(ledger.peers || {}).filter(p => p && p.status !== 'merged');
  const rels = Array.isArray(ledger.relations) ? ledger.relations : [];

  const headerHtml = `
    <div class="arc-subnav-bar">
      ${renderSegmentedControl({
        id: 'arc-peers-seg',
        ariaLabel: '人物视图切换',
        activeValue: subTab,
        dataAttr: 'peersSeg',
        options: [
          { value: 'roster', label: '人物图鉴', badge: String(allPeers.length) },
          { value: 'relations', label: '关系与心结', badge: String(rels.length) },
        ],
      })}
      <div class="arc-btn-group">
        <button type="button" class="arc-btn arc-btn-sm" id="arc-open-graph-btn">🕸️ 关系图谱</button>
        <button type="button" class="arc-btn arc-btn-sm" id="arc-add-rel-btn">➕ 加关系</button>
        <button type="button" class="arc-btn arc-btn-sm" id="arc-infer-rels-btn">🤖 补全</button>
        <button type="button" class="arc-btn arc-btn-sm" id="arc-merge-alias-btn">🔀 合并</button>
        <button type="button" class="arc-btn arc-btn-sm" id="arc-cleanup-knots-btn">🧹 清心结</button>
      </div>
    </div>
  `;

  let bodyHtml = '';

  if (subTab === 'roster') {
    const npcPeers = allPeers.filter(p => p.id !== 'user');
    const activePeers = npcPeers.filter(p => (p.status || 'active') === 'active');
    const dormantPeers = npcPeers.filter(p => p.status === 'dormant');
    const deceasedPeers = npcPeers.filter(p => p.status === 'deceased');
    const userDisplayName = displayPeerName(ledger, ctx, 'user');
    const userPeer = ledger.peers?.user || null;
    const userVoiceCount = listPeerVoiceCorpus(ledger, 'user', { activeCount: 5, userName: userDisplayName }).length;
    const userCardHtml = `
      <div class="arc-section-heading">👑 主角档案（User · 防抢话 OOC）</div>
      <div class="arc-peer-grid">
        <button type="button" class="arc-peer-card" data-open-dossier="user">
          <div class="arc-peer-card-head">
            <strong>${escapeHtml(userPeer?.name || userDisplayName)}</strong>
            <div class="arc-pill-row">
              ${renderPill('核心主角', 'ok')}
              ${renderPill(`原声 ${userVoiceCount} 条`, userVoiceCount > 0 ? 'accent' : 'muted')}
            </div>
          </div>
          <div class="arc-peer-role">${escapeHtml(userPeer?.role || '主角 / 玩家角色')}</div>
          ${userPeer?.currentMindset ? `<div class="arc-peer-mindset">心境：${escapeHtml(userPeer.currentMindset)}</div>` : ''}
          ${userPeer?.summary ? `<p class="arc-peer-summary">${escapeHtml(userPeer.summary)}</p>` : `<p class="arc-peer-summary">点开维护主角外貌、人设与原声锚点（@D1 默认注入 5 条原声防抢话跑偏）</p>`}
        </button>
      </div>
    `;

    const renderGroup = (title, list, tone = 'muted') => {
      if (list.length === 0) return '';
      return `
        <div class="arc-section-heading">${escapeHtml(title)} (${list.length})</div>
        <div class="arc-peer-grid">
          ${list.map(p => {
            const userRel = rels.find(r => (r.fromId === p.id && r.toId === 'user') || (r.fromId === 'user' && r.toId === p.id));
            return `
              <button type="button" class="arc-peer-card" data-open-dossier="${escapeHtml(p.id)}">
                <div class="arc-peer-card-head">
                  <strong>${escapeHtml(p.name || p.id)}</strong>
                  <div class="arc-pill-row">
                    ${userRel?.label ? renderPill(userRel.label, 'accent') : ''}
                    ${renderPill(TIER_ZH[p.tier] || p.tier || '初登场', tone)}
                  </div>
                </div>
                ${p.role ? `<div class="arc-peer-role">${escapeHtml(p.role)}</div>` : ''}
                ${p.currentMindset ? `<div class="arc-peer-mindset">心境：${escapeHtml(p.currentMindset)}</div>` : ''}
                ${p.summary ? `<p class="arc-peer-summary">${escapeHtml(p.summary)}</p>` : ''}
              </button>
            `;
          }).join('')}
        </div>
      `;
    };

    bodyHtml = [
      userCardHtml,
      npcPeers.length === 0
        ? `<div class="arc-empty-card">暂无已建档 NPC（可在中枢点「一键开新卡」自动从角色卡与世界书初始化）</div>`
        : [
            renderGroup('核心人物', activePeers.filter(p => p.tier === 'core'), 'ok'),
            renderGroup('常驻人物', activePeers.filter(p => p.tier === 'recurring'), 'accent'),
            renderGroup('初登场人物', activePeers.filter(p => !['core', 'recurring'].includes(p.tier)), 'muted'),
            renderGroup('休眠人物 (dormant)', dormantPeers, 'muted'),
            renderGroup('已故人物 (deceased)', deceasedPeers, 'danger'),
          ].join(''),
    ].join('');
  } else {
    bodyHtml = rels.length === 0
      ? `<div class="arc-empty-card">暂无有向关系记录，可点击上方「🤖 补全」或「➕ 加关系」</div>`
      : `<div class="arc-card-stack">
          ${rels.map((r, rIdx) => {
            const openKnots = (r.openKnots || []).filter(k => k && (k.status || 'open') === 'open');
            return `
              <article class="arc-record-card">
                <div class="arc-record-head">
                  <div class="arc-pill-row">
                    <strong>${escapeHtml(displayPeerName(ledger, ctx, r.fromId))} → ${escapeHtml(displayPeerName(ledger, ctx, r.toId))}</strong>
                    ${r.label ? renderPill(r.label, 'accent') : ''}
                  </div>
                  <div class="arc-record-actions">
                    <button type="button" class="arc-icon-btn" data-edit-rel="${rIdx}" aria-label="编辑关系">✏️</button>
                    <button type="button" class="arc-icon-btn danger" data-del-rel="${rIdx}" aria-label="删除关系">🗑️</button>
                  </div>
                </div>
                <div class="arc-record-meta">
                  ${r.surfaceAttitude ? `<span>表层：${escapeHtml(r.surfaceAttitude)}</span>` : ''}
                  ${r.innerAttitude ? `<span>内在：${escapeHtml(r.innerAttitude)}</span>` : ''}
                </div>
                ${openKnots.length > 0 ? `
                  <div class="arc-knot-stack">
                    ${openKnots.map(k => `
                      <div class="arc-knot-chip">
                        <span>⚡ <strong>${escapeHtml(INTENSITY_ZH[k.intensity] || '中')}</strong>：${escapeHtml(k.desc || '')}</span>
                        <button type="button" class="arc-btn arc-btn-xs" data-resolve-rel="${rIdx}" data-resolve-knot="${escapeHtml(k.id || k.desc)}">解开</button>
                      </div>
                    `).join('')}
                  </div>
                ` : ''}
              </article>
            `;
          }).join('')}
        </div>`;
  }

  container.innerHTML = headerHtml + bodyHtml;

  /* ---- Bindings ---- */

  container.querySelectorAll('[data-peers-seg]').forEach(btn => {
    btn.addEventListener('click', () => {
      uiState.peersSubTab = btn.dataset.peersSeg || 'roster';
      onRefresh?.({ preserveScroll: false });
    });
  });

  container.querySelector('#arc-open-graph-btn')?.addEventListener('click', () => {
    openRelationGraphModal({ ledger, ctx, controller, onRefresh });
  });

  container.querySelector('#arc-add-rel-btn')?.addEventListener('click', () => {
    openRelationEditorModal({ ledger, ctx, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
  });

  container.querySelector('#arc-merge-alias-btn')?.addEventListener('click', () => {
    openAliasMergeModal({ ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
  });

  container.querySelector('#arc-infer-rels-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    showToast('⏳ 正在调用 AI 补全人物关系边...', 'info');
    try {
      const res = await controller.inferMissingRelations();
      showToast(
        res?.error ? `❌ ${res.error}` : `✅ 已补全 ${res?.added ?? res?.updated ?? 0} 条关系`,
        res?.error ? 'error' : 'ok',
      );
      onRefresh?.({ preserveScroll: true });
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelector('#arc-cleanup-knots-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    showToast('⏳ 正在梳理与清理重复/过时心结...', 'info');
    try {
      const res = await controller.runKnotCleanup();
      const errMsg = res?.error || (Array.isArray(res?.errors) && res.errors.length > 0 ? res.errors.join('；') : '清理失败');
      showToast(
        res?.ok === false ? `❌ ${errMsg}` : `✅ 清理完成：解开 ${res?.resolved || 0} · 合并 ${res?.merged || 0} · 移出 ${res?.dropped || 0}`,
        res?.ok === false ? 'error' : 'ok',
        3400,
      );
      onRefresh?.({ preserveScroll: true });
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelectorAll('[data-open-dossier]').forEach(btn => {
    btn.addEventListener('click', () => {
      openPeerDossierModal({
        peerId: btn.dataset.openDossier,
        controller,
        ctx,
        ledger,
        onRefresh,
      });
    });
  });

  container.querySelectorAll('[data-edit-rel]').forEach(btn => {
    btn.addEventListener('click', () => {
      const rel = rels[Number(btn.dataset.editRel)];
      if (rel) openRelationEditorModal({ rel, ledger, ctx, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
    });
  });

  container.querySelectorAll('[data-del-rel]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.delRel);
      if (!Number.isInteger(idx) || !confirm('确认删除这条有向关系？')) return;
      rels.splice(idx, 1);
      ledger.staticPrefixSnapshot = null;
      ledger.updatedAt = Date.now();
      await controller.saveActiveLedger({ immediate: true });
      showToast('🗑️ 已删除关系', 'info');
      onRefresh?.({ preserveScroll: true });
    });
  });

  container.querySelectorAll('[data-resolve-knot]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const rel = rels[Number(btn.dataset.resolveRel)];
      const key = btn.dataset.resolveKnot;
      const knot = (rel?.openKnots || []).find(k => (k.id || k.desc) === key);
      if (!knot) return;
      knot.status = 'resolved';
      knot.resolvedReason = '玩家手动标记已解开';
      ledger.staticPrefixSnapshot = null;
      ledger.updatedAt = Date.now();
      await controller.saveActiveLedger({ immediate: true });
      showToast('✅ 心结已标记解开', 'ok');
      onRefresh?.({ preserveScroll: true });
    });
  });
}
