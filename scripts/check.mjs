// Unit self-check for the pure helpers exported by ../index.js (no test framework).
import assert from "node:assert/strict";
import { mock } from "node:test";
import { EventEmitter, on, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import plugin, { __test, DEFAULTS, PIRTEN_DEFAULT_LIMIT, HANDOFF_PROMPT } from "../index.js";

const {
  normalizeOptions,
  matchesBaseURL,
  isPirtenProvider,
  contextTokens,
  latestContextFill,
  handoffReason,
  conversationCounts,
  isContextLimitError,
  hasDeclaredLimit,
  resolveLimit,
  stripCodeFence,
  fallbackHandoff,
  extractUserRequirements,
  mergeTaskRequirements,
  parseTaskRequirements,
  lastUserClock,
  handedOffTitle,
  isAutoRecoveryHandoff,
  shouldKeepExistingHandoff,
  isValidModelSummary,
  ensureRequirementsInHandoff,
  withTimeout,
} = __test;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

check("normalizeOptions defaults", () => {
  const o = normalizeOptions(undefined);
  assert.deepEqual(o, { ...DEFAULTS, warnings: [] });
  assert.equal(o.enabled, true);
  assert.equal(o.threshold, 0.8);
  assert.deepEqual(o.pirtenProviderIDs, ["pirten"]);
  assert.deepEqual(o.pirtenBaseURLs, ["https://api.pirten.com"]);
});

check("normalizeOptions validates threshold and lists", () => {
  const o = normalizeOptions({ threshold: "abc", enabled: false, pirtenProviderIDs: [" x ", ""], excludedProviderIDs: "bad" });
  assert.equal(o.enabled, false);
  assert.equal(o.threshold, 0.8);
  assert.deepEqual(o.pirtenProviderIDs, [" x "]);
  assert.deepEqual(o.excludedProviderIDs, []);
  assert.equal(o.warnings.length, 1);
  assert.equal(normalizeOptions({ threshold: 0.9 }).threshold, 0.9);
});

check("matchesBaseURL matches host + path prefix only", () => {
  assert.equal(matchesBaseURL("https://api.pirten.com/v1", ["https://api.pirten.com"]), true);
  assert.equal(matchesBaseURL("https://api.pirten.com.evil.test/v1", ["https://api.pirten.com"]), false);
  assert.equal(matchesBaseURL("http://api.pirten.com/v1", ["https://api.pirten.com"]), false);
  assert.equal(matchesBaseURL("https://api.pirten.com/v1", ["https://api.pirten.com/v1/"]), true);
  assert.equal(matchesBaseURL("https://api.pirten.com/v2", ["https://api.pirten.com/v1"]), false);
  assert.equal(matchesBaseURL("not a url", ["https://api.pirten.com"]), false);
});

check("isPirtenProvider by id or baseURL", () => {
  const o = normalizeOptions({});
  assert.equal(isPirtenProvider("pirten", undefined, o), true);
  assert.equal(isPirtenProvider("PiRTen", undefined, o), true);
  assert.equal(isPirtenProvider("custom", "https://api.pirten.com/v1", o), true);
  assert.equal(isPirtenProvider("pirten-mock", "http://127.0.0.1:65332/v1", o), false);
  assert.equal(isPirtenProvider("other", "https://api.openai.com/v1", o), false);
  const mock = normalizeOptions({ pirtenProviderIDs: ["pirten-mock"] });
  assert.equal(isPirtenProvider("pirten-mock", "http://127.0.0.1:65332/v1", mock), true);
});

check("contextTokens prefers total then sums parts", () => {
  assert.equal(contextTokens({ total: 123, input: 1 }), 123);
  assert.equal(contextTokens({ input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } }), 24);
  assert.equal(contextTokens({ total: 0, input: 10, output: 5 }), 15);
  assert.equal(contextTokens(null), 0);
});

check("latestContextFill mirrors OpenChamber fill logic", () => {
  assert.equal(latestContextFill([]), null);
  assert.deepEqual(
    latestContextFill([
      { type: "assistant", tokens: { input: 100 } },
      { type: "assistant", tokens: { input: 500 } },
      { type: "idle" },
    ]),
    { state: "measured", index: 1, totalTokens: 500, message: { type: "assistant", tokens: { input: 500 } } },
  );
  const compacted = latestContextFill([
    { type: "assistant", tokens: { input: 900 } },
    { type: "compaction", status: "completed" },
  ]);
  assert.equal(compacted.state, "compacted");
  assert.equal(latestContextFill([{ type: "compaction", status: "failed" }, { type: "assistant", tokens: { input: 900 } }]).state, "measured");
  assert.equal(latestContextFill([{ type: "user", text: "hi" }]), null);
});

check("hasDeclaredLimit detects OpenCode env-fill default", () => {
  assert.equal(hasDeclaredLimit(undefined), false);
  assert.equal(hasDeclaredLimit({ context: 200000, output: 32000 }), false);
  assert.equal(hasDeclaredLimit({ context: 200000, output: 32000 }, { cost: [], time: { released: 0 } }), false);
  assert.equal(hasDeclaredLimit({ context: 200000, output: 32000 }, { cost: [{ input: 0, output: 0 }], time: { released: 0 } }), true);
  assert.equal(hasDeclaredLimit({ context: 200000, output: 32000 }, { cost: [], time: { released: 1797206400000 } }), true);
  assert.equal(hasDeclaredLimit({ context: 200000, output: 32000, input: 180000 }), true);
  assert.equal(hasDeclaredLimit({ context: 128000, output: 32000 }), true);
  assert.equal(hasDeclaredLimit({ context: 200000, output: 16000 }), true);
});

check("resolveLimit input over context, pirten fallback 250K, non-pirten null", () => {
  assert.deepEqual(resolveLimit({ input: 1000, context: 2000, output: 500 }, false), { value: 1000, source: "input" });
  assert.deepEqual(resolveLimit({ input: 2000, context: 1000, output: 500 }, false), { value: 1000, source: "context" });
  assert.deepEqual(resolveLimit({ context: 128000, output: 32000 }, true), { value: 128000, source: "context" });
  assert.deepEqual(resolveLimit({ context: 200000, output: 32000 }, true), { value: PIRTEN_DEFAULT_LIMIT, source: "pirten-default" });
  assert.equal(resolveLimit({ context: 200000, output: 32000 }, false), null);
  assert.equal(resolveLimit({ context: 200000, output: 32000 }, false, { cost: [], time: { released: 0 } }), null);
  assert.deepEqual(resolveLimit({ context: 200000, output: 32000 }, false, { cost: [{ input: 0, output: 0 }] }), { value: 200000, source: "context" });
  assert.equal(resolveLimit(undefined, false), null);
});

check("stripCodeFence unwraps fences and keeps plain text", () => {
  assert.equal(stripCodeFence("```markdown\n# HANDOFF\n```"), "# HANDOFF\n");
  assert.equal(stripCodeFence("  # HANDOFF  "), "# HANDOFF\n");
  assert.equal(stripCodeFence(""), "");
});

check("pirten checks turns independently of usage, including parallel tools", () => {
  assert.equal(typeof handoffReason, "function");
  const messages = [{ type: "user", text: "test" }, { type: "idle" }];
  for (let n = 0; n < 25; n++) {
    messages.push({ type: "assistant", content: [
      { type: "tool", state: { status: "completed" } },
      { type: "text", text: "test" },
      { type: "tool", state: { status: "error" } },
    ] });
  }
  messages.push({ type: "assistant", content: [] }, { type: "assistant", content: [] });
  assert.equal(handoffReason(messages, 179_999, 0.72, 0.8), undefined);
  assert.equal(handoffReason(messages, 180_000, 0.72, 0.8), "tokens");
  assert.equal(handoffReason(messages, 8_000, 0.8, 0.8), "ratio");
  messages.push({ type: "assistant", content: [] });
  assert.equal(handoffReason(messages, 0, 0, 0.8), "turns");
  assert.equal(handoffReason([...messages, { type: "idle" }], 0, 0, 0.8), "turns");
});

