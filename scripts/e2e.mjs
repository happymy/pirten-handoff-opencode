// End-to-end check against the local mock server started by start-test.mjs.
// Usage: node scripts/e2e.mjs [trigger|default|restart]
//   trigger: test config options include pirtenProviderIDs:["pirten-mock"]
//   default: test config options are the plugin defaults (only real "pirten"/api.pirten.com)
//   restart: after trigger, stop without --clean and start again with the same test root
import fs from "node:fs";
import path from "node:path";

const mode = process.argv[2] || "trigger";
const testRoot = process.env.PIRTE_TEST_ROOT || path.join(process.env.TEMP || process.env.TMP || "/tmp", "opencode", "pirten-handoff-test");
const port = Number(process.env.PIRTE_TEST_PORT || 65333);
const work = path.join(testRoot, "work");
const outLogPath = path.join(testRoot, "logs", "server.out.log");
const errLogPath = path.join(testRoot, "logs", "server.err.log");
const HANDOFF_PROMPT = "请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。";

function readLog(file = outLogPath) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}
function password() {
  const m = readLog().match(/server password (\S+)/);
  if (!m) throw new Error("server password not found in server.out.log");
  return m[1];
}
const auth = () => "Basic " + Buffer.from(`opencode:${password()}`).toString("base64");
async function api(p, init = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    ...init,
    headers: { authorization: auth(), "content-type": "application/json", ...(init.headers || {}) },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`${p} ${res.status}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : undefined;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function parsePluginLines(text) {
  return text.split(/\r?\n/)
    .filter((l) => l.includes('"service":"pirten-handoff"'))
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}
function pluginLogsSince(mark) {
  return parsePluginLines(readLog().slice(mark));
}
async function listSessions() {
  const res = await api(`/api/session?directory=${encodeURIComponent(work)}&limit=100`);
  return res.data || [];
}
async function waitIdle(sid, timeoutMs = 25000, minimumAssistants = 0) {
  const t0 = Date.now();
  let msgs = [];
  while (Date.now() - t0 < timeoutMs) {
    await sleep(400);
    msgs = (await api(`/api/session/${sid}/context`)).data || [];
    const last = msgs.at(-1);
    if (last?.type === "idle" && msgs.filter((message) => message.type === "assistant").length >= minimumAssistants) return msgs;
    if (last?.type === "compaction" && last.status === "completed" && msgs.at(-1)?.type !== "compaction") return msgs;
  }
  return msgs;
}
async function waitForLog(mark, predicate, timeoutMs = 15000, file = outLogPath) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const logs = parsePluginLines(readLog(file).slice(mark));
    if (logs.some(predicate)) return logs;
    await sleep(300);
  }
  return parsePluginLines(readLog(file).slice(mark));
}

function assert(cond, message, detail) {
  if (cond) {
    console.log(`  ok   ${message}`);
  } else {
    console.log(`  FAIL ${message}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
    process.exit(1);
  }
}

