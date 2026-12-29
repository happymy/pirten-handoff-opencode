// Local OpenAI-compatible mock used only for the pirten-handoff e2e tests.
import http from "node:http";

const port = Number(process.argv[2] || 65332);
const usageByModel = {
  "mock-pirten-high": [900, 5],
  "mock-pirten-low": [100, 5],
  "mock-pirten-inverse": [850, 5],
  "mock-pirten-nolimit": [179_995, 5],
  "mock-pirten-overflow": [100, 5],
  "mock-pirten-tool": [900, 5],
  "mock-other-high": [900, 5],
  "mock-other-low": [100, 5],
  "mock-other-nolimit": [100, 5],
};

function log(obj) {
  console.log(JSON.stringify({ mock: true, time: Date.now(), ...obj }));
}

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("\n");
    }
    return "";
  }
  return "";
}

function isHandoffRequest(body) {
  return /HANDOFF\.md/.test(lastUserText(body));
}

function isCompactionRequest(body) {
  return !isHandoffRequest(body) && /summarize the conversation above|Update the existing checkpoint/i.test(lastUserText(body));
}

function replyText(body) {
  if (isHandoffRequest(body)) {
    return "## 任务目标与验收口径\n\nMOCK-SUMMARY\n\n## 已完成改动\n\n- mock\n\n## 已验证状态\n\n- mock\n\n## 下一步立刻执行\n\n请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。\n\n## 关键约束与已排雷事项\n\n- mock";
  }
  if (isCompactionRequest(body)) {
    return [
      "## Objective",
      "- mock objective",
      "## Requirements",
      "- mock requirement",
      "## Decisions",
      "- (none)",
      "## Work State",
      "### Completed",
      "- (none)",
      "### Active",
      "- mock active goal",
      "### Blocked",
      "- (none)",
      "## Next Move",
      "1. mock next action",
      "## Relevant Files",
      "- (none)",
      "## Important Context",
      "- (none)",
    ].join("\n");
  }
  const system = JSON.stringify(body.messages.filter((m) => m.role === "system"));
  if (lastUserText(body) === "mock safety boundary") return system.includes("上下文已达 160K") ? "WARNED" : "NO WARNING";
  return `MOCK-OK rules=${system.match(/MOCK-HANDOFF-RULES/g)?.length ?? 0}`;
}

function isSummaryRequest(body) {
  return isHandoffRequest(body) || isCompactionRequest(body);
}

function usageFor(body) {
  if (isSummaryRequest(body)) return { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68 };
  if (lastUserText(body) === "mock warning boundary") return { prompt_tokens: 159995, completion_tokens: 5, total_tokens: 160000 };
  if (lastUserText(body) === "mock safety boundary") return { prompt_tokens: 199995, completion_tokens: 5, total_tokens: 200000 };
  const [prompt, completion] = usageByModel[body?.model] ?? [100, 5];
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    const ids = Object.keys(usageByModel);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model", created: 0, owned_by: "mock" })) }));
    return;
  }
  if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = JSON.parse(raw); } catch {}
  const usage = usageFor(body);
  log({ model: body.model, stream: !!body.stream, summary: isSummaryRequest(body), usage });

  if (lastUserText(body).includes("[pirten-handoff]") && body.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("mock fail peak"))) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "Mock peak failure" } }));
    return;
  }

  if (body.model === "mock-pirten-overflow" && !lastUserText(body).startsWith("请阅读项目根目录")) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "This session is approaching the context limit of 250K. Start a new session to continue. Completed turns will still count toward your pass rate." } }));
    return;
  }

  const text = replyText(body);
  const created = Math.floor(Date.now() / 1000);
  const lastRole = (body.messages ?? []).at(-1)?.role;

  // mock-pirten-tool: first turn returns a tool call so the session is still running when step.ended fires.
  if (body.model === "mock-pirten-tool" && lastRole !== "tool" && !isSummaryRequest(body) && body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created, model: body.model };
    const args = JSON.stringify({ command: "sleep 3", description: "sleep" });
    send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: "shell", arguments: args } }] }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    send({ ...base, choices: [], usage });
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-mock", object: "chat.completion", created, model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage,
    }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created, model: body.model };
  send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text.slice(0, Math.ceil(text.length / 2)) }, finish_reason: null }] });
  send({ ...base, choices: [{ index: 0, delta: { content: text.slice(Math.ceil(text.length / 2)) }, finish_reason: null }] });
  send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  send({ ...base, choices: [], usage });
  res.write("data: [DONE]\n\n");
  res.end();
});

server.listen(port, "127.0.0.1", () => log({ listening: port }));
