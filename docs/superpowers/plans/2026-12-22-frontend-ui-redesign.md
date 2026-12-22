# 狐影笺 (FoxFolio) 前端交互与 UI 重置实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将狐影笺（FoxFolio）4,400 行内联 UI 从 `index.js` 拆离为模块化纯 ESM `src/ui/`，重写手机优先 4 页签 + 独立原生 `<dialog>` 弹层交互、显性 7 槽位开关总控与 Nano Banana 精绘融合视觉系统（构建号 `20261221-5`）。

**Architecture:** 保留 `index.js` 作为纯控制器（`createArcLedgerController`）与宿主生命周期入口，将全部前端渲染与交互拆为 10 个职责单一的纯 ESM 模块（`src/ui/*.js`）及一套重写后的现代响应式样式表（`style.css`）。所有配置表单（API Key、10 个提示词、运行与召回节拍、皮肤、轨迹预览、维护危险区、人物详档、SVG 图谱、AI 建表、行/列编辑）均通过统一原生 `<dialog>` Bottom Sheet / 居中弹窗呈现，主页面零 `<details>` 大抽屉。

**Tech Stack:** Pure Vanilla ES Modules (Zero-build, zero runtime deps), Native HTML `<dialog>` & `popover`, CSS Container Queries (`@container`), `@starting-style`, `transition-behavior: allow-discrete`, Nano Banana (`image-generator`), Node.js `node:test`.