async function createCase({ providerID, modelID, text, title }) {
  const created = await api("/api/session", {
    method: "POST",
    body: JSON.stringify({ title, model: { providerID, id: modelID }, location: { directory: work } }),
  });
  const sid = created.data.id;
  await api(`/api/session/${sid}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
  const msgs = await waitIdle(sid);
  return { sid, msgs };
}

function lastReply(messages) {
  return messages.filter((m) => m.type === "assistant").at(-1)?.content.find((p) => p.type === "text")?.text;
}

async function followUp(sid, text) {
  const before = (await api(`/api/session/${sid}/context`)).data || [];
  const minimumAssistants = before.filter((message) => message.type === "assistant").length + 1;
  await api(`/api/session/${sid}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
  return waitIdle(sid, 25000, minimumAssistants);
}
async function sessionInfo(sid) {
  return (await api(`/api/session/${sid}`)).data || {};
}

async function pendingNotices(sid) {
  const { data } = await api(`/api/session/${sid}/inbox`);
  return data.filter((item) => item.type === "user" && item.payload.metadata?.source === "pirten-handoff");
}
function messageMetadata(message) {
  return message?.metadata || message?.payload?.metadata || {};
}
function lastUserClock(messages) {
  const plugin = new Set(["pirten-handoff", "pirten-handoff-trigger", "pirten-handoff-warmup"]);
  const isPluginText = (text) => {
    const raw = typeof text === "string" ? text.trim() : "";
    return !raw || raw === HANDOFF_PROMPT || raw.startsWith("[pirten-handoff]");
  };
  const user = (messages || [])
    .filter((m) => m.type === "user" && !plugin.has(messageMetadata(m).source) && !isPluginText(m.text))
    .at(-1);
  const created = user?.time?.created;
  if (!Number.isFinite(created)) return undefined;
  const date = new Date(created);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
function isHandedOffTitle(title, task, clock) {
  const escaped = task.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const time = clock ? `\\[${clock}\\] ` : "\\[\\d{2}:\\d{2}\\] ";
  return new RegExp(`^\\[已交接\\] ${time}\\[助手 \\d+\\/100 · 提问 \\d+\\/2 · [^\\]]+\\] ${escaped}$`).test(title || "");
}

async function runTriggerMode() {
  const initialSessions = await listSessions();
  const handoffPath = path.join(work, "HANDOFF.md");
  if (fs.existsSync(handoffPath)) fs.rmSync(handoffPath);

  {
    console.log("case pirten 250K server rejection, no usage");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-overflow", text: "incomplete task", title: "recover mock task" });
    const logs = await waitForLog(mark, (l) => l.message === "handoff_deferred" && l.context?.sessionID === sid, 5000);
    const mine = logs.filter((l) => l.context?.sessionID === sid);
    assert(mine.some((l) => l.message === "handoff_triggered" && l.context.reason === "context_limit"), "250K rejection triggers without usage", mine.map((l) => l.message));
    const done = mine.find((l) => l.message === "handoff_deferred");
    assert(done?.context.handoffSource === "fallback", "local recovery only for an unqualified rejected session");
    assert(!mine.some((l) => l.message === "old_session_interrupted"), "a rejected session below 15/2 is never interrupted");
    const content = fs.readFileSync(handoffPath, "utf8");
    assert(content.includes("recover mock task") && content.includes("上下文上限"), "recovery includes the task and failure reason");
    assert(!(await listSessions()).some((s) => s.title === "接棒：recover mock task"), "250K error cannot bypass minima");
    assert((await sessionInfo(sid)).title.startsWith("[待交接"), "deferred status visible without push notifications");
    const notices = await pendingNotices(sid);
    assert(notices.length === 0, "context rejection stores recovery without starting a plugin prompt");
  }

  {
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-low", text: "untitled task" });
    assert((await sessionInfo(sid)).title === "[助手 1/100 · 提问 1/2 · 105] 未命名会话", "untitled session shows metrics without prompt text");
  }

  // 1. pirten below threshold: no trigger
  {
    console.log("case pirten low (no trigger)");
    const mark = readLog().length;
    const { sid, msgs } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-low", text: "low case", title: "case low" });
    assert(lastReply(msgs) === "MOCK-OK rules=1", "first model request includes the skill exactly once", lastReply(msgs));
    assert((await sessionInfo(sid)).title === "[助手 1/100 · 提问 1/2 · 105] case low", "first reply shows session metrics");
    assert(lastReply(await followUp(sid, "follow up")) === "MOCK-OK rules=1", "later requests still include the skill once");
    assert((await sessionInfo(sid)).title === "[助手 2/100 · 提问 2/2 · 105] case low", "title updates once and retains the original text");
    await sleep(1200);
    const logs = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid);
    const after = await listSessions();
    const handoffs = after.filter((s) => s.title === "接棒：case low" && !initialSessions.some((x) => x.id === s.id));
    assert(logs.length === 0, "no plugin action for below-threshold session", logs);
    assert(handoffs.length === 0, "no handoff session created", handoffs.map((s) => s.title));

    console.log("case pirten 79 successful replies at low usage");
    for (let n = 3; n <= 78; n++) await followUp(sid, `step ${n}`);
    await waitForLog(mark, (l) => l.context?.sessionID === sid && l.message === "handoff_snapshot", 5000);
    const before = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid);
    assert(before.filter((l) => l.message === "handoff_snapshot").length === 1, "78 turns save one snapshot");
    assert((await sessionInfo(sid)).title === "[助手 78/100 · 提问 78/2 · 105] case low", "78 replies keep the original session active");
    assert(!before.some((l) => l.message === "old_session_interrupted"), "no early interruption");
    await followUp(sid, "step 79");
    const completed = await waitForLog(mark, (l) => l.context?.sessionID === sid && l.message === "handoff_complete");
    const mine = completed.filter((l) => l.context?.sessionID === sid);
    assert(mine.some((l) => l.message === "handoff_triggered" && l.context.reason === "assistants" && l.context.assistants === 79), "79 replies trigger handoff without context pressure");
    assert(mine.filter((l) => l.message === "handoff_written").length === 2, "the handoff refreshes the earlier snapshot");
    const lowCtx = (await api(`/api/session/${sid}/context`)).data || [];
    const lowClock = lastUserClock(lowCtx);
    const lowTitle = (await sessionInfo(sid)).title;
    assert(lowClock && isHandedOffTitle(lowTitle, "case low", lowClock), "old session marked with user message time and metrics after reply 79", lowTitle);
    const next = (await listSessions()).filter((s) => s.title.endsWith("接棒：case low"));
    assert(next.length === 1, "exactly one continuation after reply 79");
    const history = await waitIdle(next[0].id, 5000, 1);
    assert(history.some((m) => m.type === "user" && m.text === HANDOFF_PROMPT) && lastReply(history)?.includes("MOCK-SUMMARY"), "continuation receives and answers the handoff prompt");
  }

  {
    console.log("case pirten 160K warning and 200K local-only recovery");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-nolimit", text: "mock warning boundary", title: "budget" });
    assert((await sessionInfo(sid)).title.includes("· 160K]"), "160K usage displayed");
    const msgs = await followUp(sid, "mock safety boundary");
    const boundaryReply = msgs.some((message) => message.type === "assistant" && message.content?.some((part) => part.type === "text" && part.text === "WARNED")) ? "WARNED" : undefined;
    assert(boundaryReply === "WARNED", "next request carries short-context warning", {
      reply: boundaryReply,
      assistants: msgs.filter((message) => message.type === "assistant").length,
      tail: msgs.at(-1)?.type,
    });
    const completed = await waitForLog(mark, (l) => l.context?.sessionID === sid && l.message === "handoff_complete", 15000);
    const mine = completed.filter((l) => l.context?.sessionID === sid);
    assert(mine.some((l) => l.message === "handoff_triggered" && l.context.reason === "tokens" && l.context.tokens === 200000), "200K triggers local-only handoff directly");
    assert(mine.some((l) => l.message === "handoff_written" && l.context.source === "fallback"), "200K uses local recovery without requesting a summary");
    assert(mine.some((l) => l.message === "handoff_complete" && l.context.handoffSource === "fallback"), "200K recovery completes immediately");
    assert(mine.some((l) => l.message === "handoff_session_created"), "200K recovery creates the handoff session");
    assert(!mine.some((l) => l.message === "handoff_trigger_queued" || l.message === "handoff_warmup_queued"), "200K direct switch sends no automatic prompts", mine.map((l) => l.message));
    assert(isHandedOffTitle((await sessionInfo(sid)).title, "budget"), "200K old session is marked handed off with time and metrics");
    assert(!(await pendingNotices(sid)).length, "automatic trigger does not create a legacy notice");
  }

  // 2. pirten no declared limit: default 250K peaks at 180K and hands off after the model reply
  let nolimitSid;
  {
    console.log("case pirten nolimit (180K of 250K -> peak prompt, then handoff after the model reply)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-nolimit", text: "nolimit case", title: "case pirten nolimit" });
    nolimitSid = sid;
    const primary = await waitForLog(mark, (l) => l.message === "handoff_priming" && l.context?.sessionID === sid, 8000);
    const primed = primary.filter((l) => l.context?.sessionID === sid);
    assert(primed.some((l) => l.message === "handoff_trigger_queued"), "peak prompt queued once at 180K with one question", primed.map((l) => l.message));
    const logs = await waitForLog(mark, (l) => l.message === "handoff_complete" && l.context?.sessionID === sid, 15000);
    const mine = logs.filter((l) => l.context?.sessionID === sid);
    const triggered = mine.filter((l) => l.message === "handoff_triggered").at(-1);
    const complete = mine.find((l) => l.message === "handoff_complete");
    assert(mine.filter((l) => l.message === "old_session_interrupted").length === 1, "only the qualified handoff interrupts the original session");
    assert(triggered?.context.reason === "tokens" && triggered.context.tokens === 180000, "absolute token trigger at 180K");
    assert(triggered && triggered.context.limit === 250000 && triggered.context.limitSource === "pirten-default", "limit=250000 source=pirten-default", triggered);
    assert(!!complete && complete.context.handoffWritten === true && complete.context.handoffSource === "fallback", "reply without a new HANDOFF.md writes local recovery", complete);
    const info = await sessionInfo(sid);
    assert(isHandedOffTitle(info.title, "case pirten nolimit"), "old session marked [已交接] with time and metrics", info.title);
    const handoff = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, "utf8") : "";
    assert(handoff.includes("## 任务目标与验收口径") && handoff.includes("本地恢复记录"), "HANDOFF.md written with local recovery content");
    const newId = complete?.context?.newSessionID;
    assert(typeof newId === "string" && newId.startsWith("ses_"), "new session id returned", newId);
    const newInfo = await sessionInfo(newId);
    assert(newInfo.title.endsWith("接棒：case pirten nolimit"), "new session title keeps only the original task title", newInfo.title);
    const newCtx = (await api(`/api/session/${newId}/context`)).data || [];
    const userMsg = newCtx.find((m) => m.type === "user");
    assert(userMsg?.text === HANDOFF_PROMPT || userMsg?.payload?.text === HANDOFF_PROMPT, "new session got fixed HANDOFF prompt", userMsg);
    const oldCtx = (await api(`/api/session/${sid}/context`)).data || [];
    const peakClock = lastUserClock(oldCtx);
    assert(peakClock && isHandedOffTitle(info.title, "case pirten nolimit", peakClock), "handed-off title uses the real user message time, not the plugin prompt", info.title);
    assert(oldCtx.filter((m) => m.type === "user" && messageMetadata(m).source === "pirten-handoff-trigger").length === 1, "peak trigger sent once and not counted as a user question");
    assert(oldCtx.filter((m) => m.type === "user" && messageMetadata(m).source === "pirten-handoff-warmup").length === 0, "no automatic warmups after the peak instruction");
    assert(oldCtx.filter((m) => m.type === "assistant").length === 2, "switches after the model replies to the peak instruction");
    const createdSessions = (await listSessions()).filter((s) => s.title.endsWith("接棒：case pirten nolimit"));
    assert(createdSessions.length === 1, "only one handoff session is created", createdSessions.map((s) => s.id));
  }

  {
    console.log("case pirten peak delivered but execution failed");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-nolimit", text: "mock fail peak", title: "peak failure" });
    const history = await waitIdle(sid, 15000, 2);
    assert(history.at(-1)?.outcome === "failed", "peak execution actually failed");
    assert(history.filter((m) => messageMetadata(m).source === "pirten-handoff-trigger").length === 1, "peak delivered only once");
    const completed = await waitForLog(mark, (l) => l.context?.sessionID === sid && l.message === "handoff_complete", 20000);
    const logs = completed.filter((l) => l.context?.sessionID === sid);
    assert(logs.some((l) => l.message === "handoff_complete" && l.context.handoffSource === "fallback"), "failed peak reply falls back to handoff after the timeout", logs.map((l) => l.message));
    assert(logs.some((l) => l.message === "handoff_session_created"), "failed peak reply still creates the handoff session");
    assert(!logs.some((l) => l.message === "handoff_warmup_queued"), "failure sends no warmup prompts");
    assert(isHandedOffTitle((await sessionInfo(sid)).title, "peak failure"), "failed peak session is marked handed off with time and metrics");
    assert(fs.readFileSync(handoffPath, "utf8").includes("本地恢复记录"), "failed peak handoff writes local recovery");
  }

  // 3. pirten input > context: cap at context
  {
    console.log("case pirten inverse (input>context)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-inverse", text: "inverse case", title: "case pirten inverse" });
    const logs = await waitForLog(mark, (l) => l.context?.sessionID === sid && l.message === "handoff_complete", 15000);
    const mine = logs.filter((l) => l.context?.sessionID === sid);
    const triggered = mine.find((l) => l.message === "handoff_triggered");
    assert(triggered && triggered.context.limit === 1000 && triggered.context.limitSource === "context" && triggered.context.ratio === 0.855, "limit capped to context=1000", triggered);
    assert(mine.some((l) => l.message === "handoff_complete" && l.context.handoffSource === "fallback"), "inverse peak handoff completes with local recovery");
  }

  // 4. Finish the active tool before the peak prompt.
  {
    console.log("case pirten tool (finish active tool before peak prompt)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-tool", text: "run a tool", title: "case pirten tool" });
    const logs = await waitForLog(mark, (l) => l.message === "handoff_trigger_queued" && l.context?.sessionID === sid, 30000);
    const mine = logs.filter((l) => l.context?.sessionID === sid);
    const { data } = await api(`/api/session/${sid}/context`);
    const tool = data.find((m) => m.type === "assistant")?.content.find((p) => p.type === "tool");
    assert(tool?.state.status === "completed", "active tool completed before the peak prompt", tool?.state.status);
    assert(data.some((message) => message.type === "assistant" && message.content?.some((part) => part.type === "text" && part.text === "MOCK-OK rules=1")), "unqualified session continues through the model reply after its tool");
    assert(mine.some((l) => l.message === "handoff_trigger_queued"), "tool completion leads to the peak prompt", mine.map((l) => l.message));
    const completed = await waitForLog(mark, (l) => l.context?.sessionID === sid && l.message === "handoff_complete", 30000);
    const after = completed.filter((l) => l.context?.sessionID === sid);
    assert(after.some((l) => l.message === "handoff_complete" && l.context.handoffSource === "fallback"), "tool session hands off after replying to the peak prompt", after.map((l) => l.message));
    assert(!after.some((l) => l.message === "handoff_warmup_queued"), "no warmup prompts are sent");
  }

  // A failed write must not send a continuation prompt for a stale file.
  {
    console.log("case pirten blocked handoff path");
    fs.rmSync(handoffPath);
    fs.mkdirSync(handoffPath);
    const mark = readLog().length;
    const errMark = readLog(errLogPath).length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-high", text: "write failure", title: "case blocked" });
    const mine = (await waitForLog(errMark, (l) => l.message === "handoff_write_failed" && l.context?.sessionID === sid, 5000, errLogPath)).filter((l) => l.context?.sessionID === sid);
    assert(mine.some((l) => l.message === "handoff_write_failed"), "write failure detected");
    const blockedTitle = (await sessionInfo(sid)).title;
    assert(blockedTitle.includes("case blocked") && !blockedTitle.startsWith("[已交接]"), "failed handoff keeps task title without marking handoff", blockedTitle);
    assert(!(await listSessions()).some((s) => s.title.endsWith("接棒：case blocked")), "no continuation before a successful write");
    fs.rmdirSync(handoffPath);
    await followUp(sid, "retry write");
    const retry = (await waitForLog(mark, (l) => l.message === "handoff_complete" && l.context?.sessionID === sid, 15000))
      .filter((l) => l.context?.sessionID === sid);
    assert(retry.some((l) => l.message === "handoff_written" && l.context.source === "fallback"), "checkpoint retries after write failure");
    assert(isHandedOffTitle((await sessionInfo(sid)).title, "case blocked"), "failed write retry completes the handoff with time and metrics");
    assert((await listSessions()).some((s) => s.title.endsWith("接棒：case blocked")), "retry creates the continuation session");
  }

  {
    console.log("case eligible handoff write failure and retry");
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-low", text: "prepare", title: "qualified" });
    for (let n = 2; n < 15; n++) await followUp(sid, `prepare ${n}`);
    fs.rmSync(handoffPath);
    fs.mkdirSync(handoffPath);
    const mark = readLog().length;
    await followUp(sid, "mock safety boundary");
    const pending = (await sessionInfo(sid)).title;
    assert(pending === "[待交接 · 助手 15/100 · 提问 15/2 · 200K] qualified", "qualified write failure restores pending title", pending);
    assert(!(await listSessions()).some((s) => s.title.endsWith("接棒：qualified")), "no continuation for a blocked path");
    fs.rmdirSync(handoffPath);
    await followUp(sid, "low usage retry");
    const logs = await waitForLog(mark, (l) => l.message === "handoff_complete" && l.context?.sessionID === sid);
    assert(logs.filter((l) => l.message === "old_session_interrupted" && l.context?.sessionID === sid).length === 2, "one interrupt per distinct attempt");
    assert(isHandedOffTitle((await sessionInfo(sid)).title, "qualified"), "pending switch survives a low-usage reply and marks with time and metrics");
    assert((await listSessions()).filter((s) => s.title.endsWith("接棒：qualified")).length === 1, "exactly one continuation after retry");
  }

  // 5. other provider low: no trigger
  {
    console.log("case other low (no trigger)");
    const mark = readLog().length;
    const { sid, msgs } = await createCase({ providerID: "other-mock", modelID: "mock-other-low", text: "other low", title: "case other low" });
    assert(lastReply(msgs) === "MOCK-OK rules=0", "other provider does not receive the skill", lastReply(msgs));
    await sleep(1200);
    const logs = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid);
    assert(logs.length === 0, "no plugin action for below-threshold other provider", logs);
    const info = await sessionInfo(sid);
    assert(info.title === "case other low", "title unchanged", info.title);
  }

  // 6. other provider without limit: skip + log
  {
    console.log("case other nolimit (skip + log)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "other-mock", modelID: "mock-other-nolimit", text: "other nolimit", title: "case other nolimit" });
    await sleep(1200);
    const logs = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid);
    const skip = logs.find((l) => l.message === "skip_no_limit");
    assert(!!skip && skip.context.providerID === "other-mock" && skip.context.modelID === "mock-other-nolimit", "skip_no_limit logged", logs);
    assert(!logs.some((l) => l.message === "compact_triggered" || l.message === "handoff_triggered"), "no compaction/handoff triggered", logs);
  }

  // 7. other provider high: one manual compaction, reset after completion, can trigger again
  {
    console.log("case other high (one compaction then reset)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "other-mock", modelID: "mock-other-high", text: "other high", title: "case other high" });
    let logs = await waitForLog(mark, (l) => l.message === "compact_reset" && l.context?.sessionID === sid);
    let mine = logs.filter((l) => l.context?.sessionID === sid);
    let triggered = mine.filter((l) => l.message === "compact_triggered");
    let reset = mine.find((l) => l.message === "compact_reset");
    assert(triggered.length === 1 && triggered[0].context.limit === 1000 && triggered[0].context.limitSource === "input", "compact_triggered once with limit 1000", triggered);
    assert(reset && reset.context.reason === "session.compaction.ended", "pending marker cleared on compaction.ended", reset);
    const ctx1 = (await api(`/api/session/${sid}/context`)).data || [];
    assert(ctx1.some((m) => m.type === "compaction" && m.status === "completed"), "compaction completed message present");
    await sleep(800);
    await followUp(sid, "next turn please");
    logs = await waitForLog(mark, (l) => l.message === "compact_reset" && l.context?.sessionID === sid && l.context?.triggeredAt !== reset?.context?.triggeredAt);
    mine = logs.filter((l) => l.context?.sessionID === sid);
    triggered = mine.filter((l) => l.message === "compact_triggered");
    assert(triggered.length === 2, "compaction can trigger again after reset", triggered.length);
  }
}

