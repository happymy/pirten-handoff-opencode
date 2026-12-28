# CHANGELOG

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
