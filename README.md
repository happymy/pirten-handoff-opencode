# pirten-handoff

OpenCode V2 全局插件：Pirten 从首轮自动加载 `session-handoff`，在接近会话上限时自动交接。其他 provider 沿用原有的比例压缩逻辑。

> **安装前提**：使用前请先安装官方的 `session-handoff` skill，确保 `~/.agents/skills/session-handoff/SKILL.md` 存在。插件会读取该文件并注入 Pirten 请求；缺失时只会注入精简规则，无法加载官方完整规则。

- **78 次快照**：助手回复和工具调用合计达到 **78 次**，单独命中时只保存一次 `HANDOFF.md`，继续当前任务。
- **79 次助手回复**：以 **100 次**为上限，第 **79** 次有效助手回复完成时自动接棒，预留 21 次余量。同一条回复中的工具不额外计数。即使只有一条提问、上下文用量很低或未返回，仍会交接。
- **提前交接**：在第 79 次回复之前，上下文达到 **180,000 tokens** 或模型上限的 **80%**（可调）时，若已满足 **助手回复 ≥15 且计入的提问 ≥2**（或助手回复 ≥79）则直接切换并写本地恢复记录；不足时向旧会话发送一次峰值提示 `[pirten-handoff] 已到达上下文峰值，立即 handoff，开启新会话。`，等模型写完 `HANDOFF.md` 并结束回复后自动接棒，不再等待 15/2。达到 **200,000 tokens** 时跳过提示，直接用本地恢复记录接棒。收到服务端上下文拒绝时仍按 **助手回复 ≥15 且计入的提问 ≥2** 判定。
- **自动接棒**：等待当前工具结束，中断旧执行，更新交接单，用原模型、变体、Agent 和目录新建 `接棒：<原标题>` 并发送固定句。发送成功后将旧会话改名为 `[已交接] [HH:MM] [助手 …/100 · 提问 …/2 · …K] <原标题>`；`HH:MM` 为最后一条用户消息的本地时间，排除插件来源消息、固定句、峰值提示及旧版 `[pirten-handoff]` 通知文本。
- **服务端已拒绝请求**：能从 OpenCode 事件识别 `This session is approaching the context limit of 250K` 等错误时，即使没有返回用量也触发。直接用本地记录恢复，避免把同一份超长上下文再发给模型。普通限流和一般 400 错误不触发此分支。
- **非 pirten**：不交接、不注入规则、不写 `HANDOFF.md`、不改标题；仅当最近一条 assistant 消息的模型显式声明了 limit（`limit.input` 或 `limit.context`）且 `用量 / 上限 >= threshold` 时，在步骤事件检查时入队一次 `session.compact`（用户主动停止的当次事件不触发）。`compaction.ended` 或 `compaction.failed` 后清除 pending 标记，可再次触发。

固定句：`请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。`

## 每轮指标与待交接

用户发送非空消息时立即更新提问计数；每个 Pirten 模型步骤结束后更新助手计数和上下文用量，例如 `[助手 78/100 · 提问 2/2 · 132K] 修复插件`。分母 100 表示助手回复上限，15 仍是自动接棒的最低回复数。最后一项是最近一次上下文用量，K 按千折算。更新时保留原任务标题，标题缺失或只有空白时显示 `未命名会话`，不使用提问正文或会话 ID。

达到切换条件后，插件在等待摘要前显示 `[交接中 · 助手 … · 提问 … · …]`。固定提示发送成功后，旧标题改为 `[已交接] [HH:MM] [助手 …/100 · 提问 …/2 · …K] <原标题>`，保留交接时的助手、提问与用量指标，并显示最后一条用户消息的本地时间（按来源与文本排除插件发出的消息，无有效时间时省略该时间块）。多次接棒只保留一个 `接棒：` 前缀。

中断前会重新检查工具和新增提问。摘要生成期间若有其他步骤完成或新任务仍在执行，插件会显示“待交接”，等相关步骤结束再刷新摘要，不对新提问重复中断。OpenCode 的中断只作用于当前服务进程；其他宿主仍可能执行，最后一次检查与写入之间也可能出现新改动。接棒后请核对工作区和暂存区。