**Spec:** [2026-12-21-frontend-ui-redesign-design.md](file:///d:/str/st-arc-ledger/docs/superpowers/specs/2026-12-21-frontend-ui-redesign-design.md)

## Global Constraints

- 零构建、纯 Vanilla ES Modules，严禁引入任何 npm 运行期依赖或构建脚本。
- Node.js 测试环境无 DOM：`index.js` 与所有 `src/ui/*.js` 在 Node 中被 `import` 时不得访问未守卫的 `window`/`document`。
- 不修改任何底层记忆模块（`ledger-store.js`、`compiler.js`、`write-agents.js`、`local-search.js` 等）和 `createDefaultSettingsV2()` 字段结构。
- 不得污染 SillyTavern 宿主全局 `:root` 的 `color-scheme`、`overflow` 或聊天气泡样式；`color-scheme` 仅作用于插件顶层弹层（`#arc-ledger-modal`、`.arc-sheet-dialog`、`#arc-orb-quick-menu`）。
- 手机端 320px 视口零横向溢出；`@media (pointer: coarse)` 触控目标 `>= 44×44px`；固定底栏适配 `env(safe-area-inset-bottom)` 且滚动容器设置 `scroll-padding-bottom`。
- 所有新增 `src/ui/*.js` 与 `assets/ui-*.png` 必须完整登记在 `index.js` 的 `PLUGIN_ASSET_FILES`，且 `manifest.json` `"build"` 与 `index.js` `UI_BUILD_ID` 同步更新为 `'20261221-5'`。

## Review Focus

1. **空增强槽拨开防空跑**：用户在「中枢」直接打开决策路由 / 向量召回 / 精排开关但该槽 `baseUrl` 或 `apiKey` 为空时，不得静默启用导致后续请求报错，必须自动弹出对应 API 配置弹窗并提示填写。
2. **手机双层 `<dialog>` 滚动锁与轻点外部关闭**：主工作台与二级 Bottom Sheet 同时打开时，在 Safari（无 `closedby`）下滑动文本拖出弹窗边界不得误关弹窗，且滚动弹窗不得穿透滚动酒馆聊天区。
3. **跨主题 XSS 与空白账本容错**：角色名、观察事实、自定义表列名/单元格包含 `<script>`、`"`、`'` 或账本处于刚创建/群聊休眠态（`ledger === null`）时，所有 Tab 与弹窗均安全转义、不抛异常。
4. **入口防呆与双向同步**：在皮肤弹窗或酒馆扩展抽屉里试图同时关闭「悬浮玉狐球」与「魔法棒菜单」时，必须强制保留至少一个入口并同步三处复选框状态。
5. **在线更新缓存列表完整性**：若遗漏任意新拆出的 `src/ui/*.js` 或新 `assets/ui-*.png` 在 `PLUGIN_ASSET_FILES` 中，酒馆客户端更新后会加载旧缓存或 404；单测必须自动断言磁盘文件与 `PLUGIN_ASSET_FILES` 一一对应。

---

## File Structure

- **Create (Assets)**:
  - `assets/ui-mascot-orb.png` — 1:1 玉狐徽章头像（悬浮球 + 顶栏徽章）
  - `assets/ui-banner-ivory.png` — 21:9 玉狐素笺（浅色）轻插画横幅
  - `assets/ui-banner-midnight.png` — 21:9 玄夜星笺（暗色）轻插画横幅
  - `assets/ui-banner-sakura.png` — 21:9 绯樱暮雪（暖暗）轻插画横幅
- **Create (UI Modules)**:
  - `src/ui/themes.js` — 主题定义、资源路径、主题持久化与 `escapeHtml`
  - `src/ui/dialog-kit.js` — 原生 `<dialog>` 弹层工厂、Safari light-dismiss / 退场动画降级、大号开关/胶囊/分段控件渲染器、Toast 与剪贴板/下载工具
  - `src/ui/modals-api.js` — 7 个模型槽位状态摘要与独立 API 配置弹窗
  - `src/ui/modals-tools.js` — 运行与召回（2 段）、10 提示词中心、皮肤与开关风格、轨迹与黑匣子、维护与危险区 5 大工具弹窗
  - `src/ui/tab-hub.js` — Tab 1 中枢（开局横幅 + 总接管 + 7 槽位显性开关列表 + 2×3 弹窗宫格）
  - `src/ui/tab-memory.js` — Tab 2 卷宗（观察流卡片/表格 + 伏笔线索 + 阶段篇章 + 编辑弹窗）
  - `src/ui/tab-peers.js` — Tab 3 人物（人物图鉴 + 关系心结 + 人物详档弹窗 + 交互式 SVG 关系图谱弹窗 + 别名合并弹窗）
  - `src/ui/tab-world.js` — Tab 4 世界（场景与 MVU 镜像弹窗 + 自定义表与建表向导/结构/行弹窗 + 地点/势力/物品 + 不可逆变更与进度钟）
  - `src/ui/workbench.js` — 主工作台响应式壳（手机底栏/桌面顶栏、全局横幅、局部保位刷新）
  - `src/ui/floating-orb.js` — 悬浮玉狐球、插画头图 Popover 快捷菜单、魔法棒入口、酒馆扩展抽屉与 `syncEntryPointVisibility`
- **Modify**:
  - `style.css` — 全新重写极简净面 + Banana 轻插画融合 + 手机优先响应式样式
  - `index.js` — 移除旧 4,400 行内联 UI，接入 `src/ui/floating-orb.js` 与 `src/ui/workbench.js`，补齐 `PLUGIN_ASSET_FILES`，升版至 `20261221-5`
  - `manifest.json` — `"build"` 升级为 `"20261221-5"`
  - `demo.html` — 同步更新离线可视化预览沙盒标题与样式适配
  - `tests/v2-final-fix-wave.test.mjs`, `tests/v2-one-click-setup.test.mjs`, `tests/v2-reflector-epoch-decouple.test.mjs`, `tests/v2-diag-logger.test.mjs` — 源码静态检查升级为扫描 `index.js` + `src/ui/*.js`
- **Create (Tests)**:
  - `tests/v2-ui-redesign.test.mjs` — 覆盖全部 `src/ui/*.js` 无 DOM 导入安全、组件纯函数 XSS 安全、`PLUGIN_ASSET_FILES` 完整性、Modern Web Guidance CSS 规范及 Review Focus 边界用例

---

### Task 1: 生成 Nano Banana 精绘素材并建立主题模块 `src/ui/themes.js`

**Files:**
- Create: `assets/ui-mascot-orb.png`
- Create: `assets/ui-banner-ivory.png`
- Create: `assets/ui-banner-midnight.png`
- Create: `assets/ui-banner-sakura.png`
- Create: `src/ui/themes.js`
- Test: `tests/v2-ui-redesign.test.mjs`

**Interfaces:**
- Produces in `src/ui/themes.js`:
  - `UI_THEME_STORAGE_KEY: string`
  - `UI_THEMES: ReadonlyArray<{ id: string, name: string, mode: '浅色'|'深色', colorScheme: 'light'|'dark', desc: string, switchDesc: string, bannerRel: string, mascotRel: string, swatch: [string, string, string] }>`
  - `resolveUiAssetUrl(relPath: string): string`
  - `resolveUiThemeId(raw: unknown): string`
  - `getThemeById(id: unknown): object`
  - `getCurrentUiThemeId(controller?: object): string`
  - `applyUiTheme(themeId: unknown): string`
  - `setUiTheme(controller: object, themeId: unknown): string`
  - `escapeHtml(value: unknown): string`

- [ ] **Step 1: 调用 `image-generator`（Nano Banana）生成 4 张统一画风轻插画素材**
  - `assets/ui-mascot-orb.png`（1:1）：精致新国风九尾玉狐徽章头像，玉青金饰，干净居中构图，适合圆形悬浮球裁切。
  - `assets/ui-banner-ivory.png`（宽幅横图）：极简暖宣纸白基底，右侧点缀淡雅玉狐尾影、淡青玉色云纹与细腻金箔，左侧大面积纯净留白便于叠加深墨文字。
  - `assets/ui-banner-midnight.png`（宽幅横图）：极简深靛夜空基底，右侧点缀柔和星辉金月与暗夜灵狐剪影，左侧纯净深蓝渐变留白便于叠加浅色文字。
  - `assets/ui-banner-sakura.png`（宽幅横图）：极简暖黑漆器暗红基底，右侧点缀暮色绯樱花瓣与金缮微光，左侧沉静暗紫渐变留白便于叠加浅色文字。

- [ ] **Step 2: 编写初始单测 `tests/v2-ui-redesign.test.mjs` 断言主题模块与 4 张素材文件存在**
  - 断言 `UI_THEMES` 包含 `ivory_jade`, `midnight_star`, `crimson_sakura`, `ink_bamboo`, `cyber_nebula`；
  - 断言 `resolveUiThemeId('unknown') === 'ivory_jade'`、`escapeHtml('<img "x" \'y\' &>')` 正确转义；
  - 断言 4 张 `assets/ui-*.png` 均存在于磁盘且非空。

- [ ] **Step 3: 运行测试确认先失败（模块未创建）**
  - Run: `node --test d:\str\st-arc-ledger\tests\v2-ui-redesign.test.mjs`
  - Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `../src/ui/themes.js`)

