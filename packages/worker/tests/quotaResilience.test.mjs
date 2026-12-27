import test from "node:test";
import assert from "node:assert/strict";
import {
  applyRetryResults,
  isHighLoad,
  isTransientQuotaError,
  mergeQuotaWithPrevious,
  transientFailedAgents,
} from "../dist/quotaResilience.js";

const goodClaude = {
  session: { used_percent: 4, remaining_percent: 96 },
  observedAt: "2026-12-27T05:50:00Z",
  freshness: "live",
};
const goodAgy = { gemini_weekly_limit: { remaining_percent: 82 } };

test("transient errors exclude session expiry and permanent failures", () => {
  assert.equal(isTransientQuotaError({ error: "Claude Code CLI の応答を取得できませんでした" }), true);
  assert.equal(isTransientQuotaError({ error: "expired", session_expired: true }), false);
  assert.equal(isTransientQuotaError({ error: "Kiro CLI がインストールされていません" }), false);
  assert.equal(isTransientQuotaError({ error: "DISABLE_AGY_MONITOR により無効化されています" }), false);
  assert.equal(isTransientQuotaError(goodClaude), false);
  assert.equal(isTransientQuotaError(undefined), false);
});

test("transientFailedAgents lists only retryable agents", () => {
  const snapshot = {
    claude: { error: "応答を取得できませんでした" },
    agy: goodAgy,
    kiro: { error: "Kiro CLI の /usage 情報のパースに失敗しました" },
    codex: { error: "Codex CLI がインストールされていません" },
    timestamp: "x",
  };
  assert.deepEqual(transientFailedAgents(snapshot), ["claude", "kiro"]);
  assert.deepEqual(transientFailedAgents(undefined), []);
});

test("isHighLoad compares 1-minute load per core with threshold", () => {
  assert.equal(isHighLoad([8, 4, 2], 8), true);
  assert.equal(isHighLoad([2, 4, 2], 8), false);
  assert.equal(isHighLoad([0, 0, 0], 0), false);
  assert.equal(isHighLoad([5, 0, 0], 10, 0.5), true);
});

test("mergeQuotaWithPrevious keeps last good value per CLI as stale", () => {
  const previous = { claude: goodClaude, agy: goodAgy, kiro: { credits: { remaining_percent: 78 } } };
  const next = {
    claude: { error: "Claude Code CLI の応答を取得できませんでした" },
    agy: { gemini_weekly_limit: { remaining_percent: 80 } },
    kiro: { error: "Kiro CLI がインストールされていません" },
    timestamp: "now",
  };
  const merged = mergeQuotaWithPrevious(previous, next);
  assert.deepEqual(merged.claude, {
    ...goodClaude,
    freshness: "stale",
    staleReason: "fetch_failed",
    lastError: "Claude Code CLI の応答を取得できませんでした",
  });
  assert.deepEqual(merged.agy, next.agy, "fresh success replaces previous value");
  assert.deepEqual(merged.kiro, next.kiro, "permanent errors are surfaced");
  assert.equal(merged.timestamp, "now");
  assert.notEqual(merged, next, "returns a new object");
  assert.ok(next.claude.error, "input is not mutated");
});

test("mergeQuotaWithPrevious keeps stale value across repeated failures", () => {
  const failure = { claude: { error: "応答を取得できませんでした" } };
  const once = mergeQuotaWithPrevious({ claude: goodClaude }, failure);
  const twice = mergeQuotaWithPrevious(once, failure);
  assert.equal(twice.claude.freshness, "stale");
  assert.deepEqual(twice.claude.session, goodClaude.session);
});

test("mergeQuotaWithPrevious surfaces errors without previous data or on session expiry", () => {
  const failure = { claude: { error: "応答を取得できませんでした" } };
  assert.deepEqual(mergeQuotaWithPrevious(null, failure), failure);
  assert.deepEqual(mergeQuotaWithPrevious({ claude: { error: "old" } }, failure), failure);
  const expired = { claude: { error: "expired", session_expired: true } };
  assert.deepEqual(mergeQuotaWithPrevious({ claude: goodClaude }, expired), expired);
});

test("applyRetryResults replaces only recovered agents", () => {
  const base = { claude: { error: "x" }, kiro: { error: "y" }, agy: goodAgy };
  const retry = { claude: goodClaude, kiro: { error: "y again" }, agy: { error: "ignored" } };
  const result = applyRetryResults(base, retry, ["claude", "kiro"]);
  assert.deepEqual(result.claude, goodClaude);
  assert.deepEqual(result.kiro, { error: "y" });
  assert.deepEqual(result.agy, goodAgy);
  assert.equal(applyRetryResults(base, undefined, ["claude"]), base);
});

// --- WorkerRunner integration -------------------------------------------------
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerRunner } from "../dist/runner.js";

function makeRunner({ responses, load = [16, 8, 4], cpus = 8 }) {
  const runner = new WorkerRunner({
    workerName: "test-worker",
    client: { pollWorkerTasks: async () => ({ tasks: [] }), sendHeartbeat: async () => ({}) },
  });
  const calls = [];
  runner.readWorkerQuota = async (agents) => {
    calls.push(agents ?? null);
    return responses.shift();
  };
  runner.readLoadSnapshot = () => ({ loadAverage: load, cpuCount: cpus });
  runner.quotaRetryDelaysMs = [0, 0];
  return { runner, calls };
}

test("checkWorkerCredits retries only failed CLIs under high load", async () => {
  const { runner, calls } = makeRunner({
    responses: [
      { claude: { error: "応答を取得できませんでした" }, agy: goodAgy },
      { claude: goodClaude },
    ],
  });
  await runner.checkWorkerCredits();
  assert.deepEqual(calls, [null, ["claude"]]);
  assert.deepEqual(runner.cachedQuota.claude, goodClaude);
  assert.deepEqual(runner.cachedQuota.agy, goodAgy);
});

test("checkWorkerCredits does not retry under normal load and keeps stale value", async () => {
  const { runner, calls } = makeRunner({
    load: [1, 1, 1],
    responses: [
      { claude: goodClaude, agy: goodAgy },
      { claude: { error: "応答を取得できませんでした" }, agy: goodAgy },
    ],
  });
  await runner.checkWorkerCredits();
  await runner.checkWorkerCredits();
  assert.deepEqual(calls, [null, null]);
  assert.equal(runner.cachedQuota.claude.freshness, "stale");
  assert.equal(runner.cachedQuota.claude.lastError, "応答を取得できませんでした");
  assert.deepEqual(runner.cachedQuota.claude.session, goodClaude.session);
});

test("credit_monitor.py parses --agents into a validated subset", () => {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/credit_monitor.py");
  const code = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location('cm', ${JSON.stringify(script)})`,
    "cm = importlib.util.module_from_spec(spec); spec.loader.exec_module(cm)",
    "print(json.dumps([cm.parse_agents_arg(['--agents', 'claude,bogus,kiro']), cm.parse_agents_arg([]), cm.parse_agents_arg(['--agents', 'bogus'])]))",
  ].join("\n");
  const out = execFileSync("python3", ["-c", code], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(out.trim().split("\n").pop()), [["claude", "kiro"], null, null]);
});