async function runDefaultMode() {
  console.log("mode default options (mock alias must not be treated as pirten)");
  const mark = readLog().length;
  const loaded = pluginLogsSince(0).find((l) => l.message === "plugin_loaded");
  assert(!!loaded, "plugin_loaded logged");
  assert(loaded && JSON.stringify(loaded.context.pirtenProviderIDs) === JSON.stringify(["pirten"]), "pirtenProviderIDs is default [pirten]", loaded?.context);
  assert(!("pirtenBaseURLs" in loaded.context), "provider URLs are excluded from logs");

  const before = await listSessions();
  const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-high", text: "default options case", title: "case default options" });
  await sleep(1500);
  const logs = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid);
  const after = await listSessions();
  const created = after.filter((s) => s.id !== sid && !before.some((x) => x.id === s.id));
  const info = await sessionInfo(sid);
  assert(!logs.some((l) => l.message === "handoff_triggered"), "no pirten handoff for pirten-mock under default options", logs);
  assert(logs.some((l) => l.message === "compact_triggered"), "explicit-limit mock is handled as a normal provider (manual compaction)", logs.map((l) => l.message));
  assert(logs.some((l) => l.message === "compact_reset"), "compaction marker reset", logs.map((l) => l.message));
  assert(created.length === 0, "no handoff session created", created.map((s) => s.title));
  assert(info.title === "case default options", "title unchanged", info.title);
}

