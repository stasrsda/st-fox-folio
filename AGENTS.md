# AGENTS.md — 狐影笺 · FoxFolio (`st-fox-folio`) 工程与协作约定

## 1. 分支与发布权限
- `main`：源码开发主分支（不含 `dist/index.js` 构建产物）。
- `release`：GitHub 默认分支，**仅用于发布编译后的 `dist/index.js` 供酒馆用户拉取**。
- 开发分支：AGY 使用 `agy/*`（如 `agy/r1-stabilization`），Codex 使用 `codex/*`；以针对 `main` 的 PR 作为审阅与交接载体。
- **权限边界**：未经项目负责人明确授权，**禁止自行合并 PR、禁止强制推送 `main`、禁止擅自更新 `release` 分支**。

## 2. 必备验证命令
在提交或声明完成前，必须运行并记录完整结果：
```bash
npm run verify
# 等价于：
# 1. npm run typecheck   (tsc --noEmit)
# 2. npm test            (tsx --test tests/v2-*.test.mjs tests/v3-*.test.mjs)
# 3. npm run build       (vite build -> dist/index.js)
```
- 禁止为通过验收而删除测试、弱化断言、隐藏错误或牺牲已有功能。
- 新增回归测试优先按 `tests/v3-*.test.mjs` 命名，确保被 `npm test` 自动收集。

## 3. 核心架构不变量（不可破坏）
1. **绝不修改玩家原始聊天记录 (`ctx.chat`)**：任何近楼遮罩或清洗只能在临时浅拷贝/深拷贝副本上执行。
2. **反粉红大象原则**：注入主模型的 Prompt 中禁止出现“此处有秘密”“严禁读心”等元提示或复述高频禁用词；误信角色一律采用正向认知视角（`[角色视角] X 目前确信：...`）。
3. **严格认知隔离**：
   - 共享静态层 `@D0` 与公开 Epoch 摘要排除全部 `inner_only` 与 `private_to_subset`。
   - 多 NPC 同场共享生成时，`@D1` 增量与 `read_raw_floors` 仅放行所有在场 NPC 的交集已知私密信息。
   - `read_raw_floors` 与子代理未归档上下文必须剥离显式 `inner_only` 标签，禁止裸吐混合私密楼层全文。
4. **状态可回滚与向后兼容**：
   - 人物反思状态（`stateHistory`）与关系态度（`attitudeHistory`）变更必须可被 `truncateFromFloor` 回滚；缺少历史字段的旧档必须显式标记 `incompleteRollbackPeers` 而不得凭空伪造历史。
   - 保持 `SillyTavern`、手机端 `TauriTavern`、Shadow DOM 与 Dexie 旧档自动迁移兼容；MVU 外部变量保持只读且绝不跨 Swipe 分支回退。
5. **预算与成本约定**：
   - 保持 `@D0` 静态前缀的冻结缓存友好性；`@D1` 不加硬 Token 截断（按项目负责人决议）。
   - 禁止把真实私密聊天、API 密钥或完整用户提示词提交到仓库或诊断日志。

## 4. 双 AI 协作规范
- 项目负责人：产品方向、实玩体验与最终发布决策。
- Codex：架构评审、独立审计、反例验证与路线规划。
- AGY：主力开发、边界复现、最小可回退实现与自动化回归测试。
- 任意一方均有独立技术判断权；发现判断分歧时必须附源码位置、复现用例或测试输出作为依据。
