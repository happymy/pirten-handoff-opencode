# CHANGELOG

## 2026-12-28 19:43 +08:00 — 第 79 次有效助手回复自动接棒

- 助手回复上限为 100 次，标题显示 `助手 N/100`，兼容旧版 `/15` 标题。第 79 次有效回复完成后，等当前工具结束，刷新 `HANDOFF.md` 并新建一个接棒会话，预留 21 次余量。即使只有一条提问、没有用量数据或上下文很短，也会切换。
- 助手和工具合计 78 次时只保存快照。修复旧快照可能挡住后续交接、工具结束后未重新计数的问题。单条回复中的并行工具只影响快照计数。
- 保留更早触发的上下文保护及 15/2 门槛。上一轮待交接流程修复已单独提交，峰值触发消息计入提问，只读预热提示不计入提问。
- 验证：`node scripts/check.mjs` 24 项通过，覆盖 78/1 保留和 79/1、79/2 接棒、旧快照升级与重复工具事件。隔离 `node scripts/e2e.mjs trigger` 和 `default` 通过，模拟低用量下第 78 次仅写快照，第 79 次新会话收到接棒提示并回复。未连接真实 Pirten 核对服务端计数。

## 2026-12-28 — 分开处理快照、待交接和自动接棒

- 复现了旧版在 250K 拒绝且不足 15/2 时仍调用 `interrupt`，以及仅达到 78 次就切换会话的问题。现在 78 次只保存快照；出现上下文风险且达到 15/2 后才中断旧执行并自动接棒。
- 首次待交接且真实提问为 1 时，排入一条标明来源的通知，不主动唤醒模型。按来源过滤发送钩子和历史计数，手动提问照常统计。
- `node scripts/check.mjs` 20 项通过；隔离 `node scripts/e2e.mjs trigger` 和 `default` 均通过。确认工具后续回复完成，通知只投递一次，达标前无中断，达标后只切换一次。未另开真实 Pirten 测试会话，未核验客户端显示和后台评分。

## 2026-12-28 17:52 +08:00 — 发送时计入用户提问

- 用户发送每条非空消息时立即计入提问数，连续消息分别计数；手动发送“继续”也会在 assistant 回复前更新标题。
- 自动接棒固定句、空文本和 synthetic 消息继续排除；补充 prompt hook、连续消息与隔离端到端回归覆盖。
- 验证：`node scripts/check.mjs` 18 项通过；隔离 `node scripts/e2e.mjs trigger` 与 `node scripts/e2e.mjs default` 均通过。未连接真实 Pirten。

## 2026-12-28 17:37 +08:00 — 每轮显示进度，限制自动新建会话

- 原版首轮触发 250K 拒绝时仍创建会话；现在把保存交接单与新建会话分开。仅当助手回复 ≥15 且提问 ≥2 才允许自动接棒，未达标保留 `deferred` 状态及交接文件，后续达标时重新检查。禁止自动补轮次。
- Pirten 标题每步显示本地估计的助手回复、已获回复的用户提问、最近上下文用量。排除自动接棒固定句、空输入和失败回复；并行工具不会额外增加助手回复数。160K 提醒减少长输出，达到 200K 或服务端已拒绝时不再请求模型摘要。
- `node scripts/check.mjs` 16 项通过，含 14/2、15/1 不通过及 15/2 通过；隔离环境 `node scripts/e2e.mjs trigger` 和 `default` 均通过，验证了动态标题、160K/180K/200K、250K 报错不越过门槛、达标仅创建一次和非 Pirten 行为。未读取用户配置、未启用真实插件，未核验 Pirten 后台评分。

## 2026-12-28 14:01 +08:00 — Pirten 自动加载与提前交接

- 修复首轮缺少 `session-handoff` 规则、仅按比例触发和服务端拒绝后没有用量导致漏交接的问题。对匹配的模型请求注入技能正文，按 78 次、180K tokens 或原比例阈值中先达到的条件触发。
- 捕获服务端 250K 上下文错误后直接生成本地恢复记录，避免再次发送超限上下文。工具结束后再交接，文件替换失败时不新建会话，后续可重试。保留非 Pirten 原有行为。
- 使用临时主目录、内存参数和本地模拟服务隔离测试，不读取或修改用户 OpenCode 配置文件。测试脚本分别检查 stdout 和 stderr；写入被阻止时确认 `EPERM`，解除阻止后接棒成功。
- 验证：`node scripts/check.mjs` 14 项通过；`node scripts/e2e.mjs trigger`、`node scripts/e2e.mjs default` 均通过。修复前首轮规则计数为 0、无用量的超限错误未触发交接；修复后首轮及后续各 1 份规则，模拟报错触发本地恢复并向新会话发送固定句。未连接真实 Pirten。

## 2026-12-28

### 新增

- `pirten-handoff` OpenCode V2 全局插件（`index.js`、`package.json`）。
  - pirten 分支：生成 `HANDOFF.md`、中止旧会话、新建 `接棒：<原标题>` 并发送固定句、旧会话标记 `[已交接]`，每会话只触发一次。
  - 非 pirten 分支：触发一次手动压缩，`compaction.ended/failed` 后清除标记可再次触发。
  - 阈值判定、limit 解析与 `pirtenProviderIDs` / `pirtenBaseURLs` / `excludedProviderIDs` 选项。
- `scripts/`：`check.mjs`、`mock-openai.mjs`、`start-test.mjs`、`stop-test.mjs`、`e2e.mjs`（只使用本地 mock 与隔离 XDG）。
- `README.md`：配置、口径、重测步骤、通知与已知限制。
- `LICENSE`：MIT 许可证（`package.json` 同步 `"license": "MIT"`）。

### 配置变更

- 备份全局 `opencode.json` 为 `opencode.json.bak-before-pirten-handoff-20261228`。
- `compaction.auto` 改为 `false`；`plugins` 追加本地插件路径及默认 options；其余配置不变；未改 OpenChamber 托管配置。

### 验证

- `node scripts/check.mjs`：10 项纯函数检查通过。
- `node scripts/e2e.mjs trigger`：低用量不触发、pirten 250K 默认触发、input>context 取 context、运行中会话 `interrupt` 生效且 outcome=interrupted、非 pirten 低用量不触发、无 limit 跳过并记日志、压缩触发一次并在结束后重置可再次触发，全部通过。
- `node scripts/e2e.mjs default`：默认 options 下 `pirten-mock` 不触发交接（走普通压缩），不新建会话、不改标题，通过。
- OpenChamber 托管实例：`opencode.log` 显示托管实例加载 `pirten-handoff`（与 managed 插件并存）；`/api/config` 用户层 `compaction.auto=false`；`/api/config/plugins` 中该插件 `switchState=on`。