- **助手**：一条成功结束且含非空文本或已完成工具调用的 assistant 消息计一次；同一条中的多个工具不额外增加计数。失败、被过滤或未完成的消息不计。
- **提问**：用户发送非空文本时计一轮，连续发送的多条消息分别计数。接棒固定句计入；峰值提示、旧版自动继续/预热提示等插件来源消息、旧版插件通知、空文本及 synthetic 消息不计。两项均为本地估算，无法核验 Pirten 的后台计数。
- **待交接**：提前遇到上下文风险但尚未达到 15/2 时，先保存交接单并显示 `[待交接 · 助手 … · 提问 … · …]`。收到峰值提示后的正常结束回复即可自动切换；达到 200K 直接切换；服务端已拒绝时仍需真实用户提问与助手回复达到 15/2。服务端已拒绝上下文时，请勿在旧会话反复重试；文件可供手动恢复。
- **峰值提示**：仅在用量或比例触发且不足 15/2（且助手回复 <79）时，向旧会话发送一次峰值提示（来源 `pirten-handoff-trigger`，不计入提问）。收到提示后模型应写入 `HANDOFF.md` 并结束回复，插件随即接棒；不再发送继续/收尾提示。服务端已拒绝时不启动该流程。
- **提示后超时**：峰值提示发送 10 秒后复查，并在等待期间每 10 秒继续核对历史，不依赖后续空闲事件。模型以正常结束（`stop`）回复且无活跃工具或未完成步骤时立即接棒；仍在运行时等待。10 秒后仍无回复、执行失败或被上下文拒绝且无活跃工具时，回退为本地恢复记录并接棒，不再发送补充提示。若模型在提示之后已写入有效的非空 `HANDOFF.md`，保留该文件（`handoffSource: "existing"`）；旧自动恢复模板或过期文件会被新记录覆盖。计时器随宿主退出而取消。
- **主动停止**：用户停止后，迟到的插件提示不会触发自动接棒。如果创建接棒会话时才收到停止事件，已创建的会话会保留为空，不发送固定句；需要继续时可手动在该会话发送固定句。
- **上下文预算**：160K 起在后续模型请求中提醒减少长输出；180K 开始交接；达到 200K、因用量或比例达标直接切换、已发出峰值提示或被服务端拒绝时，只生成本地恢复记录，不再向旧会话请求摘要。其他情况生成摘要最多等待 30 秒；模型摘要必须包含五个二级标题、目标段有实质内容且不含占位句，否则记录 `handoff_generate_rejected` 并回退本地恢复记录。78 次快照或峰值提示后的本地恢复遇到已有 `HANDOFF.md` 时，只有非自动恢复模板且满足以下条件才保留原文件：本会话新提取的用户要求命中现有内容，或文件修改时间不早于本次会话/峰值标记。继承自旧任务文件的更早要求不用于判断保留，避免新任务被旧文件挡住。原始要求另存于 `HANDOFF.task.md`，恢复记录优先引用本会话及任务文件中的用户原话。写入后回读校验；不一致记录 `handoff_verify_failed` 并按失败保留待交接。以上保护不依赖模型主动加载技能。

## 文件

- `index.js`：插件实现（`id: "pirten-handoff"`，默认导出 `{ id, setup(ctx) }`），无第三方依赖。
- `scripts/`：函数及插件自检、本地 mock、隔离测试环境启停与端到端回归脚本。
- `CHANGELOG.md`：变更记录。

## 自动加载与隐私

已启用本地插件且已关闭自动压缩的用户无需改配置。更新插件或技能后，可用 OpenCode 的 `/reload` 重新加载。插件不读取或修改 OpenCode 配置文件，不访问配置 API。它只使用宿主传入的插件选项和运行时信息；ID 直接匹配时不会查询 provider，别名匹配仅查询当前 provider 的 `settings.baseURL`。

