import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const SERVICE = "pirten-handoff";
export const HANDOFF_PROMPT = "请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。";
export const PIRTEN_DEFAULT_LIMIT = 250_000;
const TURN_LIMIT = 78;
const ASSISTANT_HANDOFF = 79;
const ASSISTANT_LIMIT = 100;
const MIN_ASSISTANTS = 15;
const MIN_QUESTIONS = 2;
const WARN_TOKENS = 160_000;
const TOKEN_LIMIT = 180_000;
const LOCAL_ONLY_TOKENS = 200_000;
const GENERATE_TIMEOUT_MS = 30_000;
const SKILL_MARKER = "[pirten-handoff:session-handoff]";
const TRIGGER_SOURCE = `${SERVICE}-trigger`;
const WARMUP_SOURCE = `${SERVICE}-warmup`;
const PLUGIN_SOURCES = new Set([SERVICE, TRIGGER_SOURCE, WARMUP_SOURCE]);
const PROMPT_CHECK_MS = 10_000;
const PEAK_PROMPT = `[${SERVICE}] 已到达上下文峰值，立即 handoff，开启新会话。`;
export const DEFAULTS = {
  enabled: true,
  threshold: 0.8,
  pirtenProviderIDs: ["pirten"],
  pirtenBaseURLs: ["https://api.pirten.com"],
  excludedProviderIDs: [],
};

const HANDOFF_GENERATION_PROMPT = [
  "现在立即为当前会话生成交接文件 HANDOFF.md 的完整 Markdown 正文。",
  "只输出 Markdown 正文，不要代码围栏，不要额外解释。",
  "必须包含以下二级标题：",
  "## 任务目标与验收口径",
  "## 已完成改动",
  "## 已验证状态",
  "## 下一步立刻执行",
  "## 关键约束与已排雷事项",
  "如实记录当前进度、测试结果、未完成事项和下一步命令或文件路径；不确定的内容标注“未验证”。",
  "输出前复查并删除 API Key、Token、密码、私钥、个人隐私和保密代码，不要复制原始日志。",
].join("\n");

async function loadInstructions() {
  const file = path.join(homedir(), ".agents", "skills", "session-handoff", "SKILL.md");
  let rules;
  try {
    const resolved = await realpath(file);
    if (path.relative(file, resolved)) throw new Error("unexpected skill path");
    rules = (await readFile(resolved, "utf8")).trim().replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
    if (!rules) throw new Error("empty skill");
  } catch {
    log("WARN", "handoff_skill_unavailable");
    rules = "在同一会话完成开发和验证，不重复派发任务，不压缩上下文或换用其他站点模型。保护凭据、隐私与私有代码。收到接棒提示后先读 HANDOFF.md，核对进度再继续。";
  }
  return [
    SKILL_MARKER, "当前 Pirten 会话强制遵守 session-handoff，规则已注入，无需重复调用技能。",
    rules,
    `交接由插件执行，次数以本段为准。助手回复和工具调用合计达到 ${TURN_LIMIT} 次时仅保存 HANDOFF.md 快照，继续当前任务。助手回复上限为 ${ASSISTANT_LIMIT} 次，达到 ${ASSISTANT_HANDOFF} 次即自动接棒，不等待更多提问，同一条回复中的工具不另计。更早遇到上下文达到 ${TOKEN_LIMIT} tokens 或比例阈值时，插件会发送“立即 handoff，开启新会话”的提示：收到后立即把当前进度写入 HANDOFF.md 并结束回复，不要开始新工作，由插件创建接棒会话，不再等待 15/2。达到 200K 时改用本地恢复记录直接接棒；服务端已拒绝时仍按助手回复至少 ${MIN_ASSISTANTS} 次且提问至少 ${MIN_QUESTIONS} 轮判定。插件会等待当前工具结束。不得凑轮次、重复写入或自行新建会话。`,
    "允许用户开启多个相互独立的顶层会话，也允许在当前会话内并行运行普通工具和命令；但禁止创建、调用或继续使用任何子代理、子会话，不得通过 ownWork、团队工具或其他委派方式绕过。",
    "禁止读取 OpenCode 配置文件。",
  ].join("\n\n");
}

function log(level, message, context) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE,
    message,
    ...(context ? { context } : {}),
  };
  const line = JSON.stringify(entry);
  if (level === "ERROR") console.error(line);
  else console.log(line);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function redact(text) {
  return text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]")
    .replace(/\b(sk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|password|secret|token)["']?\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]");
}

function safeError(error) {
  return error?.name === "Error" && /^E[A-Z_]+$/.test(error.code) ? error.code : "operation failed";
}

function isContextLimitError(error) {
  const pattern = /approaching the context limit|context_length_exceeded|model_context_window_exceeded|context[-_]overflow|maximum context length (?:is|exceeded)|exceeds? (?:the )?(?:model['’]s )?context window/i;
  return pattern.test(error?.message) || pattern.test(error?.type) || pattern.test(error?.response?.body);
}

function normalizeOptions(raw) {
  const options = raw && typeof raw === "object" ? raw : {};
  const warnings = [];
  const threshold = Number(options.threshold);
  if (options.threshold !== undefined && (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1)) {
    warnings.push("invalid threshold option, using default 0.8");
  }
  const asList = (value, fallback) => (
    Array.isArray(value) ? value.filter((item) => typeof item === "string" && item.trim()) : fallback
  );
  return {
    enabled: options.enabled !== false,
    threshold: Number.isFinite(threshold) && threshold > 0 && threshold <= 1 ? threshold : DEFAULTS.threshold,
    pirtenProviderIDs: asList(options.pirtenProviderIDs, DEFAULTS.pirtenProviderIDs),
    pirtenBaseURLs: asList(options.pirtenBaseURLs, DEFAULTS.pirtenBaseURLs),
    excludedProviderIDs: asList(options.excludedProviderIDs, DEFAULTS.excludedProviderIDs),
    warnings,
  };
}

function matchesBaseURL(baseURL, patterns) {
  let url;
  try {
    url = new URL(baseURL);
  } catch {
    return false;
  }
  const host = url.host.toLowerCase();
  const protocol = url.protocol.toLowerCase();
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  for (const raw of patterns) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    let candidate;
    try {
      candidate = new URL(raw.trim());
    } catch {
      continue;
    }
    if (candidate.host.toLowerCase() !== host || candidate.protocol.toLowerCase() !== protocol) continue;
    const basePath = candidate.pathname.replace(/\/+$/, "") || "/";
    if (basePath === "/") return true;
    if (pathname === basePath || pathname.startsWith(`${basePath}/`)) return true;
  }
  return false;
}

function isPirtenProvider(providerID, baseURL, options) {
  const id = String(providerID || "").toLowerCase();
  const pirtenIDs = options.pirtenProviderIDs.map((item) => item.toLowerCase());
  if (pirtenIDs.includes(id)) return true;
  return matchesBaseURL(baseURL, options.pirtenBaseURLs);
}

function contextTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return 0;
  if (typeof tokens.total === "number" && Number.isFinite(tokens.total) && tokens.total > 0) return tokens.total;
  const cacheRead = tokens.cache && typeof tokens.cache === "object" ? tokens.cache.read ?? 0 : 0;
  const cacheWrite = tokens.cache && typeof tokens.cache === "object" ? tokens.cache.write ?? 0 : 0;
  return (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0) + cacheRead + cacheWrite;
}

