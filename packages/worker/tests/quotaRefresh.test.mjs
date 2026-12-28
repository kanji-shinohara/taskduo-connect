import test from "node:test";
import assert from "node:assert/strict";
import {
  WorkerRunner,
  buildWorkerTaskPrompt,
  shouldRequireHumanReviewForCompletedTask,
  isThirdAiIpOrProxyUnavailable,
  shouldFailoverThirdAiToClaude,
} from "../dist/runner.js";
import { buildAgentCommand } from "../dist/commandBuilder.js";
import { AgentStreamFormatter } from "../dist/streamFormatter.js";
import { TaskDuoClient } from "@taskduo/sdk";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await delay(5);
  assert.ok(predicate(), "expected heartbeat before next poll");
}
function setup(client = {}) {
  const beats = [];
  const runner = new WorkerRunner({
    workerName: "test-worker", pollIntervalMs: 10, busyHeartbeatIntervalMs: 5,
    client: {
      pollWorkerTasks: async () => ({ tasks: [] }),
      sendHeartbeat: async (payload) => { beats.push(payload); return {}; },
      ...client,
    },
  });
  runner.updateAgentHealth = async () => {};
  runner.collectSystemResources = async () => {};
  runner.readWorkerQuota = async () => ({ remaining: 42 });
  // Never launch installed CLIs, including when testing the old implementation.
  runner.resolveScriptPath = () => null;
  return { runner, beats };
}

test("SDK posts heartbeat JSON and returns refresh flag", async (t) => {
  const payload = { name: "test-worker", status: "busy" };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://example.test/api/workers/heartbeat");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), payload);
    return new Response(JSON.stringify({ refreshQuota: true }));
  });
  const client = new TaskDuoClient({ baseUrl: "https://example.test" });
  assert.deepEqual(await client.sendHeartbeat(payload), { refreshQuota: true });
});

test("startup and poll refresh push fresh quota immediately", async () => {
  let polls = 0;
  const { runner, beats } = setup({
    pollWorkerTasks: async () => {
      polls++;
      return { tasks: [], refreshQuota: polls === 2 };
    }
  });
  const requestedAt = Date.now();
  const running = runner.start();
  try {
    await until(() => polls >= 2 && beats.length >= 2);
    assert.ok(Date.parse(beats.at(-1).quota.updatedAt) >= requestedAt);
    assert.equal(beats.at(-1).status, "idle");
    assert.equal(beats.at(-1).quota.remaining, 42);
  } finally { runner.stop(); await running; }
});

test("busy heartbeat honors refresh and stop clears the interval", async () => {
  const beats = [];
  let refreshSent = false;
  const { runner } = setup({
    sendHeartbeat: async (payload) => {
      beats.push(payload);
      if (!refreshSent && beats.length >= 2) {
        refreshSent = true;
        return { refreshQuota: true };
      }
      return {};
    }
  });
  let checks = 0;
  runner.readWorkerQuota = async () => ({ pass: ++checks });
  let releaseBusy;
  runner.activeExecutions.set("busy-test-exec", {
    requestStop: () => releaseBusy?.(),
    done: new Promise((resolve) => { releaseBusy = resolve; }),
  });
  const running = runner.start();
  try {
    await until(() => beats.some((beat) => beat.quota?.pass >= 2));
    assert.ok(beats.every((beat) => beat.status === "busy"));
    assert.equal(beats[0].name, "test-worker");
    assert.deepEqual(beats[0].runners, {});
    assert.ok(beats[0].healthStatus);
  } finally { runner.stop(); await running; }
  const stoppedCount = beats.length;
  await delay(20);
  assert.equal(beats.length, stoppedCount);
});

test("forced refresh waits for in-flight quota and pushes its result", async () => {
  const { runner, beats } = setup();
  let finish;
  let checks = 0;
  runner.readWorkerQuota = () => { checks++; return new Promise((resolve) => { finish = resolve; }); };
  const regular = runner.updateWorkerCredits();
  const forced = runner.updateWorkerCredits(true);
  assert.equal(beats.length, 0);
  assert.equal(typeof finish, "function");
  finish({ remaining: 17 });
  await Promise.all([regular, forced]);
  assert.equal(checks, 1);
  assert.equal(beats.length, 1);
  assert.equal(beats[0].quota.remaining, 17);
});

test("stale in-flight result requires a fresh check", async () => {
  const { runner, beats } = setup();
  runner.cachedQuota = { updatedAt: "2000-01-01T00:00:00.000Z" };
  let finish;
  runner.creditCheckPromise = new Promise((resolve) => { finish = resolve; });
  const forced = runner.updateWorkerCredits(true);
  runner.creditCheckPromise = null;
  finish();
  await forced;
  assert.equal(beats.length, 1);
  assert.equal(beats[0].quota.remaining, 42);
});

test("heartbeat failures are contained and a later refresh can succeed", async () => {
  const { runner } = setup({ sendHeartbeat: async () => { throw new Error("offline"); } });
  await assert.doesNotReject(runner.updateWorkerCredits(true));
  assert.equal(runner.creditCheckPromise, null);
  const beats = [];
  runner.client.sendHeartbeat = async (payload) => { beats.push(payload); return {}; };
  await runner.updateWorkerCredits(true);
  assert.equal(beats.length, 1);
});

test("a missing quota monitor marks cached data stale in the next heartbeat", async () => {
  const { runner, beats } = setup();
  const live = { remaining: 42, freshness: "live" };
  runner.readWorkerQuota = async () => ({ codex: live });
  await runner.updateWorkerCredits();
  const { updatedAt } = runner.cachedQuota;

  runner.readWorkerQuota = WorkerRunner.prototype.readWorkerQuota;
  await runner.updateWorkerCredits(true);

  assert.deepEqual(beats[0].quota, {
    updatedAt,
    codex: { remaining: 42, freshness: "stale", staleReason: "monitor_unavailable" },
  });
  assert.equal(live.freshness, "live");
});