- [ ] **Step 4: 实现 `src/ui/themes.js` 并通过测试**
  - Run: `node --test d:\str\st-arc-ledger\tests\v2-ui-redesign.test.mjs`
  - Expected: PASS

---

### Task 2: 构建原生 `<dialog>` 弹层与质感开关基础件 `src/ui/dialog-kit.js`

**Files:**
- Create: `src/ui/dialog-kit.js`
- Test: `tests/v2-ui-redesign.test.mjs`

**Interfaces:**
- Consumes: `escapeHtml`, `getThemeById`, `getCurrentUiThemeId` from `./themes.js`
- Produces in `src/ui/dialog-kit.js`:
  - `renderSwitch({ id, checked, label, ariaLabel, disabled, dataAttrs, size }): string` — 输出语义 `<label class="arc-switch ..."><input type="checkbox" role="switch" class="arc-switch-input" ...><span class="arc-switch-track"><span class="arc-switch-glow"></span><span class="arc-switch-thumb"></span></span></label>`
  - `renderSegmentedControl({ id, ariaLabel, options, activeValue, dataAttr }): string`
  - `renderPill(text: string, tone?: 'ok'|'warn'|'danger'|'muted'|'accent'): string`
  - `installLightDismissFallback(dialog: HTMLDialogElement, onCloseRequest?: Function): void` — 仅在 `!('closedBy' in HTMLDialogElement.prototype)` 时绑定 `pointerdown` + `pointerup` 坐标边界判断
  - `closeDialogWithTransition(dialog: HTMLDialogElement, returnValue?: string): Promise<void>` — 支持顶层退场动画与 Firefox/Safari `data-closing` 降级
  - `openSheetDialog({ id, title, subtitle, wide, themeId, bodyHtml, footerHtml, onMount, onClose }): { dialog, close, setBody, setFooter }` — 创建原生 `<dialog class="arc-sheet-dialog" closedby="any">` 并 `showModal()`，关闭时清空 `returnValue` 并移除节点
  - `showToast(message: string, tone?: 'info'|'ok'|'warn'|'error', durationMs?: number): void`
  - `copyTextToClipboard(text: string): Promise<boolean>`
  - `downloadJsonFile(filename: string, objOrString: unknown): { ok: boolean, sizeKb: number, error?: string }`