check("only context errors should force early handoff", () => {
  assert.equal(typeof isContextLimitError, "function");
  assert.ok(isContextLimitError({ message: "This session is approaching the context limit of 250K. Start a new session to continue." }));
  assert.ok(isContextLimitError({ message: "HTTP 400", response: { body: '{"code":"context_length_exceeded"}' } }));
  assert.equal(isContextLimitError({ message: "Rate limit exceeded" }), false);
  assert.equal(isContextLimitError({ message: "Invalid request", status: 400 }), false);
  assert.equal(isContextLimitError(undefined), false);
});

check("fallbackHandoff includes template headings and fixed prompt", () => {
  const text = fallbackHandoff({ sessionID: "ses_x", title: "t", providerID: "pirten", modelID: "m", totalTokens: 210000, limit: 250000, ratio: 0.84 });
  for (const heading of ["## 任务目标与验收口径", "## 已完成改动", "## 已验证状态", "## 下一步立刻执行", "## 关键约束与已排雷事项"]) {
    assert.ok(text.includes(heading), `missing ${heading}`);
  }
  assert.ok(text.includes(HANDOFF_PROMPT));
  assert.ok(!text.includes("具体要求与验收口径待核对"));
});

check("local recovery keeps user requirements and excludes assistant/tool content", () => {
  const text = fallbackHandoff({ sessionID: "ses_x", title: "Example task", reason: "context_limit", messages: [
    { type: "user", text: "Fix the widget and keep CSV compatible" },
    { type: "assistant", snapshot: { files: ["src/main.js"] }, content: [
      { type: "text", text: "PRIVATE-ASSISTANT" },
      { type: "tool", state: { status: "completed", input: { command: "PRIVATE-COMMAND" } } },
    ] },
  ] });
  assert.ok(text.includes("Example task") && text.includes("src/main.js"));
  assert.ok(text.includes("Fix the widget and keep CSV compatible"));
  assert.ok(!text.includes("PRIVATE-") && !text.includes("0.0%"));
});

check("extractUserRequirements filters plugin prompts, duplicates and secrets", () => {
  const items = extractUserRequirements([
    { type: "user", text: "原始目标 6083" },
    { type: "user", text: HANDOFF_PROMPT },
    { type: "user", text: "硬约束：CSV 兼容" },
    { type: "user", text: "原始目标 6083" },
    { type: "user", text: "插件消息", metadata: { source: "pirten-handoff-trigger" } },
    { type: "user", text: "[pirten-handoff] 已到达上下文峰值，立即 handoff，开启新会话。" },
    { type: "user", text: "token=abc12345 后续纠正" },
  ]);
  assert.deepEqual(items, ["原始目标 6083", "硬约束：CSV 兼容", "token=[REDACTED]"]);
});

check("fallbackHandoff without requirements states the missing goal instead of a placeholder", () => {
  const text = fallbackHandoff({ sessionID: "ses_x", title: "t", providerID: "pirten", modelID: "m", messages: [{ type: "assistant", content: [] }] });
  assert.ok(!text.includes("具体要求与验收口径待核对"));
  assert.match(text, /未能提取用户原始要求/);
});

check("isValidModelSummary requires five headings and a substantive non-placeholder goal", () => {
  const good = [
    "## 任务目标与验收口径", "", "修复自动交接并保留用户原始要求。", "",
    "## 已完成改动", "", "- a", "",
    "## 已验证状态", "", "- 未验证", "",
    "## 下一步立刻执行", "", "- 测试", "",
    "## 关键约束与已排雷事项", "", "- 不读数据库",
  ].join("\n");
  assert.equal(isValidModelSummary(good), true);
  assert.equal(isValidModelSummary(good.replace("修复自动交接并保留用户原始要求。", "")), false);
  assert.equal(isValidModelSummary(good.replace("修复自动交接并保留用户原始要求。", "具体要求与验收口径待核对。")), false);
  assert.equal(isValidModelSummary(good.replace("## 关键约束与已排雷事项", "## 其他")), false);
});

check("mergeTaskRequirements preserves earlier requirements and appends new corrections", () => {
  const first = mergeTaskRequirements("", ["原始要求 A", "硬约束 B"]);
  assert.deepEqual(first.items, ["原始要求 A", "硬约束 B"]);
  assert.equal(parseTaskRequirements(first.text).length, 2);
  const second = mergeTaskRequirements(first.text, ["硬约束 B", "后续纠正 C"]);
  assert.deepEqual(second.items, ["原始要求 A", "硬约束 B", "后续纠正 C"]);
  const third = mergeTaskRequirements(second.text, ["硬约束 B"]);
  assert.equal(third.changed, false);
  assert.equal(isAutoRecoveryHandoff(first.text), false);
  assert.equal(isAutoRecoveryHandoff("> 以下为本地恢复记录（测试）。\n"), true);
  const withGoal = "## 任务目标与验收口径\n\n已有目标。\n\n## 已完成改动\n\n- a";
  const ensured = ensureRequirementsInHandoff(withGoal, ["原始要求 A"]);
  assert.ok(ensured.includes("原始要求 A") && ensured.includes("已有目标"));
  assert.equal(ensureRequirementsInHandoff(ensured, ["原始要求 A"]), ensured);
});

check("shouldKeepExistingHandoff protects valid task bodies but not old recovery templates", () => {
  const marker = { at: 1000 };
  assert.equal(shouldKeepExistingHandoff({ existingText: "# HANDOFF\n\n> 以下为本地恢复记录（旧）。\n", mtimeMs: 9999 }), false);
  assert.equal(shouldKeepExistingHandoff({ existingText: "# Real handoff\n\n硬约束：CSV 兼容\n", mtimeMs: 1, requirements: ["硬约束：CSV 兼容"], marker, startedAt: 2000 }), true);
  assert.equal(shouldKeepExistingHandoff({ existingText: "# Real handoff\n\n目标\n", mtimeMs: 1500, requirements: ["新的任务"], marker, startedAt: 2000 }), true);
  assert.equal(shouldKeepExistingHandoff({ existingText: "# Old task\n", mtimeMs: 1, requirements: ["新的任务"], marker, startedAt: 2000 }), false);
});

const question = (text) => ({ type: "user", text });
const reply = { type: "assistant", finish: "stop", content: [{ type: "text", text: "ok" }] };
const goodSummary = (goal = "fixture task goal") => [
  "## 任务目标与验收口径", "", goal, "",
  "## 已完成改动", "", "- mock", "",
  "## 已验证状态", "", "- unverified", "",
  "## 下一步立刻执行", "", "- run checks", "",
  "## 关键约束与已排雷事项", "", "- keep requirements",
].join("\n");
const replies = (n) => Array(n).fill(reply);

check("handedOffTitle keeps final progress metrics and user message time before the task title", () => {
  assert.equal(
    handedOffTitle("接棒：0R-tail 既有模板空尾合法续接", { assistants: 13, questions: 2 }, 156000, "09:05"),
    "[已交接] [09:05] [助手 13/100 · 提问 2/2 · 156K] 接棒：0R-tail 既有模板空尾合法续接",
  );
  assert.equal(
    handedOffTitle("fixture", { assistants: 13, questions: 2 }, 156000),
    "[已交接] [助手 13/100 · 提问 2/2 · 156K] fixture",
  );
});

