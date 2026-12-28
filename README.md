# pirten-handoff

OpenCode V2 全局插件：会话上下文用量达到阈值时，pirten 自动交接，其他 provider 触发一次手动压缩。

- **pirten**：生成 `HANDOFF.md` → 中止旧会话 → 新建 `接棒：<原标题>` 并发送固定句 → 旧会话改名为 `[已交接] <原标题>`；每个会话只触发一次。
- **非 pirten**：入队一次 `session.compact`；`compaction.ended` 或 `compaction.failed` 后清除 pending 标记，可再次触发。

固定句：`请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。`

## 文件

- `index.js`：插件实现（`id: "pirten-handoff"`，默认导出 `{ id, setup(ctx) }`），无第三方依赖。
- `scripts/`：纯函数自检、本地 mock、隔离测试环境启停与端到端回归脚本。
- `CHANGELOG.md`：变更记录。

## 全局配置

`C:\Users\GAME\.config\opencode\opencode.json` 中：

```json
{
  "compaction": { "auto": false },
  "plugins": [
    "@dietrichgebert/ponytail",
    "opencode-token-tracker",
    {
      "package": "C:\\Users\\GAME\\Documents\\GitHub\\pirten-handoff",
      "options": {
        "enabled": true,
        "threshold": 0.8,
        "pirtenProviderIDs": ["pirten"],
        "pirtenBaseURLs": ["https://api.pirten.com"],
        "excludedProviderIDs": []
      }
    }
  ]
}
```

`compaction.auto` 必须保持 `false`（不要在 OpenChamber 设置页重新勾选自动压缩），否则 OpenCode 自动压缩会绕过插件逻辑。

## options

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时不订阅事件 |
| `threshold` | `0.8` | 触发比例，范围 (0, 1]，`用量 / 上限 >= threshold` 触发 |
| `pirtenProviderIDs` | `["pirten"]` | 按 providerID 匹配（忽略大小写） |
| `pirtenBaseURLs` | `["https://api.pirten.com"]` | 按 provider `settings.baseURL` 的 protocol + host + path 前缀匹配 |
| `excludedProviderIDs` | `[]` | 排除的 providerID，优先于 pirten 判定 |

## 判定口径

- **用量**：`session.step.ended` / `session.step.failed` 后读取 `session.context`。从末尾向前找：遇到 `compaction`（`completed` 且无 error）视为已压缩不触发；否则取最近 assistant 消息的 `tokens.total`（> 0），没有则 `input + output + reasoning + cache.read + cache.write`。
- **上限**：`min(limit.input ?? ∞, limit.context ?? ∞)`，`limitSource` 为较小者（`input` 或 `context`）。未声明 limit 时 pirten 用 `250000`（`pirten-default`），非 pirten 跳过并记录 `skip_no_limit` 日志。
- **未声明判定**：OpenCode 2.6.7 会给无 limit 的模型自动填充 `{ context: 200000, output: 32000 }`（无 input）。运行时 limit 与该填充完全一致时视为未声明。
- **防重复**：`ctx.storage` 持久标记 `handoff/<sessionID>`（只触发一次）与 `compact/<sessionID>`（pending，压缩结束或失败后清除）；另有内存 `busy` 集合防并发重入。仅在 `event.location.directory === ctx.location.directory` 的事件上触发。

## 重测步骤（不触碰真实 pirten）

测试脚本只启动 `127.0.0.1` 上的本地 OpenAI 兼容 mock（`mock-key`），并通过临时 `OPENCODE_CONFIG` 与独立 `XDG_*` 目录隔离会话、存储和日志，不加载真实 provider 配置，不会向真实 pirten 发任何请求。默认测试根目录为 `%TEMP%\opencode\pirten-handoff-test`，测完 `--clean` 删除。

```powershell
# 1) 单元自检
node scripts/check.mjs

# 2) 触发分支（测试配置 options.pirtenProviderIDs = ["pirten-mock"]）
node scripts/start-test.mjs
node scripts/e2e.mjs trigger
node scripts/stop-test.mjs --clean

# 3) 默认 options（仅真实 pirten 算 pirten，验证 mock 别名不触发交接）
node scripts/start-test.mjs --default-options
node scripts/e2e.mjs default
node scripts/stop-test.mjs --clean
```

- 端口/目录可改：`start-test.mjs --server-port 65333 --mock-a 65332 --mock-b 65334 --test-root <dir>`；`e2e.mjs` 读取 `PIRTE_TEST_PORT`、`PIRTE_TEST_ROOT`。
- `e2e.mjs trigger` 断言：low 不触发；pirten nolimit 走 250000/pirten-default 触发并写 `HANDOFF.md`、新建 `接棒：` 会话、旧会话 `[已交接]`、固定句已发送、旧会话不续跑、只触发一次；input>context 取 context；运行中工具调用的会话 `interrupt` 返回 true 且 outcome=interrupted；other low 不触发；other nolimit 记 `skip_no_limit`；other high 触发一次压缩、`compaction.ended` 后重置、可再次触发。
- `e2e.mjs default` 断言：`plugin_loaded` 的 options 为默认值；`pirten-mock` 不触发交接（按普通 provider 走压缩），不新建会话、不改标题。
- 脚本会覆盖 `<TestRoot>` 下的测试配置与日志；不要指向真实用户配置目录。

## 通知与可见性

- 新会话：标题 `接棒：<原标题>`，自动发送固定句；OpenChamber 会话列表与会话流直接可见。
- 旧会话：标题改为 `[已交接] <原标题>`；不注入 synthetic（OpenChamber 不显示该角色，且不带 `resume:false` 会唤醒旧会话）。
- `experimental.push.send` 仍调用（绑定新会话），但 OpenChamber 不消费，仅 OpenCode 移动端有效。
- OpenChamber 完成通知由自身设置在会话 idle 时触发（本机 `nativeNotificationsEnabled` / `notifyOnCompletion` 已开启）。

## 已知限制

- 「未声明 limit」用 OpenCode 2.6.7 默认填充特征判定；若模型显式声明完全相同的 `{ context: 200000, output: 32000 }`（无 input），会被当作未声明。
- 配置中 `pirten.models` 为空、模型靠 discovery 动态获取，实际默认走 250K 上限，除非运行时模型带非默认 limit。
- 触发点只在 `session.step.ended` / `session.step.failed`，单个长时间 step 不会中途触发。
- `HANDOFF.md` 写入 `session.location.directory`（缺失回退 `ctx.location.directory`）；模型生成失败写兜底模板并记 `handoff_generate_fallback`。
- 日志为 server stdout/stderr 的 JSON 行（`service: "pirten-handoff"`），错误经 `safeError` 脱敏，不输出 Key/Token。

## 许可

[MIT](./LICENSE)