- [ ] **Step 1: 在 `tests/v2-ui-redesign.test.mjs` 增加 `dialog-kit.js` 纯函数断言**
  - 断言 `renderSwitch` 输出 `role="switch"`、正确转义 `ariaLabel`、`checked` 状态；
  - 断言 `renderSegmentedControl` 正确设置 `aria-pressed` / `active` 类；
  - 断言 `renderPill` 安全转义 `<script>` 注入。

- [ ] **Step 2: 实现 `src/ui/dialog-kit.js` 并运行验证**
  - Run: `node --check d:\str\st-arc-ledger\src\ui\dialog-kit.js; node --test d:\str\st-arc-ledger\tests\v2-ui-redesign.test.mjs`
  - Expected: PASS

---

### Task 3: 重写现代手机优先样式系统 `style.css`

**Files:**
- Modify: `style.css` (完整重写)
- Test: `tests/v2-ui-redesign.test.mjs`

**Interfaces:**
- Consumes: `assets/ui-mascot-orb.png`, `assets/ui-banner-ivory.png`, `assets/ui-banner-midnight.png`, `assets/ui-banner-sakura.png`, `assets/theme-ink-bamboo.jpg`, `assets/theme-cyber-nebula.jpg`
- Produces: 完整 `.arc-*` 与 `#arc-ledger-modal` / `.arc-sheet-dialog` / `#arc-ledger-topbar-badge` / `#arc-orb-quick-menu` 样式系统

- [ ] **Step 1: 在 `tests/v2-ui-redesign.test.mjs` 增加 `style.css` 现代 Web 规范与隔离约束断言**
  - 断言包含 `overscroll-behavior: contain`、`@starting-style`、`transition-behavior: allow-discrete`、`env(safe-area-inset-bottom`、`scroll-padding-bottom`、`pointer: coarse`、`container:`（容器查询）、`prefers-reduced-motion`；
  - 断言不包含无保护的全局 `:root { color-scheme`（避免污染 SillyTavern 宿主）。

- [ ] **Step 2: 重写 `style.css`**
  - 4+1 套主题 CSS 变量（净面高对比卡片底色 + Banana 横幅 URL 变量 + 开关主题渐变/光晕变量）；
  - 仅在 `#arc-ledger-modal`, `.arc-sheet-dialog`, `#arc-orb-quick-menu` 上声明 `color-scheme: var(--arc-color-scheme)`；
  - 手机端底部 4 页签固定栏 + 桌面端居中窗口顶栏；
  - 底部弹起 Bottom Sheet（`< 768px`）与桌面端居中弹窗（`>= 768px`）双形态；
  - **插画融合主题质感开关（`.arc-switch`）**：开启态呈现当前皮肤主题渐变与轻插画微光轨道 + 玉珠光晕滑块，关闭态清晰灰白对比；
  - 悬浮玉狐球 + 原生 `popover` 插画头图快捷菜单（`@supports (position-area: block-end)` 自动翻转）。