check("lastUserClock uses the last real user message and pads local HH:MM", () => {
  const local = (h, m) => {
    const d = new Date(2026, 0, 1, h, m);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  const at = (h, m) => new Date(2026, 0, 1, h, m).getTime();
  assert.equal(lastUserClock([
    { type: "user", text: "first", time: { created: at(8, 3) } },
    { type: "user", text: "last", time: { created: at(9, 5) } },
    { type: "assistant", content: [] },
    { type: "user", text: "plugin", metadata: { source: "pirten-handoff-trigger" }, time: { created: at(10, 0) } },
  ]), local(9, 5));
  assert.equal(lastUserClock([
    { type: "user", text: "last", time: { created: at(9, 5) } },
    { type: "user", text: HANDOFF_PROMPT, time: { created: at(10, 0) } },
    { type: "user", text: "[pirten-handoff] 已到达上下文峰值，立即 handoff，开启新会话。", time: { created: at(10, 1) } },
    { type: "user", text: "[pirten-handoff] 旧版通知", time: { created: at(10, 2) } },
    { type: "user", text: "  ", time: { created: at(10, 3) } },
  ]), local(9, 5));
  assert.equal(lastUserClock([{ type: "user", text: "no time" }]), undefined);
  assert.equal(lastUserClock([{ type: "user", text: "bad time", time: { created: 0 } }]), undefined);
  assert.equal(lastUserClock([{ type: "user", text: HANDOFF_PROMPT, time: { created: at(10, 0) } }]), undefined);
  assert.equal(lastUserClock([]), undefined);
});

check("the 79th successful assistant reply triggers handoff independently of tool count and usage", () => {
  const tool = { type: "tool", state: { status: "completed" } };
  const messages = [...replies(77), { ...reply, content: [tool, tool, tool] }, { ...reply, finish: "error" }];
  assert.equal(handoffReason(messages, 105, 0.01, 0.8), "turns");
  messages.push(reply);
  assert.equal(handoffReason(messages, 0, 0, 0.8), "assistants");
  assert.equal(handoffReason([...messages, reply], 105, 0.01, 0.8), "assistants");
});

check("14/2 and 15/1 wait; exactly 15/2 qualifies", () => {
  const history = [question("one"), reply, question("two"), ...replies(14)];
  assert.deepEqual(conversationCounts([question("one"), ...replies(15)]), { assistants: 15, questions: 1, eligible: false });
  assert.deepEqual(conversationCounts(history.slice(0, -1)), { assistants: 14, questions: 2, eligible: false });
  assert.deepEqual(conversationCounts(history), { assistants: 15, questions: 2, eligible: true });
});

check("a single user request can hand off at 79 replies, never at 78", () => {
  const history = [question("task"), ...replies(78)];
  assert.equal(conversationCounts(history).eligible, false);
  assert.equal(conversationCounts([...history, reply]).eligible, true);
  assert.equal(conversationCounts([...history, reply, reply]).eligible, true);
});

check("user prompts count when sent, including continue and consecutive messages", () => {
  const history = [question("one"), reply, question("继续"), question("补充")];
  assert.deepEqual(conversationCounts(history), { assistants: 1, questions: 3, eligible: false });
  assert.deepEqual(conversationCounts([question(HANDOFF_PROMPT), question("短消息")]), { assistants: 0, questions: 2, eligible: false });
});

check("handoff trigger and warmups do not count as user questions", () => {
  const trigger = { ...question("handoff trigger"), metadata: { source: "pirten-handoff-trigger" } };
  const warmup = { ...question("continue warmup"), metadata: { source: "pirten-handoff-warmup" } };
  const history = [question("task"), ...replies(15), trigger, warmup];
  assert.deepEqual(conversationCounts(history), { assistants: 15, questions: 1, eligible: false });
});

check("automatic prompts, errors, empty messages and extra parallel tools cannot inflate counts", () => {
  const history = [question(` ${HANDOFF_PROMPT} `), reply, question(" "), reply, { type: "synthetic" },
    question("task"), question("clarification"), { type: "assistant", finish: "tool-calls", content: [
      { type: "tool", state: { status: "completed" } }, { type: "tool", state: { status: "completed" } },
    ] }, { type: "assistant", content: [] }, question("rejected"), { ...reply, error: { message: "failed" } },
      { ...reply, finish: "error" }, { type: "assistant", time: { created: 1 }, content: reply.content }];
  assert.deepEqual(conversationCounts(history), { assistants: 3, questions: 4, eligible: false });
});

const promptDirectory = await mkdtemp(path.join(tmpdir(), "pirten-handoff-prompt-"));
try {
  const promptMessages = [
    question("first"),
    { type: "assistant", model: { providerID: "pirten", id: "test" }, finish: "stop", content: [{ type: "text", text: "ok" }] },
  ];
  const promptUpdates = [];
  let promptTitle = "[助手 1/15 · 提问 1/2 · 用量未知] prompt";
  let promptHook;
  const promptDispose = await plugin.setup({
    location: { directory: promptDirectory },
    model: { list: () => [] },
    provider: { get: () => ({ settings: { baseURL: "https://api.pirten.com/v1" } }) },
    session: {
      hook(name, callback) { if (name === "prompt") promptHook = callback; return { dispose() {} }; },
      context: () => promptMessages,
      get: () => ({ location: { directory: promptDirectory }, model: { providerID: "pirten", id: "test" }, title: promptTitle }),
      update: (input) => promptUpdates.push(input),
    },
    storage: { get: () => undefined },
    event: { async *subscribe({ signal }) { await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })); } },
  });
  await promptHook({ sessionID: "prompt-session", prompt: { text: HANDOFF_PROMPT } });
  assert.equal(promptUpdates.at(-1)?.title, "[助手 1/100 · 提问 2/2 · 用量未知] prompt");
  promptMessages.push(question(HANDOFF_PROMPT));
  await promptHook({ sessionID: "prompt-session", prompt: { text: "plugin status" }, metadata: { source: "pirten-handoff" } });
  assert.equal(promptUpdates.at(-1)?.title, "[助手 1/100 · 提问 2/2 · 用量未知] prompt", "legacy notices remain excluded");
  await promptHook({ sessionID: "prompt-session", prompt: { text: "继续" } });
  assert.equal(promptUpdates.at(-1)?.title, "[助手 1/100 · 提问 3/2 · 用量未知] prompt");
  console.log(`ok ${++passed} - prompt hook counts continue before assistant reply`);
  await checkAsync("missing and blank titles still show progress without copying prompt text", async () => {
    for (promptTitle of [undefined, "", "  "]) {
      promptUpdates.length = 0;
      await promptHook({ sessionID: "prompt-session", prompt: { text: "private request" } });
      assert.equal(promptUpdates.at(-1)?.title, "[助手 1/100 · 提问 3/2 · 用量未知] 未命名会话");
    }
  });
  promptDispose();
} finally {
  await rm(promptDirectory, { recursive: true, force: true });
}

