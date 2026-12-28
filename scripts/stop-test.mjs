// Stops processes started by start-test.mjs. Usage: node scripts/stop-test.mjs [--test-root <dir>] [--clean]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const i = args.indexOf("--test-root");
const testRoot = path.resolve(i >= 0 && args[i + 1] ? args[i + 1] : process.env.PIRTE_TEST_ROOT || path.join(os.tmpdir(), "opencode", "pirten-handoff-test"));

for (const name of ["server.pid", "mockA.pid", "mockB.pid"]) {
  const pidFile = path.join(testRoot, name);
  if (!fs.existsSync(pidFile)) continue;
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  if (pid) {
    try { process.kill(pid); } catch {}
  }
  fs.rmSync(pidFile, { force: true });
}
if (args.includes("--clean")) {
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(testRoot, { recursive: true, force: true });
  console.log(`stopped and removed ${testRoot}`);
} else {
  console.log(`stopped test processes under ${testRoot}`);
}
