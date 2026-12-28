// Starts an isolated OpenCode server + two local OpenAI-compatible mocks for pirten-handoff tests.
// Usage: node scripts/start-test.mjs [--default-options] [--test-root <dir>] [--server-port N] [--mock-a N] [--mock-b N]
// Never touches the real pirten provider: all providers in the generated config point at 127.0.0.1 mocks.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const defaultOptions = args.includes("--default-options");
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(scriptDir);
const testRoot = path.resolve(argValue("--test-root", process.env.PIRTE_TEST_ROOT || path.join(os.tmpdir(), "opencode", "pirten-handoff-test")));
const serverPort = Number(argValue("--server-port", process.env.PIRTE_TEST_PORT || 65333));
const mockA = Number(argValue("--mock-a", 65332));
const mockB = Number(argValue("--mock-b", 65334));
const exe = "C:\\Users\\GAME\\AppData\\Local\\Programs\\@openchamberelectron\\OpenCode.exe";
const serve = "C:\\Users\\GAME\\AppData\\Local\\Programs\\@openchamberelectron\\resources\\opencode-server\\serve.mjs";
if (!fs.existsSync(exe) || !fs.existsSync(serve)) {
  console.error("OpenCode binary not found under @openchamberelectron\\resources\\opencode-server");
  process.exit(1);
}

const dirs = {
  skill: path.join(testRoot, ".agents", "skills", "session-handoff"),
  logs: path.join(testRoot, "logs"),
  work: path.join(testRoot, "work"),
  xdgConfig: path.join(testRoot, "xdg-config"),
  xdgData: path.join(testRoot, "xdg-data"),
  xdgCache: path.join(testRoot, "xdg-cache"),
  xdgState: path.join(testRoot, "xdg-state"),
};
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });

const pluginOptions = defaultOptions
  ? { enabled: true, threshold: 0.8, pirtenProviderIDs: ["pirten"], pirtenBaseURLs: ["https://api.pirten.com"], excludedProviderIDs: [] }
  : { enabled: true, threshold: 0.8, pirtenProviderIDs: ["pirten-mock"] };

const model = (name, limit) => (limit ? { name, limit } : { name });
const config = {
  $schema: "https://opencode.ai/config.json",
  compaction: { auto: false },
  model: { providerID: "pirten-mock", model: "mock-pirten-high" },
  providers: {
    "pirten-mock": {
      name: "pirten-mock",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${mockA}/v1`, apiKey: "mock-key" },
      models: {
        "mock-pirten-high": model("Mock Pirten High", { input: 1000, context: 2000, output: 500 }),
        "mock-pirten-low": model("Mock Pirten Low", { input: 1000, context: 2000, output: 500 }),
        "mock-pirten-nolimit": model("Mock Pirten NoLimit"),
        "mock-pirten-overflow": model("Mock Pirten Overflow"),
        "mock-pirten-inverse": model("Mock Pirten Input>Context", { input: 2000, context: 1000, output: 500 }),
        "mock-pirten-tool": model("Mock Pirten Tool", { input: 1000, context: 2000, output: 500 }),
      },
    },
    "other-mock": {
      name: "other-mock",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${mockB}/v1`, apiKey: "mock-key" },
      models: {
        "mock-other-high": model("Mock Other High", { input: 1000, context: 2000, output: 500 }),
        "mock-other-low": model("Mock Other Low", { input: 1000, context: 2000, output: 500 }),
        "mock-other-nolimit": model("Mock Other NoLimit"),
      },
    },
  },
  plugins: [{ package: repo, options: pluginOptions }],
};
fs.writeFileSync(path.join(dirs.skill, "SKILL.md"), "---\nname: session-handoff\ndescription: test fixture\n---\n# MOCK-HANDOFF-RULES\n", "utf8");

function spawnDetached(cmd, cmdArgs, cwd, env, outFile, errFile) {
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");
  const child = spawn(cmd, cmdArgs, { cwd, env, detached: true, stdio: ["ignore", outFd, errFd], windowsHide: true });
  child.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  return child.pid;
}

const isolatedEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|comspec|temp|tmp)$/i.test(key))),
  HOME: testRoot,
  USERPROFILE: testRoot,
  APPDATA: dirs.xdgConfig,
  LOCALAPPDATA: dirs.xdgData,
};
const mockScript = path.join(scriptDir, "mock-openai.mjs");
const m1 = spawnDetached(process.execPath, [mockScript, String(mockA)], testRoot, isolatedEnv, path.join(dirs.logs, `mock-${mockA}.out.log`), path.join(dirs.logs, `mock-${mockA}.err.log`));
const m2 = spawnDetached(process.execPath, [mockScript, String(mockB)], testRoot, isolatedEnv, path.join(dirs.logs, `mock-${mockB}.out.log`), path.join(dirs.logs, `mock-${mockB}.err.log`));

const outLog = path.join(dirs.logs, "server.out.log");
const errLog = path.join(dirs.logs, "server.err.log");
const env = {
  ...isolatedEnv,
  ELECTRON_RUN_AS_NODE: "1",
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_TEST_HOME: testRoot,
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  XDG_CONFIG_HOME: dirs.xdgConfig,
  XDG_DATA_HOME: dirs.xdgData,
  XDG_CACHE_HOME: dirs.xdgCache,
  XDG_STATE_HOME: dirs.xdgState,
};
const srv = spawnDetached(exe, ["--title=OpenCode", serve, "serve", "--hostname", "127.0.0.1", "--port", String(serverPort)], dirs.work, env, outLog, errLog);
fs.writeFileSync(path.join(testRoot, "server.pid"), String(srv));
fs.writeFileSync(path.join(testRoot, "mockA.pid"), String(m1));
fs.writeFileSync(path.join(testRoot, "mockB.pid"), String(m2));
console.log(`started server=${srv} mockA=${m1} mockB=${m2} options=${defaultOptions ? "default" : "mock-alias"} root=${testRoot}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ready = false;
for (let i = 0; i < 60; i += 1) {
  await sleep(500);
  let log = "";
  try { log = fs.readFileSync(outLog, "utf8"); } catch {}
  const pw = log.match(/server password (\S+)/)?.[1];
  if (!pw) continue;
  try {
    const auth = "Basic " + Buffer.from(`opencode:${pw}`).toString("base64");
    const res = await fetch(`http://127.0.0.1:${serverPort}/api/provider`, { headers: { authorization: auth }, signal: AbortSignal.timeout(2000) });
    if (res.ok) { ready = true; break; }
  } catch {}
}
if (!ready) {
  console.error("server not ready");
  process.exit(1);
}
console.log(`server ready port=${serverPort}`);
