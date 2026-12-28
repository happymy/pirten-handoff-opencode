// Unit self-check for the pure helpers exported by ../index.js (no test framework).
import assert from "node:assert/strict";
import { __test, DEFAULTS, PIRTEN_DEFAULT_LIMIT, HANDOFF_PROMPT } from "../index.js";

const {
  normalizeOptions,
  matchesBaseURL,
  isPirtenProvider,
  contextTokens,
  latestContextFill,
  hasDeclaredLimit,
  resolveLimit,
  stripCodeFence,
  fallbackHandoff,
} = __test;

let passed = 0;
function check(name, fn) {
  fn();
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
  assert.equal(resolveLimit(undefined, false), null);
});

check("stripCodeFence unwraps fences and keeps plain text", () => {
  assert.equal(stripCodeFence("```markdown\n# HANDOFF\n```"), "# HANDOFF\n");
  assert.equal(stripCodeFence("  # HANDOFF  "), "# HANDOFF\n");
  assert.equal(stripCodeFence(""), "");
});

check("fallbackHandoff includes template headings and fixed prompt", () => {
  const text = fallbackHandoff({ sessionID: "ses_x", title: "t", providerID: "pirten", modelID: "m", totalTokens: 210000, limit: 250000, ratio: 0.84 });
  for (const heading of ["## 任务目标与验收口径", "## 已完成改动", "## 已验证状态", "## 下一步立刻执行", "## 关键约束与已排雷事项"]) {
    assert.ok(text.includes(heading), `missing ${heading}`);
  }
  assert.ok(text.includes(HANDOFF_PROMPT));
});

console.log(`\n${passed} unit checks passed`);