/** A rejected request can have a model and an error but no usage. */
function latestContextFill(messages) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.type === "compaction") {
      if (message.status === "completed" && !message.error) return { state: "compacted", index };
      continue;
    }
    if (message?.type !== "assistant") continue;
    const total = contextTokens(message.tokens);
    if (!total && message.time && !message.time.completed && !message.error) continue;
    return { state: "measured", index, totalTokens: total, message };
  }
  return null;
}

function handoffReason(messages, totalTokens, ratio, threshold, assistants = conversationCounts(messages).assistants) {
  if (assistants >= ASSISTANT_HANDOFF) return "assistants";
  if (totalTokens >= TOKEN_LIMIT) return "tokens";
  if (ratio >= threshold) return "ratio";
  let turns = 0;
  for (const message of messages) {
    if (message?.type !== "assistant") continue;
    turns += 1;
    for (const part of message.content ?? []) {
      if (part.type === "tool") turns += 1;
    }
    if (turns >= TURN_LIMIT) return "turns";
  }
}

function conversationCounts(messages) {
  let assistants = 0;
  let questions = 0;
  for (const message of messages) {
    if (message.type === "user") {
      const text = message.text?.trim();
      const source = message.metadata?.source;
      if (text && !PLUGIN_SOURCES.has(source)) questions++;
      continue;
    }
    if (message.type !== "assistant" || message.error || message.finish === "error" ||
        message.finish === "content-filter" || (!message.finish && !message.time?.completed)) continue;
    if (!message.content?.some((part) => (part.type === "text" && part.text?.trim()) ||
        (part.type === "tool" && part.state?.status === "completed"))) continue;
    assistants++;
  }
  const eligible = assistants >= ASSISTANT_HANDOFF || (assistants >= MIN_ASSISTANTS && questions >= MIN_QUESTIONS);
  return { assistants, questions, eligible };
}

function taskTitle(title) {
  const task = title?.replace(/^\[(?:(?:待交接(?:，请手动继续)?|交接中) · )?助手 \d+\/\d+ · 提问 \d+\/2 · [^\]]+\] /, "");
  return task?.trim() ? task.replace(/^(?:接棒：){2,}/, "接棒：") : "未命名会话";
}

function progressTitle(title, { assistants, questions }, tokens, status) {
  const usage = tokens >= 1000 ? `${Math.floor(tokens / 1000)}K` : tokens || "用量未知";
  return `[${status ? `${status} · ` : ""}助手 ${assistants}/${ASSISTANT_LIMIT} · 提问 ${questions}/${MIN_QUESTIONS} · ${usage}] ${taskTitle(title)}`;
}

function isPluginUserText(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  return !raw || raw === HANDOFF_PROMPT || raw === PEAK_PROMPT || raw.startsWith(`[${SERVICE}]`);
}

function lastUserClock(messages) {
  for (let i = (Array.isArray(messages) ? messages.length : 0) - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.type !== "user" || PLUGIN_SOURCES.has(message.metadata?.source) || isPluginUserText(message.text)) continue;
    const created = message.time?.created;
    if (!Number.isFinite(created) || created <= 0) return undefined;
    const date = new Date(created);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return undefined;
}

function handedOffTitle(baseTitle, counts, tokens, clock) {
  const time = clock ? `[${clock}] ` : "";
  return `[已交接] ${time}${progressTitle(baseTitle, counts, tokens)}`.slice(0, 120);
}

/**
 * OpenCode 2.6.7 fills every model without an explicit limit with
 * Model.Info.default = { context: 200000, output: 32000 } (no input), but catalog models
 * (e.g. opencode/deepseek-v4.1-flash-free) can declare the same values.
 * The fill has empty cost and time.released 0; catalog models carry cost/release metadata.
 */
export const OPENCODE_DEFAULT_LIMIT = { context: 200000, output: 32000 };

function positiveNumber(value) {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function hasDeclaredLimit(limit, model) {
  if (!limit || typeof limit !== "object") return false;
  const input = positiveNumber(limit.input);
  const context = positiveNumber(limit.context);
  const output = positiveNumber(limit.output);
  if (input !== undefined) return true;
  if (context !== undefined && context !== OPENCODE_DEFAULT_LIMIT.context) return true;
  if (output !== undefined && output !== OPENCODE_DEFAULT_LIMIT.output) return true;
  return Boolean(model && (model.cost?.length > 0 || positiveNumber(model.time?.released) !== undefined));
}

/** Prefer model.limit.input, never above model.limit.context; pirten falls back to 250K. */
function resolveLimit(limit, pirten, model) {
  if (hasDeclaredLimit(limit, model)) {
    const input = positiveNumber(limit.input) ?? Infinity;
    const context = positiveNumber(limit.context) ?? Infinity;
    const value = Math.min(input, context);
    if (Number.isFinite(value)) {
      return { value, source: input <= context ? "input" : "context" };
    }
  }
  if (pirten) return { value: PIRTEN_DEFAULT_LIMIT, source: "pirten-default" };
  return null;
}

function stripCodeFence(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  const body = fenced ? fenced[1].trim() : trimmed;
  return body ? `${body}\n` : "";
}

const HANDOFF_HEADINGS = [
  "## 任务目标与验收口径",
  "## 已完成改动",
  "## 已验证状态",
  "## 下一步立刻执行",
  "## 关键约束与已排雷事项",
];
const TASK_FILE = "HANDOFF.task.md";
const REQUIREMENT_START = "<!-- pirten-handoff:requirement:start -->";
const REQUIREMENT_END = "<!-- pirten-handoff:requirement:end -->";
const REQUIREMENT_MESSAGE_LIMIT = 20;
const REQUIREMENT_CHAR_LIMIT = 1200;
const REQUIREMENT_TOTAL_LIMIT = 8000;
const REQUIREMENT_DISPLAY_LIMIT = 8000;

function normalizeText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function extractUserRequirements(messages) {
  const items = [];
  const seen = new Set();
  let total = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.type !== "user" || PLUGIN_SOURCES.has(message.metadata?.source)) continue;
    const raw = typeof message.text === "string" ? message.text.trim() : "";
    if (!raw || raw === HANDOFF_PROMPT || raw === PEAK_PROMPT) continue;
    if (raw.startsWith(`[${SERVICE}]`)) continue;
    let text = redact(raw).replace(/\r\n?/g, "\n").trim();
    if (!text) continue;
    if (text.length > REQUIREMENT_CHAR_LIMIT) text = `${text.slice(0, REQUIREMENT_CHAR_LIMIT)}\n…（已截断）`;
    const key = normalizeText(text);
    if (!key || seen.has(key)) continue;
    if (items.length >= REQUIREMENT_MESSAGE_LIMIT || total + text.length > REQUIREMENT_TOTAL_LIMIT) break;
    seen.add(key);
    items.push(text);
    total += text.length;
  }
  return items;
}

