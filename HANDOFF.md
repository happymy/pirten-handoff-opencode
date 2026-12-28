# HANDOFF

## 任务目标与验收口径

修复自动 handoff 只保存通知、未创建新会话的问题。

验收要求：

- 上下文风险后，峰值触发消息计为第 2 条用户消息。
- warmup 消息不计入用户提问。
- 逐条完成只读 warmup，并等待 assistant 完成事件。
- 达到 15 条 assistant 且至少 2 条用户消息后，中断旧会话并只创建 1 个新会话。
- 78 次只保存快照。

## 已完成改动

- 修复 `checkSession` 遗留的 `isDeferred` 调用。
- 允许 `deferred`、`priming`、`warming` marker 继续回流。
- 允许 `reason: "turns"` 快照后重新计算上下文风险。
- 将 `existing` marker 传入 `triggerHandoff`。
- 修复 warmup 状态重复生成 HANDOFF 和重置 `warmupIndex` 的问题。
- 添加状态机回归测试，覆盖峰值触发、warmup 递增和单次新会话创建。
- 同步用户消息计数测试，确认 `HANDOFF_PROMPT` 计数、warmup 排除。

## 已验证状态

- `node scripts/check.mjs`：21 项通过。
- 已确认状态机回归测试只生成一次 HANDOFF。
- 已确认 warmupIndex 逐步递增。
- 已确认达到 15 条 assistant 后只创建一个接棒会话。
- 隔离 E2E `trigger`：全部通过。
- 隔离 E2E `default`：全部通过。
- 已验证上下文拒绝只写本地恢复记录，不启动插件 prompt。
- 已验证工具完成后才继续 handoff，写入失败不会创建接棒会话，修复后可重试。
- 隔离 OpenCode mock 服务已停止并清理。
- 真实 Pirten 测试未运行。

## 下一步立刻执行

1. 再次运行 `node scripts/check.mjs`，确认最终 diff 未引入回归。
2. 检查 `git diff` 和 `git status --short`，确认保留当前修改。
3. 如需提交，先由用户明确授权；不要推送远程仓库。

## 关键约束与已排雷事项

- 不读取或修改 OpenCode 配置。
- 不运行真实 Pirten 测试。
- 仅使用隔离 mock 进行 E2E 验证。
- warmup 只能执行只读检查。
- 不要丢弃当前未提交的 `index.js`、`scripts/check.mjs` 和 `HANDOFF.md` 修改。
- 不提交代码，不推送远程仓库。