- [ ] **Step 3: 运行测试确认 CSS 规范断言全部通过**
  - Run: `node --test d:\str\st-arc-ledger\tests\v2-ui-redesign.test.mjs`
  - Expected: PASS

---

### Task 4: 实现 7 槽位 API 弹窗 `src/ui/modals-api.js` 与 5 大工具弹窗 `src/ui/modals-tools.js`

**Files:**
- Create: `src/ui/modals-api.js`
- Create: `src/ui/modals-tools.js`
- Test: `tests/v2-ui-redesign.test.mjs`

**Interfaces:**
- Consumes: `escapeHtml`, `UI_THEMES`, `resolveUiAssetUrl`, `getCurrentUiThemeId`, `setUiTheme` from `./themes.js`; `openSheetDialog`, `renderSwitch`, `renderPill`, `renderSegmentedControl`, `showToast`, `copyTextToClipboard`, `downloadJsonFile` from `./dialog-kit.js`; prompt defaults from `../write-agents.js`, `../schema-bootstrap.js`, `../subagent-runner.js`, `../decision-router.js`.
- Produces in `src/ui/modals-api.js`:
  - `API_SLOT_DEFS: ReadonlyArray<{ id, icon, title, subtitle, hasToggle, canInherit }>`
  - `isSlotConfigured(slotId: string, settings: object): boolean`
  - `getSlotStatusMeta(slotId: string, settings: object): { enabled: boolean, ready: boolean, badgeText: string, badgeTone: string, detailText: string }`
  - `openApiSlotModal({ slotId, controller, ctx, promptNotice, onSaved }): void`
- Produces in `src/ui/modals-tools.js`:
  - `PROMPT_ITEMS: ReadonlyArray<{ key, label, desc, defaultText }>` (完整 10 项)
  - `openRuntimeSettingsModal({ controller, onSaved }): void`
  - `openPromptCenterModal({ controller, onSaved }): void`
  - `openThemeModal({ controller, onThemeChanged, onEntriesChanged }): void`
  - `openTraceModal({ controller, ctx }): void`
  - `openMaintenanceModal({ controller, buildId, hardReloadAfterUpdate, onMutated }): void`

- [ ] **Step 1: 在 `tests/v2-ui-redesign.test.mjs` 为 `modals-api.js` 与 `modals-tools.js` 添加纯逻辑测试（含 Review Focus #1）**
  - 断言 `isSlotConfigured('decision', { decisionRouterConfig: { baseUrl: '', apiKey: '' } }) === false`；
  - 断言 `getSlotStatusMeta('reflector', ...)` 在关闭、复用写档、独立模型 3 种状态下返回精确胶囊与文案；
  - 断言 `PROMPT_ITEMS.length === 10` 且包含全部 3 个决策路由提示词键。

- [ ] **Step 2: 实现 `src/ui/modals-api.js`（覆盖全部 7 槽位、拉取 `/models`、密码明文切换、测试连接、槽位专属项含 `arc-dr-provider` / `arc-emb-provider` / `sendFloorTextInAudit` / `arc-mode-seg-btn`）**

- [ ] **Step 3: 实现 `src/ui/modals-tools.js`（5 大工具弹窗，完整承载所有既有设置项、10 提示词单页编辑、`#arc-diag-download` / `#arc-diag-copy`、`#arc-manual-epoch-compact`、砍头重填与全量账本复制/导出）**

- [ ] **Step 4: 语法检查并运行测试**
  - Run: `node --check d:\str\st-arc-ledger\src\ui\modals-api.js; node --check d:\str\st-arc-ledger\src\ui\modals-tools.js; node --test d:\str\st-arc-ledger\tests\v2-ui-redesign.test.mjs`
  - Expected: PASS

---

### Task 5: 实现 Tab 1 中枢 `src/ui/tab-hub.js` 与 Tab 2 卷宗 `src/ui/tab-memory.js`

**Files:**
- Create: `src/ui/tab-hub.js`
- Create: `src/ui/tab-memory.js`
- Test: `tests/v2-ui-redesign.test.mjs`

