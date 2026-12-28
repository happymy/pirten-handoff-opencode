// End-to-end check against the local mock server started by start-test.ps1.
// Usage: node scripts/e2e.mjs [trigger|default]
//   trigger: test config options include pirtenProviderIDs:["pirten-mock"]
//   default: test config options are the plugin defaults (only real "pirten"/api.pirten.com)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2] || "trigger";
const testRoot = process.env.PIRTE_TEST_ROOT || path.join(process.env.TEMP || process.env.TMP || "/tmp", "opencode", "pirten-handoff-test");
const port = Number(process.env.PIRTE_TEST_PORT || 65333);
const work = path.join(testRoot, "work");
const outLogPath = path.join(testRoot, "logs", "server.out.log");
const HANDOFF_PROMPT = "请阅读项目根目录的 HANDOFF.md，核对当前代码与进度后继续未完成任务。";

function readLog() {
  try { return fs.readFileSync(outLogPath, "utf8"); } catch { return ""; }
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
async function waitIdle(sid, timeoutMs = 25000) {
  const t0 = Date.now();
  let msgs = [];
  while (Date.now() - t0 < timeoutMs) {
    await sleep(400);
    msgs = (await api(`/api/session/${sid}/context`)).data || [];
    const last = msgs.at(-1);
    if (last?.type === "idle") return msgs;
    if (last?.type === "compaction" && last.status === "completed" && msgs.at(-1)?.type !== "compaction") return msgs;
  }
  return msgs;
}
async function waitForLog(mark, predicate, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const logs = pluginLogsSince(mark);
    if (logs.some(predicate)) return logs;
    await sleep(300);
  }
  return pluginLogsSince(mark);
}

let failures = 0;
function assert(cond, message, detail) {
  if (cond) {
    console.log(`  ok   ${message}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${message}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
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

async function followUp(sid, text) {
  await api(`/api/session/${sid}/prompt`, { method: "POST", body: JSON.stringify({ text }) });
  await waitIdle(sid);
}

async function sessionInfo(sid) {
  return (await api(`/api/session/${sid}`)).data || {};
}

async function runTriggerMode() {
  const initialSessions = await listSessions();
  const handoffPath = path.join(work, "HANDOFF.md");
  if (fs.existsSync(handoffPath)) fs.rmSync(handoffPath);

  // 1. pirten below threshold: no trigger
  {
    console.log("case pirten low (no trigger)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-low", text: "low case", title: "case low" });
    await sleep(1200);
    const logs = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid);
    const after = await listSessions();
    const handoffs = after.filter((s) => /^接棒：/.test(s.title || "") && !initialSessions.some((x) => x.id === s.id));
    assert(logs.length === 0, "no plugin action for below-threshold session", logs);
    assert(handoffs.length === 0, "no handoff session created", handoffs.map((s) => s.title));
  }

  // 2. pirten no declared limit: default 250K triggers handoff
  let nolimitSid;
  {
    console.log("case pirten nolimit (250K default -> handoff)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-nolimit", text: "nolimit case", title: "case pirten nolimit" });
    nolimitSid = sid;
    const logs = await waitForLog(mark, (l) => l.message === "handoff_complete" && l.context?.sessionID === sid);
    const mine = logs.filter((l) => l.context?.sessionID === sid);
    const triggered = mine.find((l) => l.message === "handoff_triggered");
    const complete = mine.find((l) => l.message === "handoff_complete");
    assert(triggered && triggered.context.limit === 250000 && triggered.context.limitSource === "pirten-default", "limit=250000 source=pirten-default", triggered);
    assert(!!complete && complete.context.handoffWritten === true && complete.context.handoffSource === "model", "handoff written from model", complete);
    const info = await sessionInfo(sid);
    assert(info.title === "[已交接] case pirten nolimit", "old session marked [已交接]", info.title);
    const handoff = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, "utf8") : "";
    assert(handoff.includes("## 任务目标与验收口径") && handoff.includes("MOCK-SUMMARY"), "HANDOFF.md written with model content");
    const newId = complete?.context?.newSessionID;
    assert(typeof newId === "string" && newId.startsWith("ses_"), "new session id returned", newId);
    const newInfo = await sessionInfo(newId);
    assert(newInfo.title === "接棒：case pirten nolimit", "new session title 接棒：<old title>", newInfo.title);
    const newCtx = (await api(`/api/session/${newId}/context`)).data || [];
    const userMsg = newCtx.find((m) => m.type === "user");
    assert(userMsg?.text === HANDOFF_PROMPT || userMsg?.payload?.text === HANDOFF_PROMPT, "new session got fixed HANDOFF prompt", userMsg);
    const oldCtx = (await api(`/api/session/${sid}/context`)).data || [];
    assert(oldCtx.filter((m) => m.type === "assistant").length === 1, "old session did not resume after handoff", oldCtx.map((m) => m.type));
    await sleep(1000);
    await followUp(sid, "after handoff prompt");
    const followLogs = pluginLogsSince(mark).filter((l) => l.context?.sessionID === sid && l.message === "handoff_triggered");
    assert(followLogs.length === 1, "handoff triggers only once per session", followLogs.length);
  }

  // 3. pirten input > context: cap at context
  {
    console.log("case pirten inverse (input>context)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-inverse", text: "inverse case", title: "case pirten inverse" });
    const logs = await waitForLog(mark, (l) => l.message === "handoff_complete" && l.context?.sessionID === sid);
    const triggered = logs.find((l) => l.message === "handoff_triggered" && l.context?.sessionID === sid);
    assert(triggered && triggered.context.limit === 1000 && triggered.context.limitSource === "context" && triggered.context.ratio === 0.855, "limit capped to context=1000", triggered);
  }

  // 4. pirten input limit: triggers handoff, old session interrupted while running tool
  {
    console.log("case pirten tool (running session interrupted)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "pirten-mock", modelID: "mock-pirten-tool", text: "run a tool", title: "case pirten tool" });
    const logs = await waitForLog(mark, (l) => l.message === "handoff_complete" && l.context?.sessionID === sid);
    const mine = logs.filter((l) => l.context?.sessionID === sid);
    const interrupted = mine.find((l) => l.message === "old_session_interrupted");
    assert(interrupted && interrupted.context.interrupted === true, "session.interrupt reported interrupted=true", interrupted);
    assert(!!mine.find((l) => l.message === "handoff_complete"), "handoff completed", mine.map((l) => l.message));
    const info = await sessionInfo(sid);
    assert(info.outcome === "interrupted", "old session outcome=interrupted", info.outcome);
  }

  // 5. other provider low: no trigger
  {
    console.log("case other low (no trigger)");
    const mark = readLog().length;
    const { sid } = await createCase({ providerID: "other-mock", modelID: "mock-other-low", text: "other low", title: "case other low" });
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
  assert(loaded && JSON.stringify(loaded.context.pirtenBaseURLs) === JSON.stringify(["https://api.pirten.com"]), "pirtenBaseURLs is default", loaded?.context);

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

await sleep(500);
if (mode === "default") await runDefaultMode();
else await runTriggerMode();

if (failures > 0) {
  console.log(`\nFAILED: ${failures} assertion(s)`);
  process.exit(1);
}
console.log("\nALL E2E CHECKS PASSED");
