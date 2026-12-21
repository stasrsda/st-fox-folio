import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SCHEMA_BOOTSTRAP_PROMPT,
  DEFAULT_CUSTOM_TABLE_UPDATE_RULE,
  proposeCardSchemas,
} from '../src/schema-bootstrap.js';
import { runObserverBatch } from '../src/write-agents.js';
import {
  compileStaticPrefixSnapshot,
  compileDynamicInjection,
} from '../src/compiler.js';
import {
  createEmptyLedger,
  upsertCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';

describe('Table & Schema Optimizations (20261221-4)', () => {
  it('includes built-in 5-module dedup rules and 1~3 table / 3~6 column restraint in DEFAULT_SCHEMA_BOOTSTRAP_PROMPT', () => {
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /内置模块避重铁律/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /peer\.appearance/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /relations/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /threads/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /worldState\.locations\/factions\/items/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /canonicalOverrides/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /1~3\s*张/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /3~6\s*列/);
    assert.match(DEFAULT_SCHEMA_BOOTSTRAP_PROMPT, /peer_id/);
  });

  it('falls back empty AI-proposed updateRule to DEFAULT_CUSTOM_TABLE_UPDATE_RULE and preserves explicit updateRule', async () => {
    const res = await proposeCardSchemas({
      cardData: { name: '林栖', description: '修仙宗门外门弟子' },
      worldInfoEntries: [],
      apiConfig: {
        customTransport: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  tables: [
                    {
                      tableId: 'tbl_cultivation',
                      name: '境界与暗伤',
                      primaryKey: 'peer_id',
                      columns: [
                        { key: 'peer_id', label: '人物标识', type: 'string' },
                        { key: 'realm', label: '境界', type: 'string' },
                      ],
                    },
                    {
                      tableId: 'tbl_ledger_funds',
                      name: '商号账目',
                      primaryKey: 'account_id',
                      updateRule: '仅在灵石收支结算时更新余额',
                      columns: [
                        { key: 'account_id', label: '账户', type: 'string' },
                        { key: 'balance', label: '余额', type: 'number' },
                      ],
                    },
                  ],
                }),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      },
    });

    assert.equal(res.tables.length, 2);
    const t1 = res.tables.find(t => t.tableId === 'tbl_cultivation');
    const t2 = res.tables.find(t => t.tableId === 'tbl_ledger_funds');
    assert.equal(t1.updateRule, DEFAULT_CUSTOM_TABLE_UPDATE_RULE);
    assert.equal(t2.updateRule, '仅在灵石收支结算时更新余额');
  });

  it('prioritizes constant:true worldbook entries ahead of ordinary entries under tight digest truncation', async () => {
    let capturedUserPrompt = '';
    const filler = '普通支线背景描述'.repeat(80);
    await proposeCardSchemas({
      cardData: { name: '沈砚' },
      maxWorldbookChars: 420,
      worldInfoEntries: [
        { comment: '普通支线甲', key: ['支线甲'], constant: false, content: filler },
        { comment: '普通支线乙', key: ['支线乙'], constant: false, content: filler },
        { comment: '核心世界法则', key: ['灵气法则'], constant: true, content: '本界灵气枯竭，筑基须借古玉。' },
      ],
      apiConfig: {
        customTransport: async (req) => {
          capturedUserPrompt = req.userPrompt || '';
          return {
            choices: [
              {
                message: { content: JSON.stringify({ tables: [] }) },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });

    const parsed = JSON.parse(capturedUserPrompt);
    assert.ok(parsed.worldbookDigest.includes('核心世界法则'), 'constant worldbook entry should be prioritized');
    assert.ok(parsed.worldbookDigest.includes('筑基须借古玉'));
    assert.ok(parsed.worldbookDigest.length <= 420);
  });

  it('passes rich customTableSchemas (description, updateRule, columns, existingKeys) and slim knownLocations/Factions/Items (respecting disabledBuiltins) to Observer', async () => {
    const ledger = createEmptyLedger({ chatId: 'chat_tbl_obs', characterName: '苏青' });
    ledger.disabledBuiltins = ['factions'];
    ledger.worldState.locations.push({ id: 'loc_tavern', name: '听雨楼', status: '营业中' });
    ledger.worldState.factions.push({ id: 'fac_hidden', name: '暗影盟', stance: '敌对' });
    ledger.worldState.items.push({ id: 'item_jade', name: '青玉佩', owner: 'user', status: 'active' });

    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_injuries',
      name: '伤势与暗疾',
      description: '追踪人物未愈旧伤与中毒状态',
      primaryKey: 'peer_id',
      columns: [
        { key: 'peer_id', label: '人物标识', type: 'string' },
        { key: 'name', label: '姓名', type: 'string' },
        { key: 'wound', label: '伤势', type: 'string' },
        { key: 'severity', label: '严重度', type: 'number' },
      ],
      updateRule: '',
    });
    upsertCustomTableRow(ledger, 'tbl_injuries', {
      peer_id: 'peer_su',
      name: '苏青',
      wound: '左肩旧箭伤',
      severity: 3,
    });

    let capturedSystem = '';
    let capturedUser = '';
    const chat = [
      { name: 'User', is_user: true, mes: '我推开听雨楼的门，把青玉佩放在桌上。' },
    ];

    await runObserverBatch({
      ledger,
      chat,
      floors: [0],
      apiConfig: {
        customTransport: async (req) => {
          capturedSystem = req.systemPrompt || '';
          capturedUser = req.userPrompt || '';
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    frame: 'present',
                    observations: [
                      {
                        id: 'obs_0_1',
                        category: 'event',
                        visibility: 'spoken',
                        knownBy: ['user'],
                        fact: '主角在听雨楼取出青玉佩。',
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          };
        },
      },
    });

    assert.match(capturedSystem, /knownLocations/);
    assert.match(capturedSystem, /existingKeys/);
    assert.match(capturedSystem, /updateRule/);

    const payload = JSON.parse(capturedUser);
    assert.equal(payload.customTableSchemas.length, 1);
    assert.equal(payload.customTableSchemas[0].tableId, 'tbl_injuries');
    assert.equal(payload.customTableSchemas[0].description, '追踪人物未愈旧伤与中毒状态');
    assert.equal(payload.customTableSchemas[0].updateRule, DEFAULT_CUSTOM_TABLE_UPDATE_RULE);
    assert.deepEqual(payload.customTableSchemas[0].columns, [
      { key: 'peer_id', label: '人物标识' },
      { key: 'name', label: '姓名' },
      { key: 'wound', label: '伤势' },
      { key: 'severity', label: '严重度', type: 'number' },
    ]);
    assert.deepEqual(payload.customTableSchemas[0].existingKeys, ['peer_su(苏青)']);

    assert.deepEqual(payload.knownLocations, [{ id: 'loc_tavern', name: '听雨楼', status: '营业中' }]);
    assert.deepEqual(payload.knownItems, [{ id: 'item_jade', name: '青玉佩', owner: 'user', status: 'active' }]);
    assert.equal(payload.knownFactions, undefined, 'disabled builtin factions should not be sent');
  });

  it('renders non-active status on items/factions and prioritizes active world entries ahead of destroyed/disbanded ones under tight static budget', () => {
    const ledger = createEmptyLedger({ chatId: 'chat_world_prio', characterName: '谢长风' });
    ledger.worldState.items.push(
      {
        id: 'item_broken',
        name: '碎裂古镜',
        owner: 'user',
        status: 'destroyed',
        description: '在火场中彻底碎成粉末的旧镜，详细描述'.repeat(12),
      },
      {
        id: 'item_active',
        name: '玄铁令',
        owner: 'user',
        status: 'active',
        description: '可调动北境驿站的令牌',
      },
    );
    ledger.worldState.factions.push(
      {
        id: 'fac_dead',
        name: '黑风帮',
        status: 'disbanded',
        stance: '敌对',
        description: '已被官府剿灭的旧帮派，往事记录'.repeat(12),
      },
      {
        id: 'fac_live',
        name: '锦衣卫',
        status: 'active',
        stance: '中立',
        currentActivity: '追查盐引案',
      },
    );

    // 1. Generous budget: both appear, non-active status is explicitly printed, active status is omitted
    const full = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000 });
    assert.ok(full.text.includes('[物品:碎裂古镜] 状态:destroyed | 持有:user'));
    assert.ok(full.text.includes('[物品:玄铁令] 持有:user | 可调动北境驿站的令牌'));
    assert.ok(!full.text.includes('[物品:玄铁令] 状态:active'));
    assert.ok(full.text.includes('[势力:黑风帮] 状态:disbanded'));
    assert.ok(full.text.includes('[势力:锦衣卫] 中立 | 追查盐引案'));
    assert.ok(!full.text.includes('[势力:锦衣卫] 状态:active'));

    // 2. Tight budget: active items & factions survive while destroyed/disbanded ones are trimmed first
    const tight = compileStaticPrefixSnapshot(ledger, { budgetTokens: 110 });
    assert.ok(tight.text.includes('[物品:玄铁令]'), 'active item should survive tight budget');
    assert.ok(tight.text.includes('[势力:锦衣卫]'), 'active faction should survive tight budget');
    assert.ok(!tight.text.includes('[物品:碎裂古镜]'), 'destroyed item should be trimmed before active item');
    assert.ok(!tight.text.includes('[势力:黑风帮]'), 'disbanded faction should be trimmed before active faction');
  });

  it('auto-expands peer_id-keyed custom table rows inside @D1 spotlight peer dossiers (even if injectInPrefix is false) while respecting MVU dedup', () => {
    const ledger = createEmptyLedger({ chatId: 'chat_d1_tbl', characterName: '林晚' });
    ledger.peers.peer_lin = {
      id: 'peer_lin',
      name: '林晚',
      aliases: ['晚娘'],
      tier: 'core',
      status: 'active',
      summary: '青囊阁掌柜',
    };
    ledger.worldState.sceneState.presentPeers = ['peer_lin'];
    ledger.mvuMirror = { trackedKeys: ['lin.affection', 'spirit_stone'] };

    // Peer-keyed table with injectInPrefix: false (only shown on-demand in @D1 spotlight)
    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_cultivation',
      name: '修为与灵根',
      primaryKey: 'peer_id',
      injectInPrefix: false,
      columns: [
        { key: 'peer_id', label: '人物标识', type: 'string' },
        { key: 'name', label: '姓名', type: 'string' },
        { key: 'realm', label: '境界', type: 'string' },
        { key: 'affection', label: '好感度', type: 'number' }, // MVU tracked leaf -> must be deduped
        { key: 'injury', label: '暗伤', type: 'string' },
      ],
    });
    upsertCustomTableRow(ledger, 'tbl_cultivation', {
      peer_id: 'peer_lin',
      name: '林晚',
      realm: '筑基中期',
      affection: 78,
      injury: '灵脉微损',
    });

    // Non-peer global table -> must NOT attach to peer dossier
    upsertCustomTableSchema(ledger, {
      tableId: 'tbl_market',
      name: '坊市物价',
      primaryKey: 'item_code',
      injectInPrefix: false,
      columns: [
        { key: 'item_code', label: '编号', type: 'string' },
        { key: 'price', label: '价格', type: 'number' },
      ],
    });
    upsertCustomTableRow(ledger, 'tbl_market', {
      item_code: 'herb_01',
      price: 50,
    });

    const staticSnap = compileStaticPrefixSnapshot(ledger, { budgetTokens: 18000 });
    assert.ok(!staticSnap.text.includes('修为与灵根'), 'injectInPrefix:false table stays out of static prefix');

    const dynamic = compileDynamicInjection({
      ledger,
      latestUserText: '林晚，你的灵脉还疼吗？',
    });
    assert.ok(dynamic.text.includes('【在场与本轮焦点人物完整档案（展开）】'));
    assert.ok(dynamic.text.includes('[表·修为与灵根] 境界:筑基中期 | 暗伤:灵脉微损'));
    assert.ok(!dynamic.text.includes('好感度:78'), 'MVU-tracked column should be deduplicated in @D1 spotlight');
    assert.ok(!dynamic.text.includes('坊市物价'), 'non-peer table should not appear inside peer dossier');
  });
});