await checkAsync("peak instruction asks for immediate handoff and switches after the model writes HANDOFF.md", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pirten-handoff-state-"));
  try {
    const location = { directory };
    const model = { providerID: "pirten", id: "test" };
    const sessionID = "state-machine";
    const messages = [
      question("task"),
      { type: "assistant", model, finish: "stop", tokens: { total: 180_000 }, content: [{ type: "text", text: "ok" }] },
    ];
    const storage = new Map();
    const prompts = [];
    const interruptions = [];
    const created = [];
    let generations = 0;
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const queue = [];
    let wake;
    const emit = (event) => {
      queue.push(event);
      wake?.();
      wake = undefined;
    };
    const subscribe = async function* ({ signal }) {
      while (!signal.aborted) {
        if (queue.length) {
          yield queue.shift();
          continue;
        }
        await new Promise((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", resolve, { once: true });
        });
      }
    };
    const dispose = await plugin.setup({
      location,
      model: { list: () => [] },
      provider: { get: () => ({ settings: { baseURL: "https://api.pirten.com/v1" } }) },
      session: {
        hook() { return { dispose() {} }; },
        context: ({ sessionID: id }) => id === sessionID ? messages : [],
        get: ({ sessionID: id }) => ({ location, model, title: id === sessionID ? "state task" : "next" }),
        interrupt(input) { interruptions.push(input); return { interrupted: true }; },
        generate: () => { generations += 1; return { text: "# Test summary\n" }; },
        create: (input) => { created.push(input); return { id: "next" }; },
        async prompt(input) {
          prompts.push(input);
          if (input.sessionID !== sessionID) return {};
          await writeFile(path.join(directory, "HANDOFF.md"), "# Model handoff\n");
          messages.push(
            { type: "user", text: input.text, metadata: input.metadata },
            { type: "assistant", model, finish: "stop", tokens: { total: 180_000 }, content: [{ type: "text", text: "ok" }] },
          );
          emit({ type: "session.step.ended", location, data: { sessionID } });
          return {};
        },
        update() {},
      },
      storage: {
        get: (key) => storage.get(key),
        set(key, value) {
          storage.set(key, value);
          if (value.status === "done") finish();
        },
        remove: (key) => storage.delete(key),
      },
      event: { subscribe },
    });
    emit({ type: "session.step.ended", location, data: { sessionID } });
    await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error("handoff state machine timed out")), 3000)),
    ]);
    assert.equal(interruptions.length, 1);
    assert.equal(created.length, 1);
    assert.equal(generations, 0);
    const sessionPrompts = prompts.filter((item) => item.sessionID === sessionID);
    assert.equal(sessionPrompts.length, 1);
    assert.equal(sessionPrompts[0].metadata?.source, "pirten-handoff-trigger");
    assert.match(sessionPrompts[0].text, /上下文峰值.*立即 handoff，开启新会话/);
    assert.equal(await readFile(path.join(directory, "HANDOFF.md"), "utf8"), "# Model handoff\n");
    assert.equal(storage.get(`handoff/${sessionID}`).status, "done");
    assert.equal(storage.get(`handoff/${sessionID}`).handoffSource, "existing");
    assert.equal(prompts.filter((item) => item.sessionID === "next" && item.text === HANDOFF_PROMPT).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function checkSnapshotUpgrade(trigger) {
  const directory = await mkdtemp(path.join(tmpdir(), "pirten-handoff-check-"));
  const location = { directory };
  const model = { providerID: "pirten", id: "test" };
  const sessionID = "fixture";
  const messages = Array.from({ length: 39 }, () => ({ type: "assistant", model, finish: "tool-calls", content: [{ type: "tool", state: { status: "completed" } }] }));
  if (trigger !== "assistants") messages.splice(1, 0, question("two"));
  messages.unshift(question("one"));
  const prompts = [];
  const interruptions = [];
  const summaries = [];
  const titles = [];
  let titleAtSummary;
  const storage = new Map();
  let hook;
  let saved, escalate;
  const firstSave = new Promise((resolve) => { saved = resolve; });
  const risk = new Promise((resolve) => { escalate = resolve; });
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const dispose = await plugin.setup({
    location,
    options: { excludedProviderIDs: ["ignored"] },
    model: { list: () => [] },
    provider: { get: () => ({ settings: { baseURL: "https://api.pirten.com/v1" } }) },
    session: {
      hook(name, callback) { if (name === "context") hook = callback; return { dispose() {} }; },
      context: () => messages,
      get: () => ({ location, model, title: titles.at(-1) ?? "fixture" }),
      interrupt(input) { interruptions.push(input); return { interrupted: true }; },
      generate() {
        titleAtSummary = titles.at(-1);
        summaries.push(interruptions.length);
        return { text: goodSummary("fixture task goal") };
      },
      create: () => ({ id: "next" }),
      prompt: (input) => prompts.push(input),
      update: ({ title }) => titles.push(title),
    },
    storage: {
      get: (key) => storage.get(key),
      set(key, value) {
        storage.set(key, value);
        if (value.status !== "started") saved();
        if (value.status === "done") finish();
      },
      remove(key) { storage.delete(key); finish(); },
    },
    event: { async *subscribe() {
      const step = { type: "session.step.ended", location, data: { sessionID } };
      yield step;
      yield step;
      await risk;
      if (trigger !== "tokens") {
        const tool = { type: "tool", state: { status: "running" } };
        messages.push(...replies(39), { type: "assistant", model, finish: "tool-calls", content: [tool] });
        yield step;
        await new Promise(setImmediate);
        tool.state.status = "completed";
        yield { ...step, type: "session.tool.success" };
        yield { ...step, type: "session.tool.success" };
      } else {
        messages.at(-1).tokens = { total: 180_000 };
        yield step;
        yield step;
      }
    } },
  });
  try {
    const system = [];
    await hook({ model: { providerID: "ignored" }, system });
    assert.equal(system.length, 0);
    await hook({ model: { providerID: "alias" }, system });
    await hook({ model, system });
    assert.equal(system.length, 1);
    assert.ok(system[0].text.includes("session-handoff"));
    assert.ok(system[0].text.includes("允许用户开启多个相互独立的顶层会话"));
    assert.ok(system[0].text.includes("禁止创建、调用或继续使用任何子代理、子会话"));
    await firstSave;
    const snapshotText = await readFile(path.join(directory, "HANDOFF.md"), "utf8");
    assert.ok(snapshotText.includes("fixture task goal"));
    assert.ok(snapshotText.includes("> one"));
    assert.deepEqual(interruptions, [], "78 turns alone must not interrupt the session");
    assert.deepEqual(prompts, [], "78 turns alone must not send any prompt");
    assert.equal(storage.get(`handoff/${sessionID}`).status, "snapshot");
    if (trigger === "legacy snapshot") storage.set(`handoff/${sessionID}`, { status: "deferred", reason: "turns" });
    escalate();
    await done;
    const expected = trigger === "tokens" ? "助手 39/100 · 提问 2/2 · 180K" : `助手 79/100 · 提问 ${trigger === "assistants" ? 1 : 2}/2 · 用量未知`;
    const tokenTrigger = trigger === "tokens";
    if (tokenTrigger) assert.ok(titles.includes(`[交接中 · ${expected}] fixture`), "show the triggering count before switching");
    else assert.equal(titleAtSummary, `[交接中 · ${expected}] fixture`, "show the triggering count before waiting for the summary");
    assert.match(titles.at(-1), /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
    assert.deepEqual(summaries, tokenTrigger ? [0] : [0, 1], "save a snapshot first, then refresh it once after interrupting unless already at the token limit");
    assert.deepEqual(interruptions, [{ sessionID, resume: false }]);
    assert.deepEqual(prompts, [{ sessionID: "next", text: HANDOFF_PROMPT }]);
    const handoffText = await readFile(path.join(directory, "HANDOFF.md"), "utf8");
    if (tokenTrigger) {
      assert.ok(handoffText.includes("fixture task goal"), "valid snapshot is preserved over fallback recovery");
      assert.equal(storage.get(`handoff/${sessionID}`).handoffSource, "existing");
    } else {
      assert.ok(handoffText.includes("fixture task goal"));
      assert.ok(handoffText.includes("> one"));
    }
  } finally {
    dispose();
    await rm(directory, { recursive: true, force: true });
  }
}
for (const trigger of ["tokens", "assistants", "legacy snapshot"]) {
  await checkAsync(`78-turn snapshot then ${trigger} switches once despite duplicate events`, () => checkSnapshotUpgrade(trigger));
}

async function withHandoff(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "pirten-handoff-race-"));
  const location = { directory };
  const sessionID = "original";
  const model = { providerID: "pirten", id: "test" };
  const events = new EventEmitter();
  const messages = [question("task"), ...replies(78), { ...reply, id: "step79", model }];
  const markers = new Map();
  const calls = [];
  const state = {
    title: "[交接中 · 助手 78/100 · 提问 1/2 · 105] fixture",
    messages, calls, model, file: path.join(directory, "HANDOFF.md"),
    writes: [],
    emit: (type = "session.step.ended", data) => events.emit("event", { type, location, data: { sessionID, ...data } }),
    signal: (name) => events.emit(name),
    wait: (name) => once(events, name, { signal: AbortSignal.timeout(3000) }),
    marker: () => markers.get(`handoff/${sessionID}`),
    setMarker: (value) => markers.set(`handoff/${sessionID}`, value),
  };
  const session = {
    hook(name, fn) { if (name === "prompt") state.send = (text) => fn({ sessionID, prompt: { text } }); return { dispose() {} }; },
    context: () => [...messages],
    get: () => ({ location, model, title: state.title }),
    update({ title }) { state.title = title; },
    interrupt() { calls.push("interrupt"); return { interrupted: true }; },
    generate() { calls.push("generate"); return { text: goodSummary() }; },
    create({ title }) { calls.push(title); return { id: "next" }; },
    prompt() { calls.push("prompt"); },
  };
  const dispose = await plugin.setup({
    location, session, model: { list: () => [] },
    storage: {
      get: key => markers.get(key),
      set(key, value) { markers.set(key, value); state.writes.push(value); events.emit(value.status); },
      remove(key) { markers.delete(key); events.emit("removed"); },
    },
    event: { async *subscribe({ signal }) {
      for await (const [event] of on(events, "event", { signal })) yield event;
    } },
  });
  try {
    await run(state, session);
  } finally {
    dispose();
    await rm(directory, { recursive: true, force: true });
  }
}