**Interfaces:**
- Consumes: `escapeHtml` (`./themes.js`); `renderSwitch`, `renderPill`, `renderSegmentedControl`, `openSheetDialog`, `showToast` (`./dialog-kit.js`); `API_SLOT_DEFS`, `isSlotConfigured`, `getSlotStatusMeta`, `openApiSlotModal` (`./modals-api.js`); 5 tool modals (`./modals-tools.js`); `deleteObservationQuote`, `setEntityFieldLock` (`../ledger-store.js`).
- Produces:
  - `src/ui/tab-hub.js`: `renderHubTab({ container, controller, ctx, status, ledger, compiled, buildId, hardReloadAfterUpdate, onRefresh })`
  - `src/ui/tab-memory.js`: `renderMemoryTab({ container, controller, ctx, ledger, uiState, onRefresh })`

- [ ] **Step 1: 实现 `src/ui/tab-hub.js`**
  - 零 `<details>` 大抽屉；
  - 智能开局卡（保留 `#arc-oneclick-new` / `#arc-oneclick-takeover` 及其进度条）；
  - 总接管大号开关（`#arc-cfg-enabled`）+ 7 槽位状态与大号开关列表（保留 `#arc-reflector-enabled` / `#arc-epoch-enabled`）；
  - 槽 2/3/4 拨开开关时若 `!isSlotConfigured(...)`，复位开关并自动弹出 `openApiSlotModal({ slotId, promptNotice: '请先填写接口地址与密钥并保存，即可自动启用' })`；
  - 2×3 工具弹窗宫格（含单次非绑定世界书导出 `syncDynamicWorldbookNow({ bindToChat: false })`）。

- [ ] **Step 2: 实现 `src/ui/tab-memory.js`**
  - 3 段切换：`观察流` | `伏笔线索` | `阶段篇章`；
  - 观察流支持楼层/分类/框架/知情者筛选、置顶、单条原话删除、「从此楼重填」、独立编辑弹窗（支持 `value="dream"` / `value="ooc"` 及字段 `{ locked: true }`）、删除；
  - 伏笔线索支持状态快切、编辑弹窗、删除；
  - 阶段篇章展示 Epoch 卡片与手动压缩入口。

- [ ] **Step 3: 语法检查并确认 Node 环境可安全导入**
  - Run: `node --check d:\str\st-arc-ledger\src\ui\tab-hub.js; node --check d:\str\st-arc-ledger\src\ui\tab-memory.js`
  - Expected: Exit code 0

---

### Task 6: 实现 Tab 3 人物 `src/ui/tab-peers.js` 与 Tab 4 世界 `src/ui/tab-world.js`

**Files:**
- Create: `src/ui/tab-peers.js`
- Create: `src/ui/tab-world.js`
- Test: `tests/v2-ui-redesign.test.mjs`

**Interfaces:**
- Consumes: `escapeHtml` (`./themes.js`); `openSheetDialog`, `renderSwitch`, `renderPill`, `renderSegmentedControl`, `showToast`, `copyTextToClipboard`, `downloadJsonFile` (`./dialog-kit.js`); `listPeerVoiceCorpus` (`../compiler.js`); `buildRelationGraphView` (`../relation-graph.js`); `exportTableTemplates`, `importTableTemplates` (`../schema-bootstrap.js`); `mergePeerAlias`, `setEntityFieldLock`, `deleteObservationQuote`, `upsertCustomTableSchema`, `deleteCustomTableSchema`, `upsertCustomTableRow`, `deleteCustomTableRow` (`../ledger-store.js`).
- Produces:
  - `src/ui/tab-peers.js`: `renderPeersTab({ container, controller, ctx, ledger, uiState, onRefresh })`, `openPeerDossierModal({ peerId, controller, ctx, ledger, onRefresh })`
  - `src/ui/tab-world.js`: `renderWorldTab({ container, controller, ctx, ledger, uiState, onRefresh })`

