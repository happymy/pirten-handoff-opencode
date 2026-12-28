import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const SERVICE = "pirten-handoff";
export const HANDOFF_PROMPT = "请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。";
export const PIRTEN_DEFAULT_LIMIT = 250_000;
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
  "严禁写入任何 API Key、Token、密码、私钥或其他敏感信息。",
].join("\n");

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

function safeError(error) {
  const message = typeof error === "string" ? error : error?.message || String(error);
  return message
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, "$1[REDACTED]")
    .replace(/\b(sk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .slice(0, 300);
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

/** Mirrors OpenChamber's findLatestContextFill for OpenCode V2 message shapes. */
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
    if (total > 0) return { state: "measured", index, totalTokens: total, message };
  }
  return null;
}

/**
 * OpenCode 2.6.7 fills every model without an explicit limit with
 * Model.Info.default = { context: 200000, output: 32000 } (no input).
 * A runtime limit identical to that fill means the model declared no limit.
 */
export const OPENCODE_DEFAULT_LIMIT = { context: 200000, output: 32000 };

function positiveNumber(value) {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function hasDeclaredLimit(limit) {
  if (!limit || typeof limit !== "object") return false;
  const input = positiveNumber(limit.input);
  const context = positiveNumber(limit.context);
  const output = positiveNumber(limit.output);
  if (input !== undefined) return true;
  if (context !== undefined && context !== OPENCODE_DEFAULT_LIMIT.context) return true;
  if (output !== undefined && output !== OPENCODE_DEFAULT_LIMIT.output) return true;
  return false;
}

/** Prefer model.limit.input, never above model.limit.context; pirten falls back to 250K. */
function resolveLimit(limit, pirten) {
  if (hasDeclaredLimit(limit)) {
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

function fallbackHandoff({ sessionID, title, providerID, modelID, totalTokens, limit, ratio }) {
  return [
    "# HANDOFF",
    "",
    "> 模型生成交接正文失败或返回空内容，本文件为兜底模板，请人工核对并补充。",
    "",
    `- 原会话: ${title} (${sessionID})`,
    `- 模型: ${providerID}/${modelID}`,
    `- 上下文用量: ${totalTokens} / ${limit} (${(ratio * 100).toFixed(1)}%)`,
    `- 生成时间: ${new Date().toISOString()}`,
    "",
    "## 任务目标与验收口径",
    "",
    "未自动填写（请查看原会话记录）。",
    "",
    "## 已完成改动",
    "",
    "未自动填写。",
    "",
    "## 已验证状态",
    "",
    "未自动填写。",
    "",
    "## 下一步立刻执行",
    "",
    HANDOFF_PROMPT,
    "",
    "## 关键约束与已排雷事项",
    "",
    "未自动填写。",
    "",
  ].join("\n");
}

function handoffKey(sessionID) {
  return `handoff/${sessionID}`;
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
        log("INFO", "plugin_disabled", { directory: context.location?.directory });
        return;
      }

      const directory = context.location?.directory;
      const busy = new Set();
      const noLimitLogged = new Set();
      const excluded = new Set(options.excludedProviderIDs.map((id) => id.toLowerCase()));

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

      async function getProviderBaseURL(providerID) {
        try {
          const result = await context.provider.list();
          const list = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
          const provider = list.find((item) => item?.id === providerID);
          if (provider?.settings?.baseURL) return provider.settings.baseURL;
        } catch (error) {
          log("WARN", "provider_list_failed", { providerID, error: safeError(error) });
        }
        try {
          const result = await context.provider.get({ providerID });
          const provider = result?.info ?? result?.provider ?? result;
          return provider?.settings?.baseURL;
        } catch (error) {
          log("WARN", "provider_get_failed", { providerID, error: safeError(error) });
          return undefined;
        }
      }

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

      async function triggerHandoff({ sessionID, model, totalTokens, ratio, limit, message }) {
        const key = handoffKey(sessionID);
        let existing;
        try {
          existing = await context.storage.get(key);
        } catch (error) {
          log("ERROR", "handoff_marker_read_failed", { sessionID, error: safeError(error) });
          return;
        }
        if (existing) return;
        const startedAt = Date.now();
        try {
          await context.storage.set(key, {
            status: "started",
            at: startedAt,
            model: `${model.providerID}/${model.id}`,
          });
        } catch (error) {
          log("ERROR", "handoff_marker_write_failed", { sessionID, error: safeError(error) });
          return;
        }

        log("INFO", "handoff_triggered", {
          sessionID,
          providerID: model.providerID,
          modelID: model.id,
          tokens: totalTokens,
          limit: limit.value,
          limitSource: limit.source,
          ratio: Number(ratio.toFixed(4)),
        });

        let sessionInfo;
        try {
          sessionInfo = await context.session.get({ sessionID });
        } catch (error) {
          log("WARN", "session_get_failed", { sessionID, error: safeError(error) });
        }
        const oldTitle = sessionInfo?.title || sessionID;
        const targetDir = sessionInfo?.location?.directory || directory;

        try {
          const result = await context.session.interrupt({ sessionID, resume: false });
          log("INFO", "old_session_interrupted", { sessionID, interrupted: result?.interrupted === true });
        } catch (error) {
          log("ERROR", "old_session_interrupt_failed", { sessionID, error: safeError(error) });
        }

        let content;
        let source = "model";
        try {
          const generated = await context.session.generate({
            sessionID,
            prompt: HANDOFF_GENERATION_PROMPT,
          });
          content = stripCodeFence(generated?.text);
          if (!content) throw new Error("empty handoff text");
        } catch (error) {
          source = "fallback";
          content = fallbackHandoff({
            sessionID,
            title: oldTitle,
            providerID: model.providerID,
            modelID: model.id,
            totalTokens,
            limit: limit.value,
            ratio,
          });
          log("WARN", "handoff_generate_fallback", { sessionID, error: safeError(error) });
        }

        const handoffPath = path.join(targetDir, "HANDOFF.md");
        let handoffWritten = false;
        try {
          await mkdir(targetDir, { recursive: true });
          await writeFile(handoffPath, content.slice(0, 200_000), "utf8");
          handoffWritten = true;
          log("INFO", "handoff_written", {
            sessionID,
            path: handoffPath,
            source,
            bytes: Buffer.byteLength(content.slice(0, 200_000), "utf8"),
          });
        } catch (error) {
          log("ERROR", "handoff_write_failed", { sessionID, path: handoffPath, error: safeError(error) });
        }

        let newSessionID;
        try {
          const created = await context.session.create({
            title: `接棒：${String(oldTitle).replace(/^\[已交接\]\s*/, "")}`.slice(0, 120),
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
          await context.session.prompt({ sessionID: newSessionID, text: HANDOFF_PROMPT });
          log("INFO", "handoff_session_created", {
            sessionID,
            newSessionID,
            title: created?.title,
          });
        } catch (error) {
          log("ERROR", "handoff_session_failed", { sessionID, error: safeError(error) });
        }

        const notifyTarget = newSessionID || sessionID;
        const bodyParts = [];
        if (newSessionID) bodyParts.push(`已新建接棒会话「接棒：${oldTitle}」并发送固定句`);
        else bodyParts.push("新会话创建失败，请手动新建会话并发送固定句");
        bodyParts.push(handoffWritten ? "HANDOFF.md 已写入项目根目录" : "HANDOFF.md 写入失败，请检查日志");
        bodyParts.push(`旧会话已停止（上下文 ${Math.round(ratio * 100)}%）`);
        const baseTitle = String(oldTitle).replace(/^\[已交接\]\s*/, "");
        try {
          await context.session.update({ sessionID, title: `[已交接] ${baseTitle}`.slice(0, 120) });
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
            newSessionID: newSessionID || null,
            handoffWritten,
            handoffSource: source,
          });
        } catch (error) {
          log("WARN", "handoff_marker_update_failed", { sessionID, error: safeError(error) });
        }
        log("INFO", "handoff_complete", {
          sessionID,
          newSessionID: newSessionID || null,
          handoffWritten,
          handoffSource: source,
          notifyTarget,
        });
      }

      async function checkSession(sessionID) {
        if (busy.has(sessionID)) return;
        busy.add(sessionID);
        try {
          let messages;
          try {
            messages = await context.session.context({ sessionID });
          } catch (error) {
            log("WARN", "session_context_failed", { sessionID, error: safeError(error) });
            return;
          }
          const fill = latestContextFill(messages);
          if (!fill || fill.state !== "measured") return;
          const model = fill.message.model;
          if (!model?.providerID || !model?.id) return;
          if (excluded.has(String(model.providerID).toLowerCase())) return;

          const modelInfo = await getModelInfo(model.providerID, model.id);
          const baseURL = await getProviderBaseURL(model.providerID);
          const pirten = isPirtenProvider(model.providerID, baseURL, options);
          const limit = resolveLimit(modelInfo?.limit, pirten);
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
          if (ratio < options.threshold) return;

          if (pirten) {
            await triggerHandoff({
              sessionID,
              model,
              message: fill.message,
              totalTokens: fill.totalTokens,
              ratio,
              limit,
            });
          } else {
            await triggerCompact({ sessionID, model, ratio, limit });
          }
        } catch (error) {
          log("ERROR", "check_session_failed", { sessionID, error: safeError(error) });
        } finally {
          busy.delete(sessionID);
        }
      }

      const controller = new AbortController();
      const loop = (async () => {
        try {
          for await (const event of context.event.subscribe({ signal: controller.signal })) {
            if (!event || event.location?.directory !== directory) continue;
            if (event.type === "session.step.ended" || event.type === "session.step.failed") {
              const sessionID = event.data?.sessionID;
              if (sessionID) {
                void checkSession(sessionID).catch((error) => {
                  log("ERROR", "check_session_failed", { sessionID, error: safeError(error) });
                });
              }
            } else if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
              const sessionID = event.data?.sessionID;
              if (sessionID) {
                void clearPendingCompaction(sessionID, event.type).catch((error) => {
                  log("ERROR", "compact_reset_failed", { sessionID, error: safeError(error) });
                });
              }
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            log("ERROR", "event_loop_failed", { error: safeError(error) });
          }
        }
      })();

      log("INFO", "plugin_loaded", {
        directory,
        enabled: options.enabled,
        threshold: options.threshold,
        pirtenProviderIDs: options.pirtenProviderIDs,
        pirtenBaseURLs: options.pirtenBaseURLs,
        excludedProviderIDs: options.excludedProviderIDs,
        appVersion: context.app?.version,
      });

      return () => {
        controller.abort();
        void loop.catch(() => {});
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
  hasDeclaredLimit,
  resolveLimit,
  stripCodeFence,
  fallbackHandoff,
};