async function withPeak(run, duringSend, assistants = 15) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withHandoff(async (s, session) => {
      s.messages.splice(1, 79 - assistants);
      s.messages.at(-1).tokens = { total: 180_000 };
      const queued = s.wait("queued");
      const prompt = session.prompt;
      session.prompt = async (input) => {
        prompt(input);
        if (input.sessionID !== "original" || s.trigger) return;
        s.trigger = { ...question(input.text), id: "peak", metadata: input.metadata };
        await duringSend?.(s);
        s.signal("queued");
        return { id: "peak" };
      };
      s.tick = async (ms) => { mock.timers.tick(ms); await new Promise(setImmediate); };
      s.emit();
      await queued;
      await new Promise(setImmediate);
      await run(s, session);
    });
  } finally {
    mock.timers.reset();
  }
}

await checkAsync("idle during peak admission never queues a duplicate", () => withPeak(async (s) => {
  assert.deepEqual(s.calls, ["prompt"]);
  assert.equal(s.marker().status, "priming");
  assert.match(s.title, /提问 1\/2/);
  const primingWrites = s.writes.filter((value) => value.status === "priming");
  assert.equal(primingWrites.length, 1, "priming marker is written once with all fields");
  assert.equal(primingWrites[0].triggerCount, 1);
  assert.ok(primingWrites[0].awaiting);
  const awaiting = s.marker().awaiting;
  s.emit();
  s.emit("session.idle");
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, ["prompt"]);
  assert.deepEqual(s.marker().awaiting, awaiting);
  assert.equal(s.marker().triggerCount, 1);
  assert.equal(s.marker().peakPromptAt, primingWrites[0].peakPromptAt);
}, async (s) => {
  s.emit("session.idle");
  await new Promise(setImmediate);
}));

await checkAsync("priming marker with triggerCount is not re-prompted or rewritten", () => withHandoff(async (s) => {
  s.messages.splice(0, s.messages.length, question("task"), ...replies(14), { ...reply, model: s.model, tokens: { total: 180_000 } });
  const marker = { status: "priming", reason: "tokens", at: 111, peakPromptAt: 222, triggerCount: 1, model: "pirten/test" };
  s.setMarker(marker);
  s.writes.length = 0;
  s.emit();
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.marker(), marker);
  assert.equal(s.writes.length, 0);
}));

await checkAsync("unresolved prompt admission still switches on the 10s timeout with fallback", () => withPeak(async (s) => {
  const done = s.wait("done");
  await s.tick(10_000);
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
  assert.equal(s.marker().handoffSource, "fallback");
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
}, (s) => {
  s.signal("queued");
  return new Promise(() => {});
}));

await checkAsync("a pending peak cannot block the 79th reply", () => withPeak(async (s) => {
  const done = s.wait("done");
  s.messages.push({ ...reply, model: s.model });
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
}, undefined, 78));