function parseTaskRequirements(text) {
  const items = [];
  const pattern = /<!--\s*pirten-handoff:requirement:start\s*-->([\s\S]*?)<!--\s*pirten-handoff:requirement:end\s*-->/g;
  let match;
  while ((match = pattern.exec(String(text || "")))) {
    const item = match[1].trim();
    if (item) items.push(item);
  }
  return items;
}

function renderTaskFile(items) {
  const blocks = items.map((text, index) => [
    `## 用户原话 ${index + 1}`,
    "",
    REQUIREMENT_START,
    text,
    REQUIREMENT_END,
  ].join("\n"));
  return [
    "# 任务目标（用户原始要求）",
    "",
    "> 本文件由 pirten-handoff 独立保存，自动恢复记录不得替代或清空。",
    "",
    blocks.join("\n\n"),
    "",
  ].join("\n");
}

function mergeTaskRequirements(existingText, newItems = []) {
  const existing = String(existingText || "");
  const items = parseTaskRequirements(existing);
  if (!items.length && existing.trim()) items.push(existing.trim());
  const seen = new Set(items.map(normalizeText));
  let changed = false;
  for (const item of newItems) {
    const key = normalizeText(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push(item);
    changed = true;
  }
  if (!items.length) return { items: [], changed: false, text: existing };
  const text = renderTaskFile(items);
  return { items, changed: changed || text !== existing, text };
}

function quoteRequirements(items) {
  return items.map((text) => String(text).split(/\r?\n/).map((line) => (line.trim() ? `> ${line}` : ">")).join("\n")).join("\n>\n");
}

function isAutoRecoveryHandoff(text) {
  return /^>\s*(?:服务端已报告上下文上限，)?(?:以下为)?本地恢复记录/m.test(String(text || ""));
}

function shouldKeepExistingHandoff({ existingText, mtimeMs, requirements = [], marker, startedAt, reason }) {
  if (!String(existingText || "").trim() || isAutoRecoveryHandoff(existingText)) return false;
  if (reason === "turns" || !requirements.length) return true;
  const present = normalizeText(existingText);
  if (requirements.some((item) => {
    const key = normalizeText(item);
    return key.length >= 4 && present.includes(key);
  })) return true;
  const cutoff = marker?.peakPromptAt ?? marker?.at ?? startedAt;
  return typeof mtimeMs === "number" && mtimeMs >= cutoff;
}

function handoffGoalSection(text) {
  const match = String(text || "").match(/^## 任务目标与验收口径\s*\r?\n/m);
  if (!match) return "";
  const start = match.index + match[0].length;
  const rest = text.slice(start);
  const next = rest.search(/^##\s/m);
  return (next >= 0 ? rest.slice(0, next) : rest).trim();
}

function isValidModelSummary(text) {
  const value = String(text || "").trim();
  if (!value) return false;
  const lines = value.split(/\r?\n/).map((line) => line.trim());
  if (!HANDOFF_HEADINGS.every((heading) => lines.includes(heading))) return false;
  const goal = handoffGoalSection(value);
  if (!goal || goal.replace(/\s+/g, "").length < 8) return false;
  if (/具体要求与验收口径待核对/.test(value)) return false;
  if (/任务标题：[^\n]*待核对/.test(value)) return false;
  return true;
}

function ensureRequirementsInHandoff(content, requirements) {
  if (!requirements?.length) return content;
  const present = normalizeText(content);
  const missing = requirements.filter((item) => !present.includes(normalizeText(item)));
  if (!missing.length) return content;
  const block = `\n\n### 用户原始要求（插件保留）\n\n${quoteRequirements(missing)}\n\n完整记录见 ${TASK_FILE}。\n`;
  const match = content.match(/^## 任务目标与验收口径\s*\r?\n/m);
  if (!match) return `${content.replace(/\s+$/, "")}${block}\n`;
  const start = match.index + match[0].length;
  const rest = content.slice(start);
  const next = rest.search(/^##\s/m);
  const at = next >= 0 ? start + next : content.length;
  return `${content.slice(0, at).replace(/\s+$/, "")}${block}\n${content.slice(at)}`;
}

function fallbackHandoff({ sessionID, title, providerID, modelID, totalTokens, limit, ratio, reason, messages = [], requirements = [] }) {
  const files = new Set();
  let completed = 0;
  let failed = 0;
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    for (const file of message.snapshot?.files ?? []) {
      if (files.size < 30 && /^[\w./\-\u4e00-\u9fff]+$/.test(file) && !file.startsWith("/")) files.add(file);
    }
    for (const part of message.content ?? []) {
      if (part.type !== "tool") continue;
      if (part.state?.status === "completed") completed++;
      if (part.state?.status === "error") failed++;
    }
  }
  const passed = (Array.isArray(requirements) ? requirements : []).filter((item) => typeof item === "string" && item.trim());
  const stored = passed.length ? passed : extractUserRequirements(messages);
  let goal;
  if (stored.length) {
    const display = [];
    let chars = 0;
    for (const item of stored) {
      const clipped = item.length > REQUIREMENT_DISPLAY_LIMIT ? `${item.slice(0, REQUIREMENT_DISPLAY_LIMIT)}…` : item;
      if (display.length && chars + clipped.length > REQUIREMENT_DISPLAY_LIMIT) break;
      display.push(clipped);
      chars += clipped.length;
    }
    goal = [
      `以下为用户原始要求（已过滤常见凭据，完整记录见 ${TASK_FILE}）：`,
      "",
      quoteRequirements(display),
      ...(display.length < stored.length ? ["", `> 其余要求见 ${TASK_FILE}。`] : []),
    ].join("\n");
  } else {
    goal = `当前会话未能提取用户原始要求，且未找到 ${TASK_FILE}。接手前必须先向用户确认任务目标、验收标准和禁止事项，不得仅凭自动恢复记录推断。`;
  }
  return [
    "# HANDOFF",
    "",
    reason === "context_limit" ? "> 服务端已报告上下文上限，以下为本地恢复记录。" : "> 以下为本地恢复记录（高上下文直接本地生成或未生成模型摘要）。",
    "",
    `- 原会话: ${sessionID}`,
    `- 任务标题: ${redact(title || sessionID).replace(/[\r\n]+/g, " ").slice(0, 120)}`,
    `- 模型: ${providerID}/${modelID}`,
    totalTokens ? `- 上下文用量: ${totalTokens} / ${limit} (${(ratio * 100).toFixed(1)}%)` : "- 上下文用量: 未返回",
    `- 生成时间: ${new Date().toISOString()}`,
    "",
    "## 任务目标与验收口径",
    "",
    goal,
    "",
    "## 已完成改动",
    "",
    files.size ? `原会话快照涉及：${redact([...files].join("、"))}。请核对实际差异。` : "没有可用的文件快照。",
    "",
    "## 已验证状态",
    "",
    `工具完成 ${completed} 次，失败 ${failed} 次。测试结果未验证。`,
    "",
    "## 下一步立刻执行",
    "",
    "先核对 git status 和相关差异，再继续未完成任务。缺少关键信息时向用户确认。",
    "",
    "## 关键约束与已排雷事项",
    "",
    `仅保留用户原始要求并过滤常见凭据，未复制助手对话、命令或工具输出。不要读取 OpenCode 配置文件。原始要求另存于 ${TASK_FILE}。`,
    `接棒提示：${HANDOFF_PROMPT}`,
    "",
  ].join("\n");
}

function handoffKey(sessionID) {
  return `handoff/${sessionID}`;
}

function isPendingHandoff(marker) {
  return ["deferred", "priming", "warming", "retry", "prompt_failed", "settling"].includes(marker?.status) && marker.reason !== "turns";
}

function hasActiveTool(messages) {
  return messages.some((m) => m.type === "assistant" && m.content?.some((part) => part.type === "tool" &&
    (part.state?.status === "running" || part.state?.status === "streaming")));
}

function unfinishedStep(messages) {
  return messages.some((m) => m.type === "assistant" && m.time && !m.time.completed && !m.finish && !m.error);
}

function compactKey(sessionID) {
  return `compact/${sessionID}`;
}

export function createPlugin(ctx) {
  return {
    id: SERVICE,
    async setup(pluginCtx) {
      const context = pluginCtx || ctx;
      const options = normalizeOptions(context.options);
      for (const warning of options.warnings) log("WARN", "option_warning", { warning });
      if (!options.enabled) {
        log("INFO", "plugin_disabled");
        return;
      }

      const directory = context.location?.directory;
      const busy = new Set();
      const recheck = new Map();
      const waiting = new Map();
      const promptChecks = new Map();
      const promptExpired = new Set();
      const awaitingChecks = new Map();
      const peakActive = new Set();
      const peakWindowUsed = new Set();
      const highUsage = new Set();
      const noLimitLogged = new Set();
      const excluded = new Set(options.excludedProviderIDs.map((id) => id.toLowerCase()));

      function clearAwaitingCheck(sessionID) {
        clearTimeout(awaitingChecks.get(sessionID));
        awaitingChecks.delete(sessionID);
      }

      function clearPromptCheck(sessionID) {
        clearTimeout(promptChecks.get(sessionID));
        promptChecks.delete(sessionID);
        promptExpired.delete(sessionID);
        peakActive.delete(sessionID);
        peakWindowUsed.delete(sessionID);
        clearAwaitingCheck(sessionID);
      }

      function startPromptCheck(sessionID) {
        clearTimeout(promptChecks.get(sessionID));
        promptExpired.delete(sessionID);
        const timer = setTimeout(() => {
          promptChecks.delete(sessionID);
          promptExpired.add(sessionID);
          void checkSession(sessionID);
        }, PROMPT_CHECK_MS);
        timer.unref?.();
        promptChecks.set(sessionID, timer);
      }

      function watchAwaiting(sessionID) {
        if (awaitingChecks.has(sessionID)) return;
        const timer = setTimeout(() => {
          awaitingChecks.delete(sessionID);
          void checkSession(sessionID);
        }, PROMPT_CHECK_MS);
        timer.unref?.();
        awaitingChecks.set(sessionID, timer);
      }

      async function sendPeakPrompt(sessionID, progress) {
        clearPromptCheck(sessionID);
        startPromptCheck(sessionID);
        try {
          await context.session.prompt({ sessionID, text: PEAK_PROMPT, metadata: { source: TRIGGER_SOURCE }, resume: true });
          log("INFO", "handoff_trigger_queued", { sessionID, ...progress });
        } catch (error) {
          log("WARN", "handoff_notice_failed", { sessionID, error: safeError(error) });
        }
      }

      async function getModelInfo(providerID, modelID) {
        try {
          const result = await context.model.list();
          const list = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
          return list.find((item) => item?.providerID === providerID && (item.id === modelID || item.modelID === modelID));
        } catch (error) {
          log("WARN", "model_lookup_failed", { providerID, modelID, error: safeError(error) });
          return undefined;
        }
      }

      async function pirtenProvider(providerID) {
        if (isPirtenProvider(providerID, undefined, options)) return true;
        if (!options.pirtenBaseURLs.length) return false;
        try {
          const result = await context.provider.get({ providerID });
          const provider = result?.info ?? result?.provider ?? result?.data ?? result;
          return matchesBaseURL(provider?.settings?.baseURL, options.pirtenBaseURLs);
        } catch {
          log("WARN", "provider_get_failed", { providerID });
          return undefined;
        }
      }

      let instructions;
      const skillHook = await context.session.hook("context", async ({ model, system, sessionID }) => {
        const id = model?.providerID;
        if (!id || excluded.has(id.toLowerCase()) || !(await pirtenProvider(id))) return;
        if (system.some((part) => part.text?.startsWith(SKILL_MARKER))) return;
        instructions ??= loadInstructions();
        system.push({ type: "text", text: await instructions });
        if (highUsage.has(sessionID)) {
          system.push({ type: "text", text: "上下文已达 160K，请停止读取长日志或完整文件，仅按需查找，尽快完成当前操作并收尾。" });
        }
      });

      async function clearPendingCompaction(sessionID, reason) {
        const key = compactKey(sessionID);
        let pending;
        try {
          pending = await context.storage.get(key);
        } catch (error) {
          log("ERROR", "compact_marker_read_failed", { sessionID, error: safeError(error) });
          return;
        }
        if (!pending) return;
        try {
          await context.storage.remove(key);
        } catch (error) {
          log("ERROR", "compact_marker_remove_failed", { sessionID, error: safeError(error) });
          return;
        }
        log("INFO", "compact_reset", {
          sessionID,
          reason,
          model: pending.model,
          triggeredAt: pending.at,
        });
      }

      async function triggerCompact({ sessionID, model, ratio, limit }) {
        const key = compactKey(sessionID);
        let existing;
        try {
          existing = await context.storage.get(key);
        } catch (error) {
          log("ERROR", "compact_marker_read_failed", { sessionID, error: safeError(error) });
          return;
        }
        if (existing) return;
        const marker = {
          status: "pending",
          at: Date.now(),
          model: `${model.providerID}/${model.id}`,
          ratio: Number(ratio.toFixed(4)),
          limit: limit.value,
          limitSource: limit.source,
        };
        try {
          await context.storage.set(key, marker);
        } catch (error) {
          log("ERROR", "compact_marker_write_failed", { sessionID, error: safeError(error) });
          return;
        }
        try {
          await context.session.compact({ sessionID });
          log("INFO", "compact_triggered", {
            sessionID,
            providerID: model.providerID,
            modelID: model.id,
            limit: limit.value,
            limitSource: limit.source,
            ratio: Number(ratio.toFixed(4)),
          });
        } catch (error) {
          try {
            await context.storage.remove(key);
          } catch {}
          log("ERROR", "compact_trigger_failed", { sessionID, error: safeError(error) });
        }
      }

      async function showProgress(sessionID, session, counts, tokens, status) {
        if (!session || session.title?.startsWith("[已交接] ")) return;
        const title = progressTitle(session.title, counts, tokens, status);
        if (title === session.title) return;
        try {
          await context.session.update({ sessionID, title });
        } catch (error) {
          log("WARN", "progress_title_failed", { sessionID, error: safeError(error) });
        }
      }

      const promptHook = await context.session.hook("prompt", async ({ sessionID, prompt, metadata }) => {
        const text = prompt?.text?.trim();
        if (!sessionID || !text || PLUGIN_SOURCES.has(metadata?.source)) return;
        let messages;
        try {
          messages = await context.session.context({ sessionID });
        } catch (error) {
          log("WARN", "session_context_failed", { sessionID, error: safeError(error) });
          return;
        }
        if (!Array.isArray(messages)) return;
        const sessionInfo = await context.session.get({ sessionID });
        const model = [...messages].reverse().find((item) => item.type === "assistant" && item.model?.providerID && item.model?.id)?.model ?? sessionInfo?.model;
        if (!model?.providerID || excluded.has(String(model.providerID).toLowerCase()) || !(await pirtenProvider(model.providerID))) return;
        let status;
        try {
          const marker = await context.storage.get(handoffKey(sessionID));
          if (marker?.status === "done") return;
          if (isPendingHandoff(marker)) status = "待交接";
          else if (marker?.status === "started" && marker.switching) status = "交接中";
        } catch (error) {
          log("WARN", "handoff_marker_read_failed", { sessionID, error: safeError(error) });
        }
        const fill = latestContextFill(messages);
        await showProgress(sessionID, sessionInfo, conversationCounts([...messages, { type: "user", text, metadata }]), fill?.totalTokens ?? 0, status);
      });

      async function triggerHandoff({ sessionID, model, totalTokens, ratio, limit, message, reason, messages, counts, sessionInfo, existing }) {
        const key = handoffKey(sessionID);
        const startedAt = Date.now();
        const oldTitle = redact(taskTitle(sessionInfo?.title));
        const peakReady = existing?.readyToSwitch === true;
        const localOnly = (reason === "tokens" || reason === "ratio") && totalTokens >= LOCAL_ONLY_TOKENS;
        const canSwitch = reason !== "turns" && (peakReady || counts.eligible || localOnly);
        // Keep prior marker fields (at/peakPromptAt/readyToSwitch/triggerCount) across rewrites; awaiting is superseded.
        const { awaiting: _awaiting, ...baseMarker } = existing || {};
        const cancelled = () => controller.signal.aborted || recheck.get(sessionID)?.stopped;
        async function failed(newSessionID) {
          if (!canSwitch) return context.storage.remove(key);
          await showProgress(sessionID, { title: oldTitle }, counts, totalTokens, "待交接");
          await context.storage.set(key, newSessionID
            ? { status: "prompt_failed", newSessionID }
            : { ...baseMarker, status: "retry", reason, step: message.id ?? counts.assistants });
        }
        async function changedDuringSwitch(beforeInterrupt) {
          let latest;
          try {
            latest = await context.session.context({ sessionID });
          } catch (error) {
            log("WARN", "session_context_failed", { sessionID, error: safeError(error) });
          }
          if (!Array.isArray(latest)) {
            await failed();
            return true;
          }
          const current = conversationCounts(latest);
          const fill = latestContextFill(latest);
          const lastMessage = latest.at(-1);
          const isFreshUser = (m) => m?.type === "user" && !PLUGIN_SOURCES.has(m.metadata?.source);
          const newInput = current.questions !== counts.questions || isFreshUser(lastMessage) ||
            (beforeInterrupt && fill && latest.slice(fill.index + 1).some(isFreshUser));
          if (!newInput && !hasActiveTool(latest) &&
              (beforeInterrupt || (current.assistants === counts.assistants && !unfinishedStep(latest)))) return false;

          // A session interrupt is process-local; never replay it against a newer user request.
          const status = beforeInterrupt && !newInput ? "deferred" : "settling";
          await context.storage.set(key, { ...baseMarker, status, reason });
          await showProgress(sessionID, { title: oldTitle }, current, fill?.totalTokens ?? 0, "待交接");
          if (!recheck.has(sessionID)) recheck.set(sessionID, {});
          log("INFO", "handoff_waiting_for_activity", { sessionID, status, ...current });
          return true;
        }
        const continuing = existing?.status === "priming" || existing?.status === "warming";
        if (!continuing) {
          try {
            await context.storage.set(key, {
              ...baseMarker,
              status: "started",
              switching: canSwitch,
              at: existing?.at ?? startedAt,
              model: `${model.providerID}/${model.id}`,
            });
          } catch (error) {
            log("ERROR", "handoff_marker_write_failed", { sessionID, error: safeError(error) });
            return;
          }

          log("INFO", "handoff_triggered", {
            sessionID,
            reason,
            ...counts,
            providerID: model.providerID,
            modelID: model.id,
            tokens: totalTokens,
            limit: limit.value,
            limitSource: limit.source,
            ratio: Number(ratio.toFixed(4)),
          });
        }

        const targetDir = sessionInfo?.location?.directory || directory;
        if (canSwitch && existing?.status !== "settling") {
          if (await changedDuringSwitch(true)) return;
          if (cancelled()) return failed();
          try {
            const result = await context.session.interrupt({ sessionID, resume: false });
            log("INFO", "old_session_interrupted", { sessionID, interrupted: result?.interrupted === true });
          } catch (error) {
            log("ERROR", "old_session_interrupt_failed", { sessionID, error: safeError(error) });
            return failed();
          }
        }

        if (canSwitch) await showProgress(sessionID, sessionInfo, counts, totalTokens, "交接中");
        const immediatePeak = !canSwitch && (reason === "tokens" || reason === "ratio");
        if (immediatePeak) {
          if (existing?.triggerCount) {
            await showProgress(sessionID, sessionInfo, counts, totalTokens, "待交接");
            return;
          }
          const awaiting = { from: messages.length, assistants: counts.assistants };
          const marker = {
            ...baseMarker,
            status: "priming",
            reason,
            at: existing?.at ?? startedAt,
            peakPromptAt: existing?.peakPromptAt ?? startedAt,
            handoffSource: existing?.handoffSource,
            model: `${model.providerID}/${model.id}`,
            triggerCount: 1,
            awaiting,
          };
          delete marker.readyToSwitch;
          await context.storage.set(key, marker);
          await showProgress(sessionID, sessionInfo, counts, totalTokens, "待交接");
          if (cancelled()) return;
          // Keep the per-session lock available for the timeout even if admission hangs.
          void sendPeakPrompt(sessionID, { triggerCount: 1, assistants: counts.assistants });
          log("INFO", "handoff_priming", { sessionID, reason, ...counts, handoffSource: existing?.handoffSource });
          return;
        }
        let source = existing?.handoffSource;
        const afterPeak = peakReady || existing?.status === "priming" || existing?.status === "warming";
        if (canSwitch || !continuing) {
          const handoffPath = path.join(targetDir, "HANDOFF.md");
          const taskPath = path.join(targetDir, TASK_FILE);
          let existingTask = "";
          try {
            existingTask = await readFile(taskPath, "utf8");
          } catch {}
          const extracted = extractUserRequirements(messages);
          const task = mergeTaskRequirements(existingTask, extracted);
          let content = "";
          if (!afterPeak && reason !== "context_limit" && totalTokens < LOCAL_ONLY_TOKENS &&
              !(canSwitch && (reason === "tokens" || reason === "ratio"))) {
            try {
              const generated = await withTimeout(
                context.session.generate({ sessionID, prompt: HANDOFF_GENERATION_PROMPT }),
                GENERATE_TIMEOUT_MS,
              );
              const candidate = redact(stripCodeFence(generated?.text));
              if (isValidModelSummary(candidate)) {
                content = ensureRequirementsInHandoff(candidate, task.items);
              } else {
                log("WARN", "handoff_generate_rejected", { sessionID, reason: candidate.trim() ? "invalid_summary" : "empty" });
              }
            } catch {
              log("WARN", "handoff_generate_failed", { sessionID });
            }
          }
          if (canSwitch && await changedDuringSwitch(false)) return;
          if (task.text && task.changed) {
            try {
              await mkdir(targetDir, { recursive: true });
              await writeFile(taskPath, task.text, "utf8");
              log("INFO", "handoff_task_written", { sessionID, requirements: task.items.length });
            } catch (error) {
              log("WARN", "handoff_task_write_failed", { sessionID, error: safeError(error) });
            }
          }
          source = content ? "model" : "fallback";
          if (!content) {
            let existingText = "";
            let mtimeMs;
            try {
              existingText = await readFile(handoffPath, "utf8");
              mtimeMs = (await stat(handoffPath)).mtimeMs;
            } catch {}
            const currentRequirements = extracted.length ? extracted : task.items;
            if (shouldKeepExistingHandoff({ existingText, mtimeMs, requirements: currentRequirements, marker: existing, startedAt, reason })) {
              source = "existing";
              log("INFO", "handoff_snapshot_kept", { sessionID, reason, existing: "valid" });
            } else {
              content = fallbackHandoff({
                sessionID,
                title: oldTitle,
                reason,
                messages,
                requirements: task.items,
                providerID: model.providerID,
                modelID: model.id,
                totalTokens,
                limit: limit.value,
                ratio,
              });
              log("WARN", "handoff_generate_fallback", { sessionID, reason });
            }
          }
          if (source !== "existing") {
            const tempPath = `${handoffPath}.${startedAt}.tmp`;
            const expected = content.slice(0, 200_000);
            try {
              await mkdir(targetDir, { recursive: true });
              await writeFile(tempPath, expected, { encoding: "utf8", flag: "wx" });
              try {
                await rename(tempPath, handoffPath);
              } catch (error) {
                await rm(tempPath, { force: true });
                throw error;
              }
              let written = "";
              try {
                written = await readFile(handoffPath, "utf8");
              } catch {}
              if (written !== expected) {
                log("ERROR", "handoff_verify_failed", {
                  sessionID,
                  source,
                  expectedBytes: Buffer.byteLength(expected, "utf8"),
                  actualBytes: Buffer.byteLength(written, "utf8"),
                });
                return failed();
              }
              const bytes = Buffer.byteLength(expected, "utf8");
              log("INFO", "handoff_written", { sessionID, source, bytes });
              log("INFO", "handoff_verified", { sessionID, source, bytes });
            } catch (error) {
              log("ERROR", "handoff_write_failed", { sessionID, code: error?.code });
              return failed();
            }
          }
        }

        if (!canSwitch) {
          const status = reason === "turns" ? "snapshot" : "deferred";
          const marker = {
            ...(existing || {}),
            status,
            reason,
            at: existing?.at ?? startedAt,
            handoffSource: source,
            model: `${model.providerID}/${model.id}`,
          };
          delete marker.awaiting;
          delete marker.readyToSwitch;
          await context.storage.set(key, marker);
          await showProgress(sessionID, sessionInfo, counts, totalTokens, status !== "snapshot" && "待交接");
          log("INFO", `handoff_${status}`, { sessionID, reason, ...counts, handoffSource: source });
          return;
        }

        if (cancelled()) return failed();
        highUsage.delete(sessionID);
        const baseTitle = oldTitle.replace(/^\[已交接\]\s*/, "");
        let newSessionID;
        try {
          const created = await context.session.create({
            title: `接棒：${baseTitle.replace(/^接棒：/, "")}`.slice(0, 120),
            model: {
              id: model.id,
              providerID: model.providerID,
              ...(model.variant ? { variant: model.variant } : {}),
            },
            ...(message?.agent ? { agent: message.agent } : {}),
            location: { directory: targetDir },
          });
          newSessionID = created?.id;
          if (!newSessionID) throw new Error("session.create returned no id");
          if (cancelled()) return failed(newSessionID);
          await context.session.prompt({ sessionID: newSessionID, text: HANDOFF_PROMPT });
          log("INFO", "handoff_session_created", {
            sessionID,
            newSessionID,
          });
        } catch (error) {
          log("ERROR", "handoff_session_failed", { sessionID, error: safeError(error) });
          return failed(newSessionID);
        }

        const notifyTarget = newSessionID;
        const bodyParts = [source === "existing" ? "已保留有效的 HANDOFF.md" : "HANDOFF.md 已写入项目根目录", "已新建接棒会话并发送固定句"];
        if (source === "fallback") bodyParts.push("使用本地恢复记录，需核对进度");
        if (totalTokens) bodyParts.push(`上下文 ${Math.round(ratio * 100)}%`);
        try {
          await context.session.update({ sessionID, title: handedOffTitle(baseTitle, counts, totalTokens, lastUserClock(messages)) });
          log("INFO", "old_session_marked", { sessionID });
        } catch (error) {
          log("WARN", "old_session_mark_failed", { sessionID, error: safeError(error) });
        }
        try {
          if (context.experimental?.push?.send) {
            await context.experimental.push.send({
              id: `pirten-handoff-${sessionID}`,
              sessionID: notifyTarget,
              title: "已自动交接到接棒会话",
              body: bodyParts.join("；"),
              attention: true,
            });
            log("INFO", "notify_sent", { sessionID, notifyTarget });
          } else {
            log("WARN", "notify_unavailable", { sessionID });
          }
        } catch (error) {
          log("WARN", "notify_failed", { sessionID, error: safeError(error) });
        }

        try {
          await context.storage.set(key, {
            status: "done",
            at: startedAt,
            completedAt: Date.now(),
            model: `${model.providerID}/${model.id}`,
            newSessionID,
            handoffWritten: true,
            handoffSource: source,
          });
        } catch (error) {
          log("WARN", "handoff_marker_update_failed", { sessionID, error: safeError(error) });
        }
        log("INFO", "handoff_complete", {
          sessionID,
          newSessionID,
          handoffWritten: true,
          handoffSource: source,
          notifyTarget,
        });
      }

      async function checkSession(sessionID, { rejected = false, stopped = false } = {}) {
        if (controller.signal.aborted) return;
        if (busy.has(sessionID)) {
          const queued = recheck.get(sessionID);
          recheck.set(sessionID, { rejected: rejected || queued?.rejected, stopped: stopped || queued?.stopped });
          return;
        }
        busy.add(sessionID);
        const pending = waiting.get(sessionID);
        waiting.delete(sessionID);
        try {
          let messages;
          try {
            messages = await context.session.context({ sessionID });
          } catch (error) {
            log("WARN", "session_context_failed", { sessionID, error: safeError(error) });
            return;
          }
          let fill = latestContextFill(messages);
          if (rejected && !(fill?.state === "measured" && fill.message?.model)) {
            fill = { state: "measured", totalTokens: 0, message: await context.session.get({ sessionID }) };
          }
          if (fill?.state !== "measured") return;
          const model = fill.message.model;
          if (!model?.providerID || !model?.id) return;
          if (excluded.has(String(model.providerID).toLowerCase())) return;

          const pirten = await pirtenProvider(model.providerID);
          if (pirten === undefined || (!pirten && !fill.totalTokens)) return;
          const modelInfo = await getModelInfo(model.providerID, model.id);
          const limit = resolveLimit(modelInfo?.limit, pirten, modelInfo);
          if (!limit) {
            const onceKey = `${sessionID}:${model.providerID}/${model.id}`;
            if (!noLimitLogged.has(onceKey)) {
              noLimitLogged.add(onceKey);
              if (noLimitLogged.size > 2000) noLimitLogged.clear();
              log("INFO", "skip_no_limit", {
                sessionID,
                providerID: model.providerID,
                modelID: model.id,
                tokens: fill.totalTokens,
                message: "non-pirten provider/model has no declared limit; skipping",
              });
            }
            return;
          }

          const ratio = fill.totalTokens / limit.value;
          if (pirten) {
            const existing = await context.storage.get(handoffKey(sessionID));
            if (existing && !["started", "deferred", "snapshot", "priming", "warming", "retry", "settling"].includes(existing.status)) return;
            if (fill.totalTokens >= WARN_TOKENS) highUsage.add(sessionID);
            else if (fill.totalTokens) highUsage.delete(sessionID);
            let counts = conversationCounts(messages);
            if (existing?.status === "retry" && existing.step === (fill.message.id ?? counts.assistants)) return;
            const sessionInfo = await context.session.get({ sessionID });
            const overflow = rejected || isContextLimitError(fill.message.error);
            const deferred = isPendingHandoff(existing);
            let reason = pending ?? (deferred ? existing.reason : undefined);
            if (overflow) reason = "context_limit";
            else if (!reason || reason === "turns") {
              reason = handoffReason(messages, fill.totalTokens, ratio, options.threshold, counts.assistants) ?? reason;
            }
            const awaiting = existing?.awaiting;
            let last = messages.at(-1);
            if (awaiting) {
              const key = handoffKey(sessionID);
              // Earlier awaits can outlive the snapshot; re-read before judging stalled.
              try {
                const latest = await context.session.context({ sessionID });
                if (Array.isArray(latest)) {
                  messages = latest;
                  counts = conversationCounts(messages);
                }
              } catch (error) {
                log("WARN", "session_context_failed", { sessionID, error: safeError(error) });
              }
              last = messages.at(-1);
              if (stopped || recheck.get(sessionID)?.stopped || (messages.length > awaiting.from && last?.outcome === "interrupted")) {
                clearPromptCheck(sessionID);
                await context.storage.set(key, { ...existing, awaiting: { ...awaiting, paused: true, from: messages.length } });
                return;
              }
              const input = messages.slice(awaiting.from).filter((m) => m.type === "user").at(-1);
              if (awaiting.paused && (!input || PLUGIN_SOURCES.has(input.metadata?.source))) return;
              const afterInput = input ? messages.slice(messages.lastIndexOf(input) + 1) : [];
              const lastReply = afterInput.filter((m) => m.type === "assistant").at(-1);
              const replied = input && counts.assistants > awaiting.assistants &&
                conversationCounts(afterInput).assistants > 0;
              const finished = replied && lastReply && lastReply.finish !== "tool-calls";
              let expired = promptExpired.has(sessionID);
              const active = hasActiveTool(messages) || unfinishedStep(messages);
              const immediate = existing.status === "priming" || existing.status === "warming";
              const fatal = reason === "context_limit" || last?.outcome === "failed";
              const peakTriggered = messages.slice(awaiting.from).some((m) => m.type === "user" && m.metadata?.source === TRIGGER_SOURCE);
              if (active) peakActive.add(sessionID);
              if (!expired && peakTriggered) peakWindowUsed.add(sessionID);
              if (expired && !active && !finished && !fatal && !peakWindowUsed.has(sessionID) &&
                  (peakTriggered || peakActive.has(sessionID))) {
                // The prompt can queue behind a running step longer than the send timer;
                // give it one full window once the session is idle before switching.
                peakWindowUsed.add(sessionID);
                peakActive.delete(sessionID);
                startPromptCheck(sessionID);
                expired = false;
              }
              let stalledSwitch = false;
              if (counts.assistants < ASSISTANT_HANDOFF && (!finished || active)) {
                if (overflow && existing.reason !== reason) await context.storage.set(key, { ...existing, reason });
                if (active || expired) waiting.set(sessionID, reason);
                const stalled = !active && (fatal || (expired && lastReply?.finish !== "tool-calls"));
                if (stalled && immediate) {
                  stalledSwitch = true;
                } else {
                  await showProgress(sessionID, sessionInfo, counts, fill.totalTokens, stalled ? "待交接，请手动继续" : "待交接");
                  if (expired) watchAwaiting(sessionID);
                  return;
                }
              }
              clearPromptCheck(sessionID);
              if (immediate && (finished || stalledSwitch)) {
                const { awaiting: _awaiting, ...ready } = existing;
                existing.readyToSwitch = true;
                delete existing.awaiting;
                await context.storage.set(key, { ...ready, reason, readyToSwitch: true });
              }
            }
            if (stopped || controller.signal.aborted) return;
            if (reason && (hasActiveTool(messages) || (existing?.status === "settling" &&
                (unfinishedStep(messages) || last?.type === "user" || last?.finish === "tool-calls")))) {
              waiting.set(sessionID, reason);
              return;
            }
            const localOnly = (reason === "tokens" || reason === "ratio") && fill.totalTokens >= LOCAL_ONLY_TOKENS;
            if (!reason || (existing && reason === "turns") ||
                (deferred && existing.status === "deferred" && !counts.eligible && !existing.readyToSwitch && !localOnly)) {
              await showProgress(sessionID, sessionInfo, counts, fill.totalTokens, deferred && "待交接");
              return;
            }
            const users = messages.filter((m) => m.type === "user");
            if (users.length === 1 && users[0].text === HANDOFF_PROMPT && messages.filter((m) => m.type === "assistant").length <= 1) {
              log("WARN", "handoff_loop_prevented", { sessionID });
              return;
            }
            await triggerHandoff({
              sessionID,
              reason,
              model,
              message: fill.message,
              messages,
              counts,
              sessionInfo,
              existing,
              totalTokens: fill.totalTokens,
              ratio,
              limit,
            });
          } else if (!stopped && ratio >= options.threshold) {
            await triggerCompact({ sessionID, model, ratio, limit });
          }
        } catch (error) {
          log("ERROR", "check_session_failed", { sessionID, error: safeError(error) });
        } finally {
          busy.delete(sessionID);
          if (recheck.has(sessionID)) {
            const retry = recheck.get(sessionID);
            recheck.delete(sessionID);
            await checkSession(sessionID, retry);
          }
        }
      }

      const controller = new AbortController();
      const loop = (async () => {
        try {
          for await (const event of context.event.subscribe({ signal: controller.signal })) {
            if (!event || event.location?.directory !== directory) continue;
            const sessionID = event.data?.sessionID;
            if (!sessionID) continue;
            const rejected = (event.type === "session.step.failed" || event.type === "session.execution.failed" ||
              event.type === "session.retry.scheduled") && isContextLimitError(event.data.error);
            const toolEnded = event.type === "session.tool.success" || event.type === "session.tool.failed";
            const stopped = event.type === "session.execution.interrupted" && event.data.reason === "user";
            if (rejected || stopped || event.type === "session.step.ended" || event.type === "session.step.failed" ||
                (toolEnded && (waiting.has(sessionID) || busy.has(sessionID))) ||
                (event.type === "session.idle" && (promptChecks.has(sessionID) || awaitingChecks.has(sessionID) || waiting.has(sessionID) || busy.has(sessionID)))) {
              void checkSession(sessionID, { rejected, stopped });
            } else if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
              void clearPendingCompaction(sessionID, event.type).catch((error) => {
                log("ERROR", "compact_reset_failed", { sessionID, error: safeError(error) });
              });
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            log("ERROR", "event_loop_failed", { error: safeError(error) });
          }
        }
      })();

      log("INFO", "plugin_loaded", {
        enabled: options.enabled,
        threshold: options.threshold,
        pirtenProviderIDs: options.pirtenProviderIDs,
        excludedProviderIDs: options.excludedProviderIDs,
        appVersion: context.app?.version,
      });

      return () => {
        controller.abort();
        for (const timer of promptChecks.values()) clearTimeout(timer);
        promptChecks.clear();
        for (const timer of awaitingChecks.values()) clearTimeout(timer);
        awaitingChecks.clear();
        void loop.catch(() => {});
        skillHook.dispose();
        promptHook.dispose();
      };
    },
  };
}

export default createPlugin(undefined);

export const __test = {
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
};
