/**
 * FoxFolio Tab 4: World & Tables (世界 — 自定义表 | 地点·势力·物品 | 变更与时钟)
 * Moves AI Schema Bootstrap Wizard, New Blank Table, Table Structure (add/delete col),
 * Row Editor, Template Export/Import, and MVU Mirror into clean popup modals.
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
  copyTextToClipboard,
  downloadJsonFile,
} from './dialog-kit.js';
import {
  upsertCustomTableSchema,
  deleteCustomTableSchema,
  upsertCustomTableRow,
} from '../ledger-store.js';
import {
  exportTableTemplates,
  importTableTemplates,
  DEFAULT_CUSTOM_TABLE_UPDATE_RULE,
} from '../schema-bootstrap.js';
import { generateShortUid } from '../message-key.js';

function openMvuMirrorModal({ ledger }) {
  const mvu = ledger?.mvuMirror || {};
  const keys = Array.isArray(mvu.trackedKeys) ? mvu.trackedKeys : [];
  const deltas = Array.isArray(mvu.recentDeltas) ? mvu.recentDeltas : [];
  const statData = mvu.statData || mvu.latestStatData || null;

  openSheetDialog({
    id: 'arc-mvu-mirror-modal',
    title: '📊 MVU 只读镜像（自动防重）',
    subtitle: '狐影笺自动读取 MVU 托管变量，避免在宽前缀与 @D1 中重复注入',
    wide: true,
    bodyHtml: `
      <div class="arc-section-heading">已识别托管键 (${keys.length})</div>
      ${keys.length === 0
        ? `<div class="arc-empty-card">当前卡片未检测到活跃 MVU 变量</div>`
        : `<div class="arc-pill-row" style="flex-wrap:wrap;margin-bottom:12px;">${keys.slice(0, 60).map(k => renderPill(k, 'muted')).join('')}</div>`
      }

      <div class="arc-section-heading">近期数值变动 Delta (${deltas.length})</div>
      ${deltas.length === 0
        ? `<div class="arc-empty-card">暂无近期变动</div>`
        : `<div class="arc-card-stack">
            ${deltas.map(d => `<div class="arc-mini-card">${escapeHtml(typeof d === 'string' ? d : (d?.formatted || (d?.path ? `${d.path}: ${d.before} -> ${d.after}` : JSON.stringify(d))))}</div>`).join('')}
          </div>`
      }

      ${statData ? `
        <div class="arc-section-heading" style="margin-top:12px;">当前 stat_data 快照</div>
        <pre class="arc-pre">${escapeHtml(JSON.stringify(statData, null, 2).slice(0, 8000))}</pre>
      ` : ''}
    `,
    footerHtml: `<button type="button" class="arc-btn primary" id="arc-mvu-close">关闭</button>`,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-mvu-close')?.addEventListener('click', () => sheet.close('close'));
    },
  });
}

function openSchemaWizardModal({ controller, onApplied }) {
  let step = 1; // 1 = prompt, 2 = preview proposal
  let userRequirement = '';
  let proposal = null;
  let statusMsg = '';

  const renderStep = (sheet) => {
    if (step === 1) {
      sheet.setTitle('✨ AI 读卡建表向导', '步骤 1/2：告诉 AI 本卡最想追踪什么状态（留空则自动读卡判断）');
      sheet.setBody(`
        ${statusMsg ? `<div class="arc-notice warn">${escapeHtml(statusMsg)}</div>` : ''}
        <label class="arc-field">
          <span>补充需求（可选，用自然语言描述即可）</span>
          <textarea class="arc-textarea" id="arc-wiz-req" rows="4" placeholder="例如：帮我建一张「修仙境界与暗伤表」，再建一张「宗门库房灵石账目表」，并把世界书里的初始人物和境界填进去...">${escapeHtml(userRequirement)}</textarea>
        </label>
        <div class="arc-notice info">系统已内置避重提示词：AI 会自动避开外貌、关系、伏笔、内置地点/势力/物品及 MVU 托管字段，只设计 1~3 张本卡独有的高价值专属表。</div>
      `);
      sheet.setFooter(`
        <button type="button" class="arc-btn arc-btn-ghost" id="arc-wiz-cancel">取消</button>
        <button type="button" class="arc-btn primary" id="arc-wiz-run">✨ 生成建表方案</button>
      `);

      sheet.footerEl?.querySelector('#arc-wiz-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-wiz-run')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        userRequirement = sheet.bodyEl?.querySelector('#arc-wiz-req')?.value?.trim() || '';
        btn.disabled = true;
        btn.textContent = '⏳ 正在分析角色卡与世界书...';
        try {
          const res = await controller.runCardSchemaBootstrap({ userRequest: userRequirement });
          if (res?.error) {
            statusMsg = `❌ ${res.error}`;
            renderStep(sheet);
            return;
          }
          proposal = res;
          statusMsg = '';
          step = 2;
          renderStep(sheet);
        } catch (err) {
          statusMsg = `❌ 建表推演失败：${err?.message || err}`;
          renderStep(sheet);
        }
      });
      return;
    }

    const tables = Array.isArray(proposal?.tables) ? proposal.tables : [];
    const seeds = proposal?.initialSeeds || {};
    sheet.setTitle('✨ 确认建表方案', `步骤 2/2：AI 建议新建 ${tables.length} 张表 · 勾选后点击确认写入`);
    sheet.setBody(`
      ${tables.length === 0
        ? `<div class="arc-empty-card">AI 判断当前内置模块已足够覆盖本卡，无需新增额外自定义表。</div>`
        : `<div class="arc-card-stack">
            ${tables.map((t, idx) => `
              <label class="arc-mini-card arc-check-card">
                <input type="checkbox" class="arc-wiz-tbl-chk" data-idx="${idx}" checked/>
                <div>
                  <strong>${escapeHtml(t.name || t.tableId)} (${escapeHtml(t.tableId)})</strong>
                  <div class="arc-muted">列：${escapeHtml((t.columns || []).map(c => c.label || c.key).join(' / '))}</div>
                  <div class="arc-muted">规则：${escapeHtml(t.updateRule || DEFAULT_CUSTOM_TABLE_UPDATE_RULE)}</div>
                </div>
              </label>
            `).join('')}
          </div>`
      }
      <div class="arc-notice info" style="margin-top:10px;">
        初始种子：人物 ${(seeds.peers || []).length} · 关系 ${(seeds.relations || []).length} · 地点 ${(seeds.locations || []).length} · 势力 ${(seeds.factions || []).length}
      </div>
    `);
    sheet.setFooter(`
      <button type="button" class="arc-btn" id="arc-wiz-back">← 重新生成</button>
      <div class="arc-spacer"></div>
      <button type="button" class="arc-btn primary" id="arc-wiz-confirm">✅ 确认写入账本</button>
    `);

    sheet.footerEl?.querySelector('#arc-wiz-back')?.addEventListener('click', () => {
      step = 1;
      renderStep(sheet);
    });
    sheet.footerEl?.querySelector('#arc-wiz-confirm')?.addEventListener('click', async () => {
      const checkedIndices = new Set(
        [...sheet.bodyEl.querySelectorAll('.arc-wiz-tbl-chk:checked')].map(el => Number(el.dataset.idx)),
      );
      const filtered = {
        ...proposal,
        tables: tables.filter((_, i) => checkedIndices.has(i)),
      };
      await controller.confirmSchemaProposal(filtered);
      showToast('✅ 建表方案与初始种子已写入', 'ok');
      onApplied?.();
      sheet.close('applied');
    });
  };

  openSheetDialog({
    id: 'arc-schema-wizard-modal',
    title: '✨ AI 读卡建表向导',
    wide: true,
    onMount: (sheet) => renderStep(sheet),
  });
}

function openTableStructureModal({ tableId = null, ledger, controller, onSaved }) {
  const isNew = !tableId;
  const existing = tableId ? ledger?.customTables?.[tableId] : null;
  const schema = existing?.schema
    ? JSON.parse(JSON.stringify(existing.schema))
    : {
        tableId: `tbl_${generateShortUid()}`,
        name: '',
        description: '',
        primaryKey: 'peer_id',
        injectInPrefix: true,
        updateRule: DEFAULT_CUSTOM_TABLE_UPDATE_RULE,
        columns: [
          { key: 'peer_id', label: '人物标识', type: 'string' },
          { key: 'name', label: '姓名', type: 'string' },
          { key: 'status', label: '状态', type: 'string' },
        ],
      };

  const renderForm = (sheet) => {
    sheet.setBody(`
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>表名称</span>
          <input class="arc-input" id="arc-tbl-name" value="${escapeHtml(schema.name || '')}" placeholder="如：境界与暗伤"/>
        </label>
        <label class="arc-field">
          <span>表标识 (ASCII)</span>
          <input class="arc-input" id="arc-tbl-id" value="${escapeHtml(schema.tableId || '')}" ${isNew ? '' : 'disabled'}/>
        </label>
      </div>
      <label class="arc-field">
        <span>表用途说明</span>
        <input class="arc-input" id="arc-tbl-desc" value="${escapeHtml(schema.description || '')}"/>
      </label>
      <label class="arc-field">
        <span>AI 写档更新规则 (updateRule)</span>
        <textarea class="arc-textarea" id="arc-tbl-rule" rows="2">${escapeHtml(schema.updateRule || DEFAULT_CUSTOM_TABLE_UPDATE_RULE)}</textarea>
      </label>

      <div class="arc-sheet-row" style="margin-bottom:10px;">
        <div class="arc-sheet-row-info">
          <strong>注入至静态宽前缀</strong>
          <small>关闭后仅在 @D1 聚焦人物详档按需展开（适合人物专属表）</small>
        </div>
        ${renderSwitch({ id: 'arc-tbl-prefix', checked: schema.injectInPrefix !== false, ariaLabel: '注入静态宽前缀' })}
      </div>

      <div class="arc-inline-bar">
        <strong>列定义（主键：${escapeHtml(schema.primaryKey)}）</strong>
        <button type="button" class="arc-btn arc-btn-sm" id="arc-tbl-add-col">➕ 加一列</button>
      </div>
      <div class="arc-col-editor-list">
        ${schema.columns.map((c, idx) => `
          <div class="arc-col-editor-row" data-col-idx="${idx}">
            <input class="arc-input" data-col-key value="${escapeHtml(c.key)}" placeholder="key" ${c.key === schema.primaryKey ? 'readonly' : ''}/>
            <input class="arc-input" data-col-label value="${escapeHtml(c.label || '')}" placeholder="中文列名"/>
            <select class="arc-select" data-col-type>
              ${['string', 'number', 'boolean', 'enum', 'array'].map(tp => `<option value="${tp}" ${(c.type || 'string') === tp ? 'selected' : ''}>${tp}</option>`).join('')}
            </select>
            ${c.key !== schema.primaryKey
              ? `<button type="button" class="arc-icon-btn danger arc-tbl-del-col" data-del-col="${idx}" aria-label="删除列">✕</button>`
              : renderPill('主键', 'accent')
            }
          </div>
        `).join('')}
      </div>

      ${!isNew ? `
        <div class="arc-inline-bar" style="margin-top:14px;">
          <button type="button" class="arc-btn danger-ghost" id="arc-tbl-clear-rows">🧹 清空全部行</button>
          <button type="button" class="arc-btn danger" id="arc-tbl-delete-table">🗑️ 删除此表</button>
        </div>
      ` : ''}
    `);

    const syncCols = () => {
      const b = sheet.bodyEl;
      schema.name = b.querySelector('#arc-tbl-name')?.value?.trim() || schema.name;
      if (isNew) schema.tableId = b.querySelector('#arc-tbl-id')?.value?.trim() || schema.tableId;
      schema.description = b.querySelector('#arc-tbl-desc')?.value?.trim() || '';
      schema.updateRule = b.querySelector('#arc-tbl-rule')?.value?.trim() || DEFAULT_CUSTOM_TABLE_UPDATE_RULE;
      schema.injectInPrefix = Boolean(b.querySelector('#arc-tbl-prefix')?.checked);
      const rows = [...b.querySelectorAll('.arc-col-editor-row')];
      schema.columns = rows.map(row => ({
        key: row.querySelector('[data-col-key]')?.value?.trim() || '',
        label: row.querySelector('[data-col-label]')?.value?.trim() || '',
        type: row.querySelector('[data-col-type]')?.value || 'string',
      })).filter(c => c.key);
    };

    sheet.bodyEl?.querySelector('#arc-tbl-add-col')?.addEventListener('click', () => {
      syncCols();
      schema.columns.push({ key: `col_${schema.columns.length + 1}`, label: '新列', type: 'string' });
      renderForm(sheet);
    });

    sheet.bodyEl?.querySelectorAll('.arc-tbl-del-col').forEach(btn => {
      btn.addEventListener('click', () => {
        syncCols();
        const idx = Number(btn.dataset.delCol);
        if (idx >= 0 && schema.columns.length > 1) {
          schema.columns.splice(idx, 1);
          renderForm(sheet);
        }
      });
    });

    sheet.bodyEl?.querySelector('#arc-tbl-clear-rows')?.addEventListener('click', async () => {
      if (!confirm(`确认清空「${schema.name || schema.tableId}」的全部数据行？`)) return;
      if (ledger.customTables?.[schema.tableId]) {
        ledger.customTables[schema.tableId].rows = [];
        await controller.saveActiveLedger({ immediate: true });
        showToast('🧹 已清空表数据行', 'info');
        onSaved?.();
        sheet.close('cleared');
      }
    });

    sheet.bodyEl?.querySelector('#arc-tbl-delete-table')?.addEventListener('click', async () => {
      if (!confirm(`确认永久删除自定义表「${schema.name || schema.tableId}」？`)) return;
      deleteCustomTableSchema(ledger, schema.tableId);
      await controller.saveActiveLedger({ immediate: true });
      showToast('🗑️ 已删除自定义表', 'info');
      onSaved?.();
      sheet.close('deleted');
    });

    sheet.syncCols = syncCols;
  };

  openSheetDialog({
    id: 'arc-table-structure-modal',
    title: isNew ? '➕ 新建空白自定义表' : `⚙️ 编辑表结构：${schema.name || schema.tableId}`,
    wide: true,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-tbl-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-tbl-save">💾 保存表结构</button>
    `,
    onMount: (sheet) => {
      renderForm(sheet);
      sheet.footerEl?.querySelector('#arc-tbl-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-tbl-save')?.addEventListener('click', async () => {
        sheet.syncCols?.();
        if (!schema.name) {
          showToast('请填写表名称', 'warn');
          return;
        }
        if (!/^tbl_[a-zA-Z0-9_-]+$/.test(schema.tableId)) {
          schema.tableId = `tbl_${schema.tableId.replace(/[^a-zA-Z0-9_-]/g, '') || generateShortUid()}`;
        }
        if (!schema.columns.some(c => c.key === schema.primaryKey) && schema.columns[0]) {
          schema.primaryKey = schema.columns[0].key;
        }
        upsertCustomTableSchema(ledger, schema);
        await controller.saveActiveLedger({ immediate: true });
        showToast('✅ 已保存表结构', 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

function openTableRowEditorModal({ tableId, row = null, ledger, controller, onSaved }) {
  const table = ledger?.customTables?.[tableId];
  const schema = table?.schema;
  if (!schema) return;
  const isNew = !row;

  openSheetDialog({
    id: 'arc-table-row-modal',
    title: isNew ? `➕ 新增行 · ${schema.name}` : `✏️ 编辑行 · ${schema.name}`,
    bodyHtml: (schema.columns || []).map(col => {
      const val = row ? row[col.key] : '';
      const displayVal = Array.isArray(val) ? val.join(', ') : (val ?? '');
      const isLong = String(displayVal).length > 50 || /desc|appearance|note|history|detail/i.test(col.key);
      return `
        <label class="arc-field">
          <span>${escapeHtml(col.label || col.key)} (${escapeHtml(col.key)})${col.key === schema.primaryKey ? ' · 主键' : ''}</span>
          ${isLong
            ? `<textarea class="arc-textarea" data-row-field="${escapeHtml(col.key)}" rows="3">${escapeHtml(displayVal)}</textarea>`
            : `<input class="arc-input" data-row-field="${escapeHtml(col.key)}" value="${escapeHtml(displayVal)}" ${!isNew && col.key === schema.primaryKey ? 'readonly' : ''}/>`
          }
        </label>
      `;
    }).join(''),
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-row-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-row-save">💾 保存行</button>
    `,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-row-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-row-save')?.addEventListener('click', async () => {
        const fieldEls = new Map();
        sheet.bodyEl?.querySelectorAll('[data-row-field]').forEach(el => {
          fieldEls.set(el.dataset.rowField, el);
        });
        const nextRow = {};
        for (const col of schema.columns || []) {
          const el = fieldEls.get(col.key);
          const raw = el?.value?.trim() ?? '';
          if (col.type === 'number' && raw !== '' && Number.isFinite(Number(raw))) {
            nextRow[col.key] = Number(raw);
          } else if (col.type === 'boolean') {
            nextRow[col.key] = /^(true|1|yes|是)$/i.test(raw);
          } else if (col.type === 'array') {
            nextRow[col.key] = raw.split(/[,，、]/).map(s => s.trim()).filter(Boolean);
          } else {
            nextRow[col.key] = raw;
          }
        }
        if (!nextRow[schema.primaryKey]) {
          showToast(`主键「${schema.primaryKey}」不能为空`, 'warn');
          return;
        }
        const saved = upsertCustomTableRow(ledger, tableId, nextRow, { sourceFloor: null, fromUser: true });
        if (!saved) {
          showToast('❌ 保存数据行失败', 'error');
          return;
        }
        ledger.staticPrefixSnapshot = null;
        ledger.updatedAt = Date.now();
        await controller.saveActiveLedger({ immediate: true });
        showToast('✅ 已保存数据行', 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

function openWorldEntryModal({ kind, entry = null, ledger, controller, onSaved }) {
  const isNew = !entry;
  const kindLabel = kind === 'locations' ? '地点' : (kind === 'factions' ? '势力' : '物品');
  const target = entry || { id: `${kind.slice(0, 3)}_${generateShortUid()}`, name: '', status: 'active', description: '' };

  openSheetDialog({
    id: 'arc-world-entry-modal',
    title: isNew ? `➕ 新增${kindLabel}` : `✏️ 编辑${kindLabel}：${target.name || target.id}`,
    bodyHtml: `
      <div class="arc-form-grid">
        <label class="arc-field">
          <span>名称</span>
          <input class="arc-input" id="arc-we-name" value="${escapeHtml(target.name || '')}"/>
        </label>
        <label class="arc-field">
          <span>状态 (active / destroyed / disbanded 等)</span>
          <input class="arc-input" id="arc-we-status" value="${escapeHtml(target.status || 'active')}"/>
        </label>
      </div>
      ${kind === 'items' ? `
        <label class="arc-field">
          <span>当前持有者 (owner)</span>
          <input class="arc-input" id="arc-we-owner" value="${escapeHtml(target.owner || '')}"/>
        </label>
      ` : ''}
      ${kind === 'factions' ? `
        <label class="arc-field">
          <span>立场 (stance)</span>
          <input class="arc-input" id="arc-we-stance" value="${escapeHtml(target.stance || '')}"/>
        </label>
      ` : ''}
      <label class="arc-field">
        <span>描述与备注</span>
        <textarea class="arc-textarea" id="arc-we-desc" rows="3">${escapeHtml(target.description || '')}</textarea>
      </label>
    `,
    footerHtml: `
      <button type="button" class="arc-btn arc-btn-ghost" id="arc-we-cancel">取消</button>
      <button type="button" class="arc-btn primary" id="arc-we-save">💾 保存</button>
    `,
    onMount: (sheet) => {
      sheet.footerEl?.querySelector('#arc-we-cancel')?.addEventListener('click', () => sheet.close('cancel'));
      sheet.footerEl?.querySelector('#arc-we-save')?.addEventListener('click', async () => {
        const b = sheet.bodyEl;
        const name = b.querySelector('#arc-we-name')?.value?.trim() || '';
        if (!name) {
          showToast('请填写名称', 'warn');
          return;
        }
        target.name = name;
        target.status = b.querySelector('#arc-we-status')?.value?.trim() || 'active';
        target.description = b.querySelector('#arc-we-desc')?.value?.trim() || '';
        if (kind === 'items') target.owner = b.querySelector('#arc-we-owner')?.value?.trim() || '';
        if (kind === 'factions') target.stance = b.querySelector('#arc-we-stance')?.value?.trim() || '';

        if (!Array.isArray(ledger.worldState[kind])) ledger.worldState[kind] = [];
        if (isNew) ledger.worldState[kind].push(target);
        await controller.saveActiveLedger({ immediate: true });
        showToast(`✅ 已保存${kindLabel}`, 'ok');
        onSaved?.();
        sheet.close('saved');
      });
    },
  });
}

export function renderWorldTab({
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

  const subTab = uiState.worldSubTab || 'tables'; // 'tables' | 'builtins' | 'evolution'
  const ws = ledger.worldState || {};
  const ss = ws.sceneState || {};
  const tables = Object.values(ledger.customTables || {}).filter(t => t?.schema);
  const overrides = Array.isArray(ws.canonicalOverrides) ? ws.canonicalOverrides : [];
  const clocks = Array.isArray(ws.clocks) ? ws.clocks : [];
  const disabledSet = new Set((ledger.disabledBuiltins || []).map(s => String(s).toLowerCase()));

  const sceneHtml = `
    <section class="arc-card arc-scene-strip">
      <div class="arc-card-head">
        <div>
          <h2 class="arc-card-title-text">📍 当前场景</h2>
          <p class="arc-card-sub">
            ${escapeHtml([
              ss.storyTime ? `时间:${ss.storyTime}` : '',
              ss.location ? `地点:${ss.location}` : '',
              Array.isArray(ss.presentPeers) && ss.presentPeers.length > 0
                ? `在场:${ss.presentPeers.map(pid => ledger.peers?.[pid]?.name || pid).join('、')}`
                : '',
              ss.atmosphere ? `氛围:${ss.atmosphere}` : '',
              ss.ongoingActivity ? `进行中:${ss.ongoingActivity}` : '',
            ].filter(Boolean).join(' · ') || '等待写档观察员捕获场景状态')}
          </p>
        </div>
        <button type="button" class="arc-btn arc-btn-sm" id="arc-open-mvu-btn">📊 MVU 镜像 (${(ledger.mvuMirror?.trackedKeys || []).length})</button>
      </div>
    </section>
  `;

  const segHtml = `
    <div class="arc-subnav-bar">
      ${renderSegmentedControl({
        id: 'arc-world-seg',
        ariaLabel: '世界与表分类',
        activeValue: subTab,
        dataAttr: 'worldSeg',
        options: [
          { value: 'tables', label: '自定义表', badge: String(tables.length) },
          { value: 'builtins', label: '地点·势力·物品', badge: String((ws.locations?.length || 0) + (ws.factions?.length || 0) + (ws.items?.length || 0)) },
          { value: 'evolution', label: '变更与时钟', badge: String(overrides.length + clocks.length) },
        ],
      })}
    </div>
  `;

  let bodyHtml = '';

  if (subTab === 'tables') {
    bodyHtml = `
      <div class="arc-inline-bar">
        <button type="button" class="arc-btn primary" id="arc-open-schema-wizard">✨ AI 读卡建表</button>
        <div class="arc-btn-group">
          <button type="button" class="arc-btn arc-btn-sm" id="arc-new-blank-table">➕ 空白表</button>
          <button type="button" class="arc-btn arc-btn-sm" id="arc-export-tpl-btn">📤 导出模板</button>
          <button type="button" class="arc-btn arc-btn-sm" id="arc-import-tpl-btn">📥 导入模板</button>
        </div>
      </div>

      ${tables.length === 0
        ? `<div class="arc-empty-card">暂无自定义表。点击上方「✨ AI 读卡建表」，系统会自动规避内置模块与 MVU 字段，为本卡量身设计 1~3 张专属状态表。</div>`
        : `<div class="arc-card-stack">
            ${tables.map(t => {
              const s = t.schema;
              const rows = Array.isArray(t.rows) ? t.rows : [];
              const cols = Array.isArray(s.columns) ? s.columns : [];
              return `
                <section class="arc-card">
                  <div class="arc-card-head">
                    <div>
                      <h3 class="arc-card-title-text">${escapeHtml(s.name || s.tableId)} ${renderPill(`${rows.length}行 · ${cols.length}列`, 'muted')} ${s.injectInPrefix === false ? renderPill('@D1 按需', 'accent') : renderPill('常驻前缀', 'ok')}</h3>
                      ${s.description ? `<p class="arc-card-sub">${escapeHtml(s.description)}</p>` : ''}
                    </div>
                    <div class="arc-btn-group">
                      <button type="button" class="arc-btn arc-btn-sm" data-seed-tbl="${escapeHtml(s.tableId)}">🌱 补初始行</button>
                      <button type="button" class="arc-btn arc-btn-sm" data-add-row="${escapeHtml(s.tableId)}">➕ 加行</button>
                      <button type="button" class="arc-btn arc-btn-sm" data-edit-tbl="${escapeHtml(s.tableId)}">⚙️ 结构</button>
                    </div>
                  </div>
                  ${rows.length === 0
                    ? `<div class="arc-hint-line">暂无数据行，可点「🌱 补初始行」让 AI 从世界书自动填充，或点「➕ 加行」手动录入。</div>`
                    : `<div class="arc-table-cards">
                        ${rows.slice(0, 60).map((r, rIdx) => `
                          <div class="arc-table-row-card">
                            <div class="arc-table-row-fields">
                              ${cols.map(c => {
                                const v = r[c.key];
                                const str = Array.isArray(v) ? v.join('、') : String(v ?? '');
                                return `<div class="arc-kv-item"><span class="arc-kv-k">${escapeHtml(c.label || c.key)}</span><span class="arc-kv-v">${escapeHtml(str || '—')}</span></div>`;
                              }).join('')}
                            </div>
                            <div class="arc-record-actions">
                              <button type="button" class="arc-icon-btn" data-edit-row-tbl="${escapeHtml(s.tableId)}" data-edit-row-idx="${rIdx}" aria-label="编辑行">✏️</button>
                              <button type="button" class="arc-icon-btn danger" data-del-row-tbl="${escapeHtml(s.tableId)}" data-del-row-idx="${rIdx}" aria-label="删除行">🗑️</button>
                            </div>
                          </div>
                        `).join('')}
                      </div>`
                  }
                </section>
              `;
            }).join('')}
          </div>`
      }
    `;
  } else if (subTab === 'builtins') {
    const renderBuiltinSection = (kind, title, icon) => {
      const list = Array.isArray(ws[kind]) ? ws[kind] : [];
      const enabled = !disabledSet.has(kind);
      return `
        <section class="arc-card ${enabled ? '' : 'is-paused'}">
          <div class="arc-card-head">
            <div>
              <h3 class="arc-card-title-text">${icon} ${title} (${list.length})</h3>
              <p class="arc-card-sub">${enabled ? '已启用并同步给 Observer 与静态宽前缀' : '已停用，不再追踪或注入'}</p>
            </div>
            <div class="arc-btn-group">
              ${enabled ? `<button type="button" class="arc-btn arc-btn-sm" data-add-world="${kind}">➕ 新增</button>` : ''}
              ${renderSwitch({ checked: enabled, ariaLabel: `启用内置${title}`, dataAttrs: { toggleBuiltin: kind } })}
            </div>
          </div>
          ${list.length === 0
            ? `<div class="arc-hint-line">暂无${title}条目</div>`
            : `<div class="arc-card-stack">
                ${list.map((item, idx) => {
                  const st = String(item.status || 'active');
                  const isActive = st.toLowerCase() === 'active';
                  return `
                    <div class="arc-mini-card">
                      <div class="arc-mini-card-head">
                        <div class="arc-pill-row">
                          <strong>${escapeHtml(item.name || item.id)}</strong>
                          ${!isActive ? renderPill(st, 'warn') : ''}
                          ${item.owner ? renderPill(`持有:${item.owner}`, 'muted') : ''}
                          ${item.stance ? renderPill(item.stance, 'accent') : ''}
                        </div>
                        <div class="arc-record-actions">
                          <button type="button" class="arc-icon-btn" data-edit-world-kind="${kind}" data-edit-world-idx="${idx}" aria-label="编辑">✏️</button>
                          <button type="button" class="arc-icon-btn danger" data-del-world-kind="${kind}" data-del-world-idx="${idx}" aria-label="删除">🗑️</button>
                        </div>
                      </div>
                      ${item.description ? `<div class="arc-mini-card-body">${escapeHtml(item.description)}</div>` : ''}
                    </div>
                  `;
                }).join('')}
              </div>`
          }
        </section>
      `;
    };
    bodyHtml = renderBuiltinSection('locations', '地点', '🗺️')
      + renderBuiltinSection('factions', '势力阵营', '🚩')
      + renderBuiltinSection('items', '关键物品', '🎒');
  } else {
    bodyHtml = `
      <section class="arc-card">
        <div class="arc-card-head">
          <div>
            <h3 class="arc-card-title-text">⚡ 不可逆现实变更 (${overrides.length})</h3>
            <p class="arc-card-sub">凌驾于开局世界书设定的既定大事（人物死亡、势力覆灭、官职巨变等）</p>
          </div>
        </div>
        ${overrides.length === 0
          ? `<div class="arc-hint-line">暂无不可逆现实变更</div>`
          : `<div class="arc-card-stack">
              ${overrides.map((ov, idx) => `
                <div class="arc-mini-card">
                  <div class="arc-mini-card-head">
                    <div class="arc-pill-row">
                      ${renderPill(ov.category || 'status', 'warn')}
                      <strong>${escapeHtml(ov.subject || '')}</strong>
                    </div>
                    <button type="button" class="arc-icon-btn danger" data-del-override="${idx}" aria-label="移除变更">🗑️</button>
                  </div>
                  <div class="arc-mini-card-body">${escapeHtml(ov.summary || '')}</div>
                </div>
              `).join('')}
            </div>`
        }
      </section>

      <section class="arc-card">
        <div class="arc-card-head">
          <div>
            <h3 class="arc-card-title-text">⏳ 离线势力进度钟 (${clocks.length})</h3>
            <p class="arc-card-sub">暗线推进倒计时（可在中枢 → 运行与召回设置中开启自动推进）</p>
          </div>
        </div>
        ${clocks.length === 0
          ? `<div class="arc-hint-line">暂无活跃进度钟</div>`
          : `<div class="arc-card-stack">
              ${clocks.map((clk, idx) => `
                <div class="arc-mini-card">
                  <div class="arc-mini-card-head">
                    <strong>${escapeHtml(clk.name || clk.id)} (${escapeHtml(clk.current ?? 0)}/${escapeHtml(clk.max ?? 4)})</strong>
                    <div class="arc-btn-group">
                      <button type="button" class="arc-btn arc-btn-xs" data-clock-step="${idx}" data-delta="-1">－</button>
                      <button type="button" class="arc-btn arc-btn-xs" data-clock-step="${idx}" data-delta="1">＋</button>
                    </div>
                  </div>
                  <div class="arc-progress-bar" style="margin:4px 0;"><div class="arc-progress-fill" style="width:${Math.min(100, Math.round(((Number(clk.current) || 0) / Math.max(1, Number(clk.max) || 4)) * 100))}%;"></div></div>
                  ${clk.triggerEffect ? `<div class="arc-mini-card-body">满格后果：${escapeHtml(clk.triggerEffect)}</div>` : ''}
                </div>
              `).join('')}
            </div>`
        }
      </section>
    `;
  }

  container.innerHTML = sceneHtml + segHtml + bodyHtml;

  /* ---- Bindings ---- */

  container.querySelector('#arc-open-mvu-btn')?.addEventListener('click', () => openMvuMirrorModal({ ledger }));

  container.querySelectorAll('[data-world-seg]').forEach(btn => {
    btn.addEventListener('click', () => {
      uiState.worldSubTab = btn.dataset.worldSeg || 'tables';
      onRefresh?.({ preserveScroll: false });
    });
  });

  if (subTab === 'tables') {
    container.querySelector('#arc-open-schema-wizard')?.addEventListener('click', () => {
      openSchemaWizardModal({ controller, onApplied: () => onRefresh?.({ preserveScroll: true }) });
    });
    container.querySelector('#arc-new-blank-table')?.addEventListener('click', () => {
      openTableStructureModal({ ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
    });
    container.querySelector('#arc-export-tpl-btn')?.addEventListener('click', async () => {
      const tpl = exportTableTemplates(ledger);
      const jsonStr = typeof tpl === 'string' ? tpl : JSON.stringify(tpl, null, 2);
      downloadJsonFile(`foxfolio-table-templates-${Date.now()}.json`, jsonStr);
      await copyTextToClipboard(jsonStr);
      showToast('✅ 已导出并复制自定义表模板 JSON', 'ok');
    });
    container.querySelector('#arc-import-tpl-btn')?.addEventListener('click', () => {
      openSheetDialog({
        id: 'arc-import-tpl-modal',
        title: '📥 导入自定义表模板',
        bodyHtml: `<textarea class="arc-textarea arc-mono" id="arc-import-tpl-ta" rows="8" placeholder="在此粘贴模板 JSON..."></textarea>`,
        footerHtml: `<button type="button" class="arc-btn arc-btn-ghost" id="arc-imp-cancel">取消</button><button type="button" class="arc-btn primary" id="arc-imp-apply">导入</button>`,
        onMount: (sheet) => {
          sheet.footerEl?.querySelector('#arc-imp-cancel')?.addEventListener('click', () => sheet.close('cancel'));
          sheet.footerEl?.querySelector('#arc-imp-apply')?.addEventListener('click', async () => {
            try {
              const parsed = JSON.parse(sheet.bodyEl?.querySelector('#arc-import-tpl-ta')?.value || '');
              importTableTemplates(ledger, parsed);
              await controller.saveActiveLedger({ immediate: true });
              showToast('✅ 模板导入成功', 'ok');
              onRefresh?.({ preserveScroll: true });
              sheet.close('imported');
            } catch (err) {
              showToast(`❌ JSON 解析失败：${err?.message || err}`, 'error');
            }
          });
        },
      });
    });

    container.querySelectorAll('[data-edit-tbl]').forEach(btn => {
      btn.addEventListener('click', () => {
        openTableStructureModal({
          tableId: btn.dataset.editTbl,
          ledger,
          controller,
          onSaved: () => onRefresh?.({ preserveScroll: true }),
        });
      });
    });
    container.querySelectorAll('[data-add-row]').forEach(btn => {
      btn.addEventListener('click', () => {
        openTableRowEditorModal({
          tableId: btn.dataset.addRow,
          ledger,
          controller,
          onSaved: () => onRefresh?.({ preserveScroll: true }),
        });
      });
    });
    container.querySelectorAll('[data-seed-tbl]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        showToast('⏳ 正在从世界书补齐初始数据行...', 'info');
        try {
          const res = await controller.seedTableInitialRows(btn.dataset.seedTbl);
          showToast(res?.error ? `❌ ${res.error}` : `✅ 已补齐 ${res?.added ?? 0} 行`, res?.error ? 'error' : 'ok');
          onRefresh?.({ preserveScroll: true });
        } finally {
          btn.disabled = false;
        }
      });
    });
    container.querySelectorAll('[data-edit-row-tbl]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tid = btn.dataset.editRowTbl;
        const row = ledger.customTables?.[tid]?.rows?.[Number(btn.dataset.editRowIdx)];
        if (row) openTableRowEditorModal({ tableId: tid, row, ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
      });
    });
    container.querySelectorAll('[data-del-row-tbl]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const tid = btn.dataset.delRowTbl;
        const idx = Number(btn.dataset.delRowIdx);
        const rows = ledger.customTables?.[tid]?.rows;
        if (!Array.isArray(rows) || !confirm('确认删除该行数据？')) return;
        rows.splice(idx, 1);
        await controller.saveActiveLedger({ immediate: true });
        showToast('🗑️ 已删除数据行', 'info');
        onRefresh?.({ preserveScroll: true });
      });
    });
  }

  if (subTab === 'builtins') {
    container.querySelectorAll('[data-toggle-builtin]').forEach(input => {
      input.addEventListener('change', async () => {
        const kind = input.dataset.toggleBuiltin;
        const set = new Set((ledger.disabledBuiltins || []).map(s => String(s).toLowerCase()));
        if (input.checked) set.delete(kind);
        else set.add(kind);
        ledger.disabledBuiltins = [...set];
        await controller.saveActiveLedger({ immediate: true });
        showToast(`${input.checked ? '✅ 已启用' : '⏸️ 已停用'}内置模块 ${kind}`, 'info');
        onRefresh?.({ preserveScroll: true });
      });
    });
    container.querySelectorAll('[data-add-world]').forEach(btn => {
      btn.addEventListener('click', () => {
        openWorldEntryModal({ kind: btn.dataset.addWorld, ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
      });
    });
    container.querySelectorAll('[data-edit-world-kind]').forEach(btn => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.editWorldKind;
        const entry = ws[kind]?.[Number(btn.dataset.editWorldIdx)];
        if (entry) openWorldEntryModal({ kind, entry, ledger, controller, onSaved: () => onRefresh?.({ preserveScroll: true }) });
      });
    });
    container.querySelectorAll('[data-del-world-kind]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.delWorldKind;
        const idx = Number(btn.dataset.delWorldIdx);
        if (!Array.isArray(ws[kind]) || !confirm('确认删除此世界条目？')) return;
        ws[kind].splice(idx, 1);
        await controller.saveActiveLedger({ immediate: true });
        showToast('🗑️ 已删除条目', 'info');
        onRefresh?.({ preserveScroll: true });
      });
    });
  }

  if (subTab === 'evolution') {
    container.querySelectorAll('[data-del-override]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.delOverride);
        if (!confirm('确认移除此条不可逆现实变更？')) return;
        overrides.splice(idx, 1);
        await controller.saveActiveLedger({ immediate: true });
        onRefresh?.({ preserveScroll: true });
      });
    });
    container.querySelectorAll('[data-clock-step]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const clk = clocks[Number(btn.dataset.clockStep)];
        if (!clk) return;
        const delta = Number(btn.dataset.delta) || 0;
        const max = Math.max(1, Number(clk.max) || 4);
        clk.current = Math.max(0, Math.min(max, (Number(clk.current) || 0) + delta));
        clk.status = clk.current >= max ? 'triggered' : 'active';
        await controller.saveActiveLedger({ immediate: true });
        onRefresh?.({ preserveScroll: true });
      });
    });
  }
}
