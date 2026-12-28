# 任务交接单（HANDOFF）

## 1. 任务目标与验收口径
- 目标：让用户发送的非空消息在发送时计入提问数，用户手动发送“继续”也算一轮；连续消息分别计数；自动接棒固定句不计入。
- 验收标准：标题在 assistant 回复前反映新的提问数；既有助手计数、自动交接门槛、失败恢复和非 Pirten 行为保持通过。

## 2. 已完成改动
- `index.js`：`conversationCounts` 按每条非空 user 消息计数，排除固定接棒句；新增 `session.hook("prompt", ...)`，在发送时更新 Pirten 标题；正常释放新增 hook。
- `scripts/check.mjs`：覆盖“继续”、短消息、连续消息、固定接棒句和 prompt hook 的发送时标题更新。
- `scripts/e2e.mjs`：更新写入失败场景断言，使其保留任务标题且不误标记为已交接。
- `README.md`、`CHANGELOG.md`：同步新的提问计数口径与验证记录。

## 3. 已验证状态
- `node scripts/check.mjs`：18 项通过。
- 隔离 `node scripts/e2e.mjs trigger`：`ALL E2E CHECKS PASSED`。
- 隔离 `node scripts/e2e.mjs default`：`ALL E2E CHECKS PASSED`。
- 隔离测试使用独立临时目录与本地 mock，测试结束后已清理；未连接真实 Pirten。

## 4. 下一步立刻执行
1. 本交接范围已完成；如继续处理新任务，先核对 `git status` 和当前差异。
2. 保留现有未提交修改，按用户要求进行后续验证或审查。

## 5. 关键约束与已排雷事项
- 不读取、不修改 OpenCode 配置文件；继续保持插件手动禁用和自动压缩关闭。
- 不自动发送“继续”凑用户轮次；用户本人发送的“继续”才计入。
- 不连接真实 Pirten，不把本地标题计数当作后台评分。