test("buildWorkerTaskPrompt avoids asking non-MCP runners to call task_complete", () => {
  const baseTask = {
    id: "task-123",
    title: "Scan",
    content: "Run local scan",
    dods: [{ text: "Exit code 0", completed: false }],
  };
  const mcpPrompt = buildWorkerTaskPrompt(baseTask, "antigravity");
  assert.match(mcpPrompt, /call TaskDuo MCP task_complete\(id: "task-123"/);

  const nonMcpPrompt = buildWorkerTaskPrompt(baseTask, "opencode-thirdai");
  assert.doesNotMatch(nonMcpPrompt, /task_complete/);
  assert.match(nonMcpPrompt, /Worker daemon will handle task completion/);
});

test("shouldRequireHumanReviewForCompletedTask returns false for schedule-run workflow steps", () => {
  assert.equal(
    shouldRequireHumanReviewForCompletedTask({
      id: "task-wf",
      title: "Step 1",
      externalSource: "schedule-run",
      externalId: "sched-1:FetchCalendar",
      reportRequired: true,
    }),
    false,
  );
  assert.equal(
    shouldRequireHumanReviewForCompletedTask({
      id: "task-manual",
      title: "Manual",
      externalSource: "manual",
      reportRequired: true,
    }),
    true,
  );
});

test("executeTask reports ai_error to TaskDuo when an exception is thrown", async () => {
  const updates = [];
  const { runner } = setup({
    startTask: async () => {
      throw new Error("worker preflight crash");
    },
    updateTask: async (id, payload) => {
      updates.push({ id, payload });
      return { id, ...payload };
    },
  });
  await runner.executeTask({
    id: "task-err-1",
    title: "Broken task",
    aiAgent: "opencode-thirdai",
  });
  assert.equal(runner.isBusy, false);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, "task-err-1");
  assert.equal(updates[0].payload.status, "ai_error");
  assert.match(updates[0].payload.result, /\[Worker Error\] worker preflight crash/);
});

test("buildAgentCommand includes --verbose for claude stream-json output", () => {
  const cmdConfig = buildAgentCommand("claude", { prompt: "hello" });
  assert.ok(cmdConfig.args.includes("--verbose"));
  assert.ok(cmdConfig.args.includes("stream-json"));
});

test("AgentStreamFormatter formats claude assistant text, tool_use, and result fallback", () => {
  const fmt = new AgentStreamFormatter("claude");
  const out1 = fmt.format(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Bash", input: { command: "ls" } },
          { type: "text", text: "Scan succeeded." },
        ],
      },
    }) + "\n",
  );
  assert.match(out1, /🛠️ \[Tool\] Bash/);
  assert.match(out1, /Scan succeeded\./);

  const dupResult = fmt.format(
    JSON.stringify({ type: "result", is_error: false, result: "Scan succeeded." }) + "\n",
  );
  assert.equal(dupResult, "");

  const fmtErr = new AgentStreamFormatter("claude");
  const errOut = fmtErr.format(
    JSON.stringify({ type: "result", is_error: true, result: "Auth expired" }) + "\n",
  );
  assert.match(errOut, /❌ \[Error\] Auth expired/);

  const fmtResultOnly = new AgentStreamFormatter("claude");
  const resultOnlyOut = fmtResultOnly.format(
    JSON.stringify({ type: "result", is_error: false, result: "Fallback result" }) + "\n",
  );
  assert.match(resultOnlyOut, /Fallback result/);
});

test("isThirdAiIpOrProxyUnavailable and shouldFailoverThirdAiToClaude detect off-VPN and proxy failures", () => {
  assert.equal(
    isThirdAiIpOrProxyUnavailable(
      "⚠️ IP制限により推論リクエストが拒否されました。JTP社内ネットワークまたは社内VPNへ接続してから再開してください。",
    ),
    true,
  );
  assert.equal(
    isThirdAiIpOrProxyUnavailable("RuntimeError: ThirdAI Proxy failed to start on port 44001"),
    true,
  );
  assert.equal(isThirdAiIpOrProxyUnavailable("Completed normally"), false);

  assert.equal(
    shouldFailoverThirdAiToClaude(
      "opencode-thirdai",
      1,
      "Error",
      "claude,opencode-thirdai",
    ),
    true,
  );
  assert.equal(
    shouldFailoverThirdAiToClaude(
      "opencode-thirdai",
      0,
      "⚠️ IP制限により推論リクエストが拒否されました。",
      undefined,
    ),
    true,
  );
  assert.equal(
    shouldFailoverThirdAiToClaude(
      "opencode-thirdai",
      1,
      "Error",
      "opencode-thirdai",
    ),
    false,
  );
  assert.equal(
    shouldFailoverThirdAiToClaude(
      "antigravity",
      1,
      "ThirdAI Proxy failed to start",
      "claude,opencode-thirdai",
    ),
    false,
  );
});

test("failed quota monitor marks existing provider observations stale", async () => {
  const { runner, beats } = setup();
  const observedAt = "2026-01-01T00:00:00.000Z";
  const claude = { observedAt, freshness: "live", remaining: 42 };
  runner.readWorkerQuota = async () => ({ claude });
  await runner.updateWorkerCredits(true);
  runner.readWorkerQuota = async () => { throw new Error("monitor failed"); };
  await runner.updateWorkerCredits(true);
  assert.deepEqual(beats.at(-1).quota.claude, {
    ...claude, freshness: "stale", staleReason: "monitor_failed",
  });
  assert.equal(beats[0].quota.claude.freshness, "live");
});