首次匹配时从当前用户的 `~/.agents/skills/session-handoff/SKILL.md` 读取正文并缓存，使用 `session.hook("context")` 注入每一次主模型请求，并使用 `session.hook("prompt")` 在用户发送时更新提问计数，包括工具续跑和接棒会话。不会改写已有消息或额外发起技能调用。技能文件缺失、为空或路径被重定向时，记录 `handoff_skill_unavailable` 并注入精简规则；阈值仍由插件执行。技能正文会发给匹配的模型，请勿在其中放入凭据。注入内容允许用户开启多个相互独立的顶层会话，并禁止创建、调用或继续使用子代理、子会话（含 `ownWork`、团队工具等委派方式）；Pirten 的 100 次 API 调用限额按父子会话树共享，使用子代理会提前耗尽额度。

首次安装示例（将路径替换为插件目录）：

```json
{
  "compaction": { "auto": false },
  "plugins": [
    {
      "package": "/path/to/pirten-handoff",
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

- **78 次快照阈值**：从 `session.context` 重新计数，每个 `assistant` 算一次，`content` 中每个 `tool` 另算一次。并行工具分别计算，文本片段、用户消息和重复事件不加次数。与标题里的助手回复数分开计数。
- **用量**：取最近已结束的 assistant 消息的 `tokens.total`（> 0），没有则 `input + output + reasoning + cache.read + cache.write`，不跨步骤累加。遇到已完成的压缩记录不再向前查找。
- **上限**：`min(limit.input ?? ∞, limit.context ?? ∞)`，`limitSource` 为较小者（`input` 或 `context`）。未声明 limit 时 pirten 用 `250000`（`pirten-default`），非 pirten 跳过并记录 `skip_no_limit` 日志。
- **未声明判定**：OpenCode 2.6.7 会给无 limit 的模型自动填充 `{ context: 200000, output: 32000 }`（无 input，且 cost 为空、time.released 为 0）。运行时 limit 与该填充完全一致时，只有模型带目录元数据（非空 cost 或 time.released > 0，例如内置模型 `opencode/deepseek-v4.1-flash-free`）才算显式声明，否则视为未声明。
- **防重复**：`ctx.storage` 持久标记 `handoff/<sessionID>` 与 `compact/<sessionID>`。并发检查合并，接棒提示的第一次应答不会再触发接棒，以免递归创建会话。仅处理当前目录事件。日志的 `handoff_triggered.reason` 为 `turns`（快照）、`assistants`（助手回复）、`tokens`、`ratio` 或 `context_limit`。

## 重测步骤（不触碰真实 pirten）

测试使用 `127.0.0.1` 上的 OpenAI 兼容 mock。启动器仅继承必要系统环境变量，使用临时主目录、独立 `XDG_*`、模拟技能和 `OPENCODE_CONFIG_CONTENT` 内存参数，关闭项目配置发现。默认测试根目录为 `%TEMP%\opencode\pirten-handoff-test`，测完 `--clean` 删除。

```powershell
# 1) 单元自检
node scripts/check.mjs

# 2) 触发分支（测试配置 options.pirtenProviderIDs = ["pirten-mock"]）
node scripts/start-test.mjs
node scripts/e2e.mjs trigger
node scripts/stop-test.mjs

# 保留本轮数据，换新宿主验证终态标记
node scripts/start-test.mjs
node scripts/e2e.mjs restart
node scripts/stop-test.mjs --clean