await checkAsync("stalled peak switches at 10s with fallback and ignores late work", () => withPeak(async (s) => {
  await s.tick(9_999);
  assert.doesNotMatch(s.title, /已交接/);
  assert.deepEqual(s.calls, ["prompt"]);
  const done = s.wait("done");
  await s.tick(1);
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
  s.messages.push(s.trigger, { ...reply, model: s.model });
  s.emit();
  await s.tick(0);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("delivered peak with no reply switches at 10s without queuing warmups", () => withPeak(async (s) => {
  s.messages.push(s.trigger);
  s.emit("session.idle");
  await s.tick(0);
  assert.deepEqual(s.calls, ["prompt"]);
  const done = s.wait("done");
  await s.tick(10_000);
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}, undefined, 12));

await checkAsync("10s check recovers a plugin peak reply and switches", () => withPeak(async (s) => {
  s.messages.push(s.trigger, { ...reply, model: s.model, tokens: { total: 180_000 } }, { type: "idle", outcome: "succeeded" });
  const done = s.wait("done");
  await s.tick(10_000);
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("slow peak response is not interrupted or flagged as stalled", () => withPeak(async (s) => {
  const active = { type: "assistant", model: s.model, time: { created: 1 }, content: [] };
  s.messages.push(s.trigger, active);
  await s.tick(10_000);
  assert.match(s.title, /^\[待交接/);
  assert.deepEqual(s.calls, ["prompt"]);
  Object.assign(active, reply, { time: { created: 1, completed: 2 }, tokens: { total: 180_000 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("timeout fallback replaces an old recovery template and ignores late replies", () => withPeak(async (s) => {
  await writeFile(s.file, "# HANDOFF\n\n> 以下为本地恢复记录（旧）。\n\n## 任务目标与验收口径\n\n任务标题：旧。具体要求与验收口径待核对。\n");
  await utimes(s.file, new Date(0), new Date(0));
  const done = s.wait("done");
  await s.tick(10_000);
  await done;
  const text = await readFile(s.file, "utf8");
  assert.match(text, /本地恢复记录/);
  assert.ok(text.includes("> task"));
  assert.ok(!text.includes("具体要求与验收口径待核对"));
  assert.equal(s.marker().handoffSource, "fallback");
  s.messages.push(s.trigger, { ...reply, model: s.model, tokens: { total: 180_000 } }, { type: "idle", outcome: "succeeded" });
  s.emit("session.idle");
  await s.tick(0);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("timeout fallback preserves a valid HANDOFF.md with current user requirements", () => withPeak(async (s) => {
  const valid = "# HANDOFF\n\n## 任务目标与验收口径\n\n> task\n\n## 下一步立刻执行\n\n- done\n";
  await writeFile(s.file, valid);
  await utimes(s.file, new Date(0), new Date(0));
  const done = s.wait("done");
  await s.tick(10_000);
  await done;
  assert.equal(await readFile(s.file, "utf8"), valid);
  assert.equal(s.marker().handoffSource, "existing");
  assert.equal(await readFile(`${s.file.replace(/HANDOFF\.md$/, "")}HANDOFF.task.md`, "utf8").then((t) => parseTaskRequirements(t).includes("task")), true);
}));

await checkAsync("peak prompt queued past the 10s timer switches after the step ends and keeps model HANDOFF.md", () => withPeak(async (s) => {
  const step = { type: "assistant", model: s.model, time: { created: 1 }, content: [] };
  s.messages.push(step);
  s.emit("session.step.ended");
  await new Promise(setImmediate);
  await s.tick(10_000);
  assert.doesNotMatch(s.title, /已交接/);
  assert.deepEqual(s.calls, ["prompt"]);
  Object.assign(step, { finish: "tool-calls", time: { created: 1, completed: 2 } });
  s.emit("session.step.ended");
  await new Promise(setImmediate);
  assert.doesNotMatch(s.title, /已交接/, "step end must not switch before the queued prompt is admitted");
  assert.deepEqual(s.calls, ["prompt"]);
  s.messages.push(s.trigger, { ...reply, model: s.model, tokens: { total: 184000 } });
  await writeFile(s.file, "# Model handoff\n");
  await utimes(s.file, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
  const done = s.wait("done");
  s.emit("session.step.ended");
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
  assert.equal(s.marker().handoffSource, "existing");
  assert.equal(await readFile(s.file, "utf8"), "# Model handoff\n");
}));

await checkAsync("late-delivered peak with no reply still switches after a full window", () => withPeak(async (s) => {
  const step = { type: "assistant", model: s.model, time: { created: 1 }, content: [] };
  s.messages.push(step);
  s.emit("session.step.ended");
  await new Promise(setImmediate);
  await s.tick(10_000);
  assert.deepEqual(s.calls, ["prompt"]);
  Object.assign(step, { finish: "tool-calls", time: { created: 1, completed: 2 } });
  s.emit("session.step.ended");
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, ["prompt"]);
  s.messages.push(s.trigger);
  const done = s.wait("done");
  await s.tick(9_999);
  assert.deepEqual(s.calls, ["prompt"], "do not switch before the fresh window elapses");
  await s.tick(1);
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.equal(s.marker().handoffSource, "fallback");
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
}));

await checkAsync("stale snapshot check that outlives the 10s timer does not interrupt an active step", () => withPeak(async (s, session) => {
  const original = session.get;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  session.get = () => {
    s.signal("stalled");
    return gate.then(() => original());
  };
  s.emit("session.step.ended");
  await s.wait("stalled");
  const step = { type: "assistant", model: s.model, time: { created: 1 }, content: [] };
  s.messages.push(step);
  s.emit("session.step.ended");
  await s.tick(10_000);
  release();
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.deepEqual(s.calls, ["prompt"]);
  assert.match(s.title, /^\[待交接/);
  assert.equal(s.marker().status, "priming");
}));

await checkAsync("completed peak reply switches even when busy time is stale", () => withPeak(async (s, session) => {
  const original = session.get;
  session.get = () => ({ ...original(), time: { busy: 100, idle: 0 } });
  s.messages.push(s.trigger, { ...reply, model: s.model, tokens: { total: 180_000 } }, { type: "idle", outcome: "succeeded" });
  const done = s.wait("done");
  s.emit("session.idle");
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("expired peak waits for an active tool, then switches without resending", () => withPeak(async (s) => {
  const tool = { type: "tool", state: { status: "running" } };
  const active = { type: "assistant", model: s.model, finish: "tool-calls", content: [tool], time: { created: 1 } };
  s.messages.push(s.trigger, active);
  await s.tick(10_000);
  assert.equal(s.marker().status, "priming");
  assert.deepEqual(s.calls, ["prompt"]);
  tool.state.status = "completed";
  Object.assign(active, { finish: "stop", time: { created: 1, completed: 2 } });
  const done = s.wait("done");
  s.emit("session.tool.success");
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("context rejection during peak priming switches with fallback", () => withPeak(async (s) => {
  const error = { message: "This session is approaching the context limit of 250K" };
  s.messages.push(s.trigger, { type: "assistant", model: s.model, error }, { type: "idle", outcome: "failed" });
  const done = s.wait("done");
  s.emit("session.execution.failed", { error });
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
}));

for (const phase of ["update", "create"]) {
  await checkAsync(`user stop during ${phase} prevents new session and continuation prompt`, () => withPeak(async (s, session) => {
    const original = session[phase];
    session[phase] = async (input) => {
      const result = original(input);
      if (phase === "create" || input.title.startsWith("[交接中")) {
        s.emit("session.execution.interrupted", { reason: "user" });
        await new Promise(setImmediate);
      }
      return result;
    };
    const markerEvent = phase === "create" ? "prompt_failed" : "retry";
    const stopped = s.wait(markerEvent);
    s.messages.push(s.trigger, { ...reply, model: s.model, tokens: { total: 180_000 } });
    s.emit();
    await stopped;
    const expected = phase === "create" ? ["prompt", "interrupt", "接棒：fixture"] : ["prompt", "interrupt"];
    assert.deepEqual(s.calls, expected);
    assert.equal(s.marker().status, markerEvent);
    assert.match(s.title, /^\[待交接/);
    s.emit("session.idle");
    s.emit();
    await s.tick(10_000);
    assert.deepEqual(s.calls, expected);
    assert.match(s.title, /^\[待交接/);
  }));
}

await checkAsync("manual stop during peak delivery blocks stale events and the timeout", () => withPeak(async (s) => {
  s.messages.push(s.trigger, { ...reply, model: s.model, tokens: { total: 180_000 } });
  s.emit();
  s.emit("session.idle");
  await s.tick(10_000);
  assert.doesNotMatch(s.title, /手动继续|已交接/);
  assert.deepEqual(s.calls, ["prompt"]);
  s.messages.push(question("继续"), { ...reply, model: s.model, tokens: { total: 180_000 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
}, async (s) => {
  s.emit("session.execution.interrupted", { reason: "user" });
  await new Promise(setImmediate);
}));

for (const failure of ["create", "write", "prompt"]) {
  await checkAsync(`${failure} failure stays pending across duplicate events and new input`, () => withHandoff(async (s, session) => {
    if (failure === "write") await mkdir(s.file);
    else {
      const attempt = session[failure];
      session[failure] = (input) => { attempt(input); throw new Error("unavailable"); };
    }
    const failed = s.wait(failure === "prompt" ? "prompt_failed" : "retry");
    s.emit();
    s.emit();
    await failed;
    await new Promise(setImmediate);
    const attempted = ["interrupt", "generate"];
    if (failure !== "write") attempted.push("接棒：fixture");
    if (failure === "prompt") attempted.push("prompt");
    assert.deepEqual(s.calls, attempted, "duplicate events must not retry a failed switch");
    assert.equal(s.title, "[待交接 · 助手 79/100 · 提问 1/2 · 用量未知] fixture");
    await s.send("继续");
    assert.equal(s.title, "[待交接 · 助手 79/100 · 提问 2/2 · 用量未知] fixture");
    s.messages.push(question("继续"), { ...reply, id: "step80", model: s.messages.at(-1).model });
    if (failure === "prompt") {
      s.emit();
      await new Promise(setImmediate);
      assert.deepEqual(s.marker(), { status: "prompt_failed", newSessionID: "next" });
      assert.deepEqual(s.calls, attempted);
      return;
    }
    if (failure === "write") await rm(s.file, { recursive: true });
    session.create = ({ title }) => { s.calls.push(title); return { id: "next" }; };
    const done = s.wait("done");
    s.emit();
    await done;
    s.emit();
    await s.send("继续");
    await new Promise(setImmediate);
    assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
    assert.deepEqual(s.calls.slice(attempted.length), ["interrupt", "generate", "接棒：fixture", "prompt"]);
  }));
}
await checkAsync("overlapping work refreshes the summary once without interrupting a new prompt", () => withHandoff(async (s, session) => {
  const late = { type: "assistant", id: "late", model: s.messages.at(-1).model, time: { created: 1 }, content: [] };
  s.messages.push(late);
  const started = s.wait("generating");
  const release = s.wait("release");
  let generated = 0;
  session.generate = async () => {
    generated++;
    if (generated === 1) {
      s.signal("generating");
      s.emit("session.step.ended");
      await release;
      return { text: goodSummary("first stale goal") };
    }
    return { text: goodSummary("second updated goal") };
  };
  s.emit();
  await started;
  assert.equal(s.title, "[交接中 · 助手 79/100 · 提问 1/2 · 用量未知] fixture");
  await s.send("new work");
  assert.equal(s.title, "[交接中 · 助手 79/100 · 提问 2/2 · 用量未知] fixture");
  const tool = { type: "tool", state: { status: "running" } };
  Object.assign(late, reply, { time: { created: 1, completed: 2 } });
  s.messages.push(question("new work"), { type: "assistant", model: late.model, time: { created: 3 }, content: [tool] });
  const settled = Promise.race([s.wait("settling"), s.wait("done")]);
  s.signal("release");
  await settled;
  assert.deepEqual(s.calls, ["interrupt"], "no continuation while another tool is running");
  tool.state.status = "completed";
  s.emit("session.tool.success");
  await new Promise(setImmediate);
  assert.equal(generated, 1, "wait for the overlapping step to finish");
  Object.assign(s.messages.at(-1), { finish: "stop", time: { created: 3, completed: 4 } });
  const done = s.wait("done");
  s.emit();
  s.emit();
  await done;
  assert.equal(generated, 2);
  const refreshed = await readFile(s.file, "utf8");
  assert.ok(refreshed.includes("second updated goal"));
  assert.ok(!refreshed.includes("first stale goal"));
  assert.deepEqual(s.calls, ["interrupt", "接棒：fixture", "prompt"]);
}));

await checkAsync("new user input during lookup is never interrupted by a stale trigger", () => withHandoff(async (s, session) => {
  const get = session.get;
  session.get = () => {
    session.get = get;
    s.messages.push(question("new request"));
    return get();
  };
  const pending = Promise.race([s.wait("settling"), s.wait("done")]);
  s.emit();
  await pending;
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, []);
  s.messages.push({ ...reply, model: s.model, id: "answer" });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.deepEqual(s.calls, ["generate", "接棒：fixture", "prompt"]);
}));

await checkAsync("stale end events cannot interrupt a newer in-flight user turn", () => withHandoff(async (s) => {
  const answer = { type: "assistant", id: "answer", time: { created: 3 }, model: s.model, content: [] };
  s.messages.push(question("new request"), answer);
  s.emit();
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, []);
  Object.assign(answer, reply, { time: { created: 3, completed: 4 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.deepEqual(s.calls, ["generate", "接棒：fixture", "prompt"]);
}));

await checkAsync("a tool starting during lookup finishes before the sole interrupt", () => withHandoff(async (s, session) => {
  const tool = { type: "tool", state: { status: "streaming" } };
  const get = session.get;
  session.get = () => {
    session.get = get;
    s.messages.push({ type: "assistant", model: s.model, id: "tool", finish: "tool-calls", content: [tool] });
    return get();
  };
  s.emit();
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, []);
  tool.state.status = "completed";
  const done = s.wait("done");
  s.emit("session.tool.success");
  await done;
  assert.deepEqual(s.calls, ["interrupt", "generate", "接棒：fixture", "prompt"]);
}));

await checkAsync("late completed work refreshes a 180K handoff even after usage drops", () => withHandoff(async (s, session) => {
  s.messages.splice(s.messages.length - 1, 0, question("second request"));
  s.messages.at(-1).tokens = { total: 180_288 };
  session.generate = () => {
    const first = !s.calls.includes("generate");
    s.calls.push("generate");
    if (first) {
      s.messages.push({ ...reply, id: "late", model: s.model, tokens: { total: 177_316 } });
      s.emit();
      s.emit();
    }
    return { text: first ? goodSummary("stale goal") : goodSummary("latest goal") };
  };
  const done = s.wait("done");
  s.emit();
  await done;
  assert.deepEqual(s.calls, ["interrupt", "generate", "generate", "接棒：fixture", "prompt"]);
  const latest = await readFile(s.file, "utf8");
  assert.ok(latest.includes("latest goal"));
  assert.ok(latest.includes("> second request"));
}));

await checkAsync("token-triggered handoff skips model summary and switches immediately", () => withHandoff(async (s) => {
  s.messages.splice(0, s.messages.length,
    question("one"), ...replies(15), question("two"),
    { ...reply, id: "step", model: s.model, tokens: { total: 180_000 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.deepEqual(s.calls, ["interrupt", "接棒：fixture", "prompt"]);
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
}));

await checkAsync("turns fallback keeps an existing non-empty HANDOFF.md", () => withHandoff(async (s, session) => {
  const tool = { type: "tool", state: { status: "completed" } };
  s.messages.splice(0, s.messages.length,
    question("task"),
    ...Array.from({ length: 39 }, () => ({ type: "assistant", model: s.model, finish: "tool-calls", content: [tool] })));
  await writeFile(s.file, "# Existing progress\n");
  session.generate = () => { throw new Error("unavailable"); };
  const snapshot = s.wait("snapshot");
  s.emit();
  await snapshot;
  assert.equal(await readFile(s.file, "utf8"), "# Existing progress\n");
  assert.equal(s.marker().status, "snapshot");
  assert.equal(s.marker().handoffSource, "existing");
  assert.deepEqual(s.calls, []);
}));

await checkAsync("model summary missing a substantive goal falls back and keeps user requirements", () => withHandoff(async (s, session) => {
  session.generate = () => ({
    text: [
      "## 任务目标与验收口径", "", "具体要求与验收口径待核对。", "",
      "## 已完成改动", "", "- a", "",
      "## 已验证状态", "", "- b", "",
      "## 下一步立刻执行", "", "- c", "",
      "## 关键约束与已排雷事项", "", "- d",
    ].join("\n"),
  });
  const done = s.wait("done");
  s.emit();
  await done;
  const text = await readFile(s.file, "utf8");
  assert.match(text, /本地恢复记录/);
  assert.ok(text.includes("> task"));
  assert.ok(!text.includes("具体要求与验收口径待核对"));
  assert.equal(s.marker().handoffSource, "fallback");
}));

await checkAsync("a continuation without new user text inherits HANDOFF.task.md in fallback", () => withHandoff(async (s) => {
  const taskPath = s.file.replace(/HANDOFF\.md$/, "HANDOFF.task.md");
  await writeFile(taskPath, mergeTaskRequirements("", [
    "原始要求：6083.sav 核电不间断运行",
    "硬约束：兼容不同 CSV",
  ]).text);
  s.messages.splice(0, s.messages.length,
    question(HANDOFF_PROMPT),
    ...replies(15),
    { ...reply, id: "step", model: s.model, tokens: { total: 200_000 } });
  const done = s.wait("done");
  s.emit();
  await done;
  const text = await readFile(s.file, "utf8");
  assert.match(text, /本地恢复记录/);
  assert.ok(text.includes("原始要求：6083.sav 核电不间断运行"));
  assert.ok(text.includes("硬约束：兼容不同 CSV"));
  assert.ok(!parseTaskRequirements(await readFile(taskPath, "utf8")).some((item) => item === HANDOFF_PROMPT));
}));

await checkAsync("HANDOFF.task.md keeps old requirements and appends new user corrections", () => withHandoff(async (s) => {
  const taskPath = s.file.replace(/HANDOFF\.md$/, "HANDOFF.task.md");
  await writeFile(taskPath, mergeTaskRequirements("", ["旧要求 A"]).text);
  s.messages.splice(0, s.messages.length,
    question("新要求 B"),
    ...replies(15),
    { ...reply, id: "step", model: s.model, tokens: { total: 200_000 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.deepEqual(parseTaskRequirements(await readFile(taskPath, "utf8")), ["旧要求 A", "新要求 B"]);
  const text = await readFile(s.file, "utf8");
  assert.ok(text.includes("旧要求 A") && text.includes("新要求 B"));
}));

await checkAsync("inherited requirements do not preserve an old task HANDOFF.md", () => withHandoff(async (s) => {
  const taskPath = s.file.replace(/HANDOFF\.md$/, "HANDOFF.task.md");
  await writeFile(taskPath, mergeTaskRequirements("", ["旧要求：6083.sav 核电不间断运行"]).text);
  await writeFile(s.file, "# HANDOFF\n\n## 任务目标与验收口径\n\n> 旧要求：6083.sav 核电不间断运行\n");
  await utimes(s.file, new Date(0), new Date(0));
  s.messages.splice(0, s.messages.length,
    question("新任务：只修复插件"),
    ...replies(15),
    { ...reply, id: "step", model: s.model, tokens: { total: 200_000 } });
  const done = s.wait("done");
  s.emit();
  await done;
  const text = await readFile(s.file, "utf8");
  assert.match(text, /本地恢复记录/);
  assert.ok(text.includes("新任务：只修复插件"));
  assert.ok(text.includes("旧要求：6083.sav 核电不间断运行"));
  assert.equal(s.marker().handoffSource, "fallback");
}));

await checkAsync("withTimeout rejects after the deadline", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = withTimeout(new Promise(() => {}), 30_000);
    mock.timers.tick(30_000);
    await assert.rejects(pending, /timeout/);
  } finally {
    mock.timers.reset();
  }
});

await checkAsync("hung summary generation falls back after timeout", () => withHandoff(async (s, session) => {
  let started;
  const generating = new Promise((resolve) => { started = resolve; });
  session.generate = () => { started(); return new Promise(() => {}); };
  const done = s.wait("done");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    s.emit();
    await generating;
    assert.deepEqual(s.calls, ["interrupt"]);
    mock.timers.tick(30_000);
    await done;
    assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
    assert.deepEqual(s.calls, ["interrupt", "接棒：fixture", "prompt"]);
    assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
  } finally {
    mock.timers.reset();
  }
}));

await checkAsync("deferred peak switch keeps model HANDOFF.md and preserved marker fields", () => withHandoff(async (s, session) => {
  s.messages.splice(0, s.messages.length, question("task"), ...replies(14), { ...reply, model: s.model, tokens: { total: 180_000 } });
  const priming = s.wait("priming");
  s.emit();
  await priming;
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, ["prompt"]);
  const initial = s.marker();
  assert.equal(initial.status, "priming");
  assert.equal(initial.triggerCount, 1);
  assert.ok(initial.awaiting);
  await writeFile(s.file, "# Model handoff\n");
  s.messages.push(
    { type: "user", text: "[pirten-handoff] 已到达上下文峰值，立即 handoff，开启新会话。", metadata: { source: "pirten-handoff-trigger" } },
    { ...reply, model: s.model, tokens: { total: 180_000 } },
  );
  const tool = { type: "tool", state: { status: "running" } };
  const active = { type: "assistant", model: s.model, finish: "tool-calls", content: [tool], tokens: { total: 180_000 }, time: { created: 1 } };
  const originalContext = session.context;
  let inserted = false;
  session.context = () => {
    const marker = s.marker();
    if (!inserted && marker?.status === "priming" && marker.readyToSwitch && !marker.awaiting) {
      inserted = true;
      s.messages.push(active);
    }
    return originalContext();
  };
  const deferred = s.wait("deferred");
  s.emit();
  await deferred;
  await new Promise(setImmediate);
  const paused = s.marker();
  assert.equal(paused.status, "deferred");
  assert.equal(paused.readyToSwitch, true);
  assert.equal(paused.peakPromptAt, initial.peakPromptAt);
  assert.equal(paused.at, initial.at);
  assert.equal(paused.triggerCount, 1);
  assert.deepEqual(s.calls, ["prompt"]);
  tool.state.status = "completed";
  Object.assign(active, { finish: "stop", time: { created: 1, completed: 2 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["prompt", "interrupt", "接棒：fixture", "prompt"]);
  assert.equal(await readFile(s.file, "utf8"), "# Model handoff\n");
  assert.equal(s.marker().handoffSource, "existing");
}));

await checkAsync("200K deferred handoff re-enters after the active tool finishes", () => withHandoff(async (s, session) => {
  s.messages.splice(0, s.messages.length, question("task"), ...replies(14), { ...reply, model: s.model, tokens: { total: 200_000 } });
  const tool = { type: "tool", state: { status: "running" } };
  const active = { type: "assistant", model: s.model, finish: "tool-calls", content: [tool], tokens: { total: 200_000 }, time: { created: 1 } };
  const originalContext = session.context;
  let inserted = false;
  session.context = () => {
    if (!inserted && s.marker()?.status === "started") {
      inserted = true;
      s.messages.push(active);
    }
    return originalContext();
  };
  const deferred = s.wait("deferred");
  s.emit();
  await deferred;
  await new Promise(setImmediate);
  const sticky = s.marker();
  assert.equal(sticky.status, "deferred");
  assert.equal(sticky.readyToSwitch, undefined);
  assert.deepEqual(s.calls, []);
  tool.state.status = "completed";
  Object.assign(active, { finish: "stop", time: { created: 1, completed: 2 } });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["interrupt", "接棒：fixture", "prompt"]);
  assert.equal(s.marker().handoffSource, "fallback");
  assert.match(await readFile(s.file, "utf8"), /本地恢复记录/);
}));

await checkAsync("stale started marker is re-entered after restart", () => withHandoff(async (s) => {
  s.setMarker({ status: "started", switching: false, at: 1, model: "pirten/test" });
  const done = s.wait("done");
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] fixture$/);
  assert.deepEqual(s.calls, ["interrupt", "generate", "接棒：fixture", "prompt"]);
  assert.equal(s.marker().status, "done");
}));

await checkAsync("successive handoffs keep a single continuation prefix", () => withHandoff(async (s) => {
  s.title = "[助手 78/100 · 提问 1/2 · 179K] 接棒：接棒：fixture";
  const done = s.wait("done");
  s.emit();
  await done;
  assert.match(s.title, /^\[已交接\] (?:\[\d{2}:\d{2}\] )?\[助手 \d+\/100 · 提问 \d+\/2 · [^\]]+\] 接棒：fixture$/);
  assert.deepEqual(s.calls, ["interrupt", "generate", "接棒：fixture", "prompt"]);
}));

console.log(`\n${passed} checks passed`);