- [ ] **Step 1: 实现 `src/ui/tab-peers.js`**
  - 2 段切换：`人物图鉴`（核心 / 常驻 / 初登场 / `dormant` 休眠 / `deceased` 已故分组）| `关系与心结`；
  - 顶部动作栏：`🕸️ 关系图谱`（全屏/宽弹窗挂载既有 `buildRelationGraphView` SVG 交互与点击节点跳转详档）、`➕ 新增关系`、`🤖 补全关系`、`🔀 合并别名`弹窗、`🧹 清理心结`；
  - `openPeerDossierModal`：人物基本资料、tier/status 切换、字段锁 `{ locked: true }`、外貌编辑与演变史、角色原声语料库与一键删八股、关联 `peer_id` 自定义表行、有向关系与心结/秘密/债约操作、关联伏笔。

- [ ] **Step 2: 实现 `src/ui/tab-world.js`**
  - 顶部场景状态卡片 + `📊 MVU 镜像` 弹窗（完整保留 `d?.formatted` 展示）；
  - 3 段切换：`自定义表` | `地点·势力·物品` | `变更与时钟`；
  - 自定义表：AI 读卡建表两步向导弹窗、`➕ 新建空白表`弹窗、模板导出/导入弹窗、每表结构编辑弹窗（含 `arc-tbl-add-col`、`arc-tbl-del-col`、清空行、`updateRule`、`injectInPrefix` 开关）、一键补齐初始行、行新增/编辑弹窗；
  - 地点/势力/物品：支持模块启用开关（`disabledBuiltins`）、非 `active` 状态徽标与条目编辑弹窗；
  - 不可逆变更与进度钟：支持新增/撤销覆写、进度钟步进 `+/-` 与新增/编辑弹窗。

- [ ] **Step 3: 语法检查并确认 Node 环境可安全导入**
  - Run: `node --check d:\str\st-arc-ledger\src\ui\tab-peers.js; node --check d:\str\st-arc-ledger\src\ui\tab-world.js`
  - Expected: Exit code 0

---

### Task 7: 构建工作台主壳 `src/ui/workbench.js`、悬浮球与宿主入口 `src/ui/floating-orb.js` 并接入 `index.js` / `manifest.json` / `demo.html`

**Files:**
- Create: `src/ui/workbench.js`
- Create: `src/ui/floating-orb.js`
- Modify: `index.js` (移除 L3145-L7668 旧内联 UI，改为调用 `src/ui/floating-orb.js` + `src/ui/workbench.js`；补全 `PLUGIN_ASSET_FILES`；更新 `UI_BUILD_ID = '20261221-5'`)
- Modify: `manifest.json` (`"build": "20261221-5"`)
- Modify: `demo.html` (同步新 4 页签预览说明与脚本挂载)

**Interfaces:**
- Produces in `src/ui/workbench.js`:
  - `openWorkbenchModal({ controller, buildId, hardReloadAfterUpdate, initialTab }): Promise<void>`
- Produces in `src/ui/floating-orb.js`:
  - `mountHostUiEntries({ controller, buildId, hardReloadAfterUpdate, openWorkbench }): { syncEntryPointVisibility, updateTopbarBadge }`

- [ ] **Step 1: 实现 `src/ui/workbench.js`**
  - 原生 `<dialog id="arc-ledger-modal" closedby="any">`，支持手机底部 4 页签与桌面顶部 4 页签；
  - 顶部紧凑 Banana 轻横幅头栏（玉狐徽章、水位、静态快照占比、补档、刷新快照、跳过查档、关闭）；
  - 完整渲染所有全局状态横幅（未接管、云端冲突、脏楼层、撤回删除、报错含复制 JSON、新版本更新、M0 清理）；
  - 局部刷新机制：只重绘 `#arc-tab-content` / 横幅 / 顶栏 KPI，保留滚动位置且不销毁正在打开的二级 Bottom Sheet。