# 3) 默认 options（仅真实 pirten 算 pirten，验证 mock 别名不触发交接）
node scripts/start-test.mjs --default-options
node scripts/e2e.mjs default
node scripts/stop-test.mjs --clean
```

- 端口/目录可改：`start-test.mjs --server-port 65333 --mock-a 65332 --mock-b 65334 --test-root <dir>`；`e2e.mjs` 读取 `PIRTE_TEST_PORT`、`PIRTE_TEST_ROOT`。
- `check.mjs` 覆盖 14/2、15/1、15/2 门槛，77/78 次快照、78/79 次助手回复、179999/180000 tokens 临界值，峰值提示后回复即接棒、10 秒超时回退、保留有效交接单、不保留旧任务交接单，工具结束后重算、重复事件、别名与排除、恢复记录、用户原始要求提取与去敏、`HANDOFF.task.md` 合并继承、模型摘要验收、写后回读、交接后标题保留指标与最后用户消息时间等（当前 71 项）。
- `e2e.mjs trigger` 验证低用量下第 78 次只保存快照、第 79 次只创建一个接棒会话并收到回复，以及规则注入、模拟 250K 拒绝时本地恢复、180K 峰值提示后回复即接棒、200K 本地直接切换、峰值失败 10 秒后回退、工具续跑、写入失败可重试和非 Pirten 原有行为；同时核对本地恢复保留用户原始要求、交接后原会话标题包含时间指标且时间取真实用户消息。
- `e2e.mjs restart` 复用 `trigger` 的隔离数据，验证已交接的旧会话（含峰值失败回退会话）不会重复接棒并保留终态。只在本次测试创建的临时目录下运行。
- `e2e.mjs default` 断言：`plugin_loaded` 的 options 为默认值；`pirten-mock` 不触发交接（按普通 provider 走压缩），不新建会话、不改标题。
- 脚本会覆盖 `<TestRoot>` 下的模拟技能与日志，清理时移除整个目录；仅使用专用临时目录。

## 通知与可见性

- 新会话：标题 `接棒：<原标题>`，自动发送固定句；OpenChamber 会话列表与会话流直接可见。
- 旧会话：标题改为 `[已交接] [HH:MM] [助手 …/100 · 提问 …/2 · …K] <原标题>`；不注入 synthetic（OpenChamber 不显示该角色，且不带 `resume:false` 会唤醒旧会话）。
- `experimental.push.send` 仍调用（绑定新会话），但 OpenChamber 不消费，仅 OpenCode 移动端有效。
- OpenChamber 完成通知由自身设置在会话 idle 时触发（本机 `nativeNotificationsEnabled` / `notifyOnCompletion` 已开启）。

## 已知限制

- 「未声明 limit」用 OpenCode 2.6.7 默认填充特征判定；显式声明完全相同 `{ context: 200000, output: 32000 }`（无 input）且无 cost/released 元数据的模型仍会被当作未声明。
- 计量依据是已返回的用量。单次超长输入或工具输出仍可能跨过预留空间；客户端未将错误传给服务端插件时，插件无法获知该次失败。
- `HANDOFF.md` 在会话目录（缺失时回退插件目录所在的工作位置）通过临时文件替换，成功后回读校验；不一致记 `handoff_verify_failed`。正式切换时若中断、写入或创建失败，保留“待交接”，同一步的重复事件不会重新中断；后续步骤可重试。新会话已创建但提示发送失败时，保留 `prompt_failed`，需手动向该会话发送固定句，防止重复创建。78 次快照若摘要失败且已有有效的非空 `HANDOFF.md`，保留原文件（标记 `handoffSource: "existing"`），不写入本地恢复记录；旧自动恢复模板仍会被覆盖。峰值提示路径若模型在提示后新写了有效的非空 `HANDOFF.md` 同样保留。模型摘要缺少五个必需标题、目标为空、过短或含占位句时会被拒绝并回退本地恢复记录。
- 上下文被拒绝、高用量或摘要生成失败/验收不通过时，恢复记录含任务标题、会话与模型信息、用户原始要求（已提取、去重并过滤常见凭据）、可用的文件快照路径和工具统计等，不复制助手对话、命令和工具输出。用户原始要求另存于 `HANDOFF.task.md`，每次最多提取 20 条、每条 1200 字符、总计 8000 字符；旧要求会跨会话继承并追加新纠正。需核对目标、代码与测试结论。常见凭据格式会被过滤，非标准格式可能漏检，仍应避免在标题和对话里放敏感信息。
- 日志为服务端 stdout/stderr 的 JSON 行（`service: "pirten-handoff"`），不输出 provider URL、会话标题或原始异常正文。

## 许可

[MIT](./LICENSE)