async function runRestartMode() {
  const sessions = await listSessions();
  const original = sessions.filter((s) => isHandedOffTitle(s.title, "case low"));
  const continuations = sessions.filter((s) => s.title.endsWith("接棒：case low"));
  assert(original.length === 1 && continuations.length === 1, "restart restored the original pair");
  const sid = original[0].id;
  const mark = readLog().length;
  const history = await followUp(sid, "verify terminal state");
  assert(lastReply(history) === "MOCK-OK rules=1", "restarted server processed a new reply on the original");
  assert(!pluginLogsSince(mark).some((l) => l.context?.sessionID === sid && l.message === "handoff_triggered"), "terminal marker prevents re-trigger after restart");
  assert(isHandedOffTitle((await sessionInfo(sid)).title, "case low"), "terminal title with time and metrics survives restart");
  const after = (await listSessions()).filter((s) => s.title.endsWith("接棒：case low"));
  assert(after.length === 1 && after[0].id === continuations[0].id, "restart keeps the same single continuation");

  const failedPeak = sessions.filter((s) => isHandedOffTitle(s.title, "peak failure"));
  const failedContinuations = sessions.filter((s) => s.title.endsWith("接棒：peak failure"));
  assert(failedPeak.length === 1 && failedContinuations.length === 1, "restart retains the failed-peak handoff pair");
  const failedSid = failedPeak[0].id;
  const failedHistory = await followUp(failedSid, "verify terminal handoff");
  assert(lastReply(failedHistory) === "MOCK-OK rules=1", "restarted server processed a new reply on the failed-peak original");
  assert(!pluginLogsSince(mark).some((l) => l.context?.sessionID === failedSid && l.message === "handoff_triggered"), "terminal marker prevents re-triggering the failed-peak original");
  assert(isHandedOffTitle((await sessionInfo(failedSid)).title, "peak failure"), "failed-peak title with time and metrics survives restart");
  const failedAfter = (await listSessions()).filter((s) => s.title.endsWith("接棒：peak failure"));
  assert(failedAfter.length === 1 && failedAfter[0].id === failedContinuations[0].id, "restart keeps the same failed-peak continuation");
}

await sleep(500);
if (mode === "default") await runDefaultMode();
else if (mode === "restart") await runRestartMode();
else await runTriggerMode();

console.log("\nALL E2E CHECKS PASSED");