- [ ] **Step 2: 实现 `src/ui/floating-orb.js`**
  - 拖拽玉狐悬浮球（使用 `assets/ui-mascot-orb.png`）；
  - 原生 `popover="auto"` 插画头图快捷菜单（`#arc-orb-quick-menu`），保留 `#arc-qm-toggle-enabled`、`#arc-qm-oneclick`、`#arc-qm-epoch-compact`、`#arc-qm-export-diag` 及一键切换皮肤/打开工作台/补档/刷新快照/手动反思；
  - 魔法棒菜单入口（`#arc-ledger-wand-item`）与酒馆原生扩展设置抽屉（`#arc-ledger-ext-drawer`，保留 `#arc-ext-enabled`、`#arc-ext-show-orb`、`#arc-ext-show-wand`、`#arc-ext-open-btn`、`#arc-ext-check-update` 及至少保留一个入口的防呆保护）。

- [ ] **Step 3: 精简重构 `index.js`、更新 `manifest.json` 与 `demo.html`**
  - 在 `index.js` 浏览器守卫内接入 `mountHostUiEntries` 与 `openWorkbenchModal`；
  - 更新 `PLUGIN_ASSET_FILES` 包含全部 10 个 `src/ui/*.js` 和 4 个 `assets/ui-*.png`；
  - `UI_BUILD_ID = '20261221-5'`，`manifest.json` `"build": "20261221-5"`；
  - 同步更新 `demo.html` 标题与提示文案。

- [ ] **Step 4: 全量 JS 语法检查**
  - Run: `Get-ChildItem d:\str\st-arc-ledger\index.js, d:\str\st-arc-ledger\src\*.js, d:\str\st-arc-ledger\src\ui\*.js | ForEach-Object { node --check $_.FullName }`
  - Expected: 全部零报错退出。

---

### Task 8: 迁移 4 处静态源码单测、补齐 UI 回归单测、浏览器双视口实测并推送 GitHub

**Files:**
- Modify: `tests/v2-final-fix-wave.test.mjs`
- Modify: `tests/v2-one-click-setup.test.mjs`
- Modify: `tests/v2-reflector-epoch-decouple.test.mjs`
- Modify: `tests/v2-diag-logger.test.mjs`
- Modify: `tests/v2-ui-redesign.test.mjs`

- [ ] **Step 1: 升级 4 个单测中的 UI 源码读取逻辑为同时读取 `index.js` + `src/ui/*.js`**
  - 保持所有功能性 DOM ID 断言不变，仅移除 `v2-one-click-setup.test.mjs` 中已淘汰的旧手风琴类 `arc-api-subtab`（替换为新总控槽位配置入口断言）。

- [ ] **Step 2: 完善 `tests/v2-ui-redesign.test.mjs`**
  - 断言全部 10 个 `src/ui/*.js` 可在 Node 环境零 DOM 安全导入；
  - 断言 `index.js` 中 `PLUGIN_ASSET_FILES` 覆盖磁盘上所有 `src/ui/*.js` 及 `assets/ui-*.png` 且文件全部真实存在；
  - 断言无 `surfaceMask` / `coreDesire` 死字段回流；
  - 断言空白账本与含 XSS 字符串数据渲染不抛异常且完全转义。

- [ ] **Step 3: 运行全量 v2 单测套件**
  - Run: `node --test d:\str\st-arc-ledger\tests\v2-*.test.mjs`
  - Expected: **100% PASS, 0 fail**。

- [ ] **Step 4: 启动本地静态预览并在真实浏览器验证 `demo.html` 的手机端（390×844）与桌面端（1280×800）渲染及核心弹窗交互**
  - 检查悬浮球、插画头图快捷菜单、4 底部页签、中枢 7 槽位开关、点击配置弹出 Bottom Sheet、皮肤实时切换无报错无横向溢出。

- [ ] **Step 5: 提交并推送至 `origin main`**
  - Stage 全部新增/修改文件（不含无关临时文件），commit：`feat(ui): redesign mobile-first 4-tab workbench, popup modals, clear 7-slot switches, modular src/ui, and Nano Banana visual accents (20261221-5)`，执行 `git push origin main`。
