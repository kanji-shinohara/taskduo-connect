import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TaskDuoHttpError } from "@taskduo/sdk";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { middlewareMode: true, watch: null, ws: false },
  ssr: { external: ["@taskduo/sdk", "@taskduo/runner-core"] },
});
const { startAgentDaemon, runLeasedAttempt, createDaemonSlot, listenForShutdown } = await vite.ssrLoadModule(
  "/src/lib/agentDaemon.ts",
).finally(() => vite.close());

const task = { id: "task-one", title: "Check the result" };
const makeLease = (overrides = {}) => ({
  attemptId: "attempt-one", taskId: task.id, aiAgent: "claude",
  leaseToken: "test-lease", fenceVersion: 3, heartbeatIntervalMs: 5,
  leaseExpiresAt: new Date(Date.now() + 5000).toISOString(), ...overrides,
});
const completed = {
  exitCode: 0, signal: null, stopReason: "normal", stdout: "", stderr: "",
};
const workingDirectory = "lease-directory";
const run = (client, invoke, lease = makeLease(), signal = new AbortController().signal) =>
  runLeasedAttempt(client, "desktop", task, { workingDirectory, ...lease }, (command, args) => {
    if (command === "validate_leased_working_directory") return Promise.resolve(args.workingDir === workingDirectory);
    return invoke(command, args);
  }, signal);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const within = (promise) => Promise.race([
  promise,
  sleep(2000, undefined, { ref: false }).then(() => assert.fail("timed out waiting for daemon")),
]);

test("desktop capability exposes only non-shell IPC permissions", async () => {
  const manifest = JSON.parse(await readFile(
    new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8",
  ));
  assert.deepEqual(manifest.permissions, ["core:default"]);
});

test("desktop negotiates v2, sends only typed execution data and reports structured finish", async () => {
  const calls = [];
  const finished = deferred();
  const lease = makeLease({ workingDirectory });
  const client = {
    async sendHeartbeat(payload) {
      calls.push(["negotiate", payload]);
      return { protocolVersion: 2 };
    },
    async pollWorkerTasks(payload) {
      calls.push(["poll", payload]);
      return { tasks: [task, { ...task, id: "legacy" }], attempts: [lease] };
    },
    async heartbeatAttempt(id, payload) {
      calls.push(["heartbeat", { id, ...payload }]);
      return {};
    },
    async finishAttemptWithRetry(id, payload) {
      calls.push(["finish", { id, ...payload }]);
      finished.resolve();
    },
  };
  const invoke = async (command, args) => {
    if (command === "validate_leased_working_directory") return args.workingDir === workingDirectory;
    assert.equal(command, "run_leased_agent_attempt");
    assert.deepEqual(args, { request: {
      attemptId: lease.attemptId, runnerId: "claude", prompt: task.title,
      leaseToken: lease.leaseToken, leaseExpiresAtMs: Date.parse(lease.leaseExpiresAt), workingDir: workingDirectory,
    } });
    await sleep(35);
    return {
      ...completed, stdout: '{"type":"result","subtype":"success","result":"done"}\n',
    };
  };
  const daemon = startAgentDaemon(client, "desktop", invoke, 5000);
  try {
    await within(finished.promise);
  } finally {
    await daemon.stopAndDrain();
  }
  assert.equal(calls[0][0], "negotiate");
  const [, poll] = calls[1];
  assert.equal(poll.protocolVersion, 2);
  assert.equal(poll.claimRequestId.length, 36);
  assert.deepEqual(poll.capabilities, {
    attemptLease: true, structuredFinish: true, processTreeKill: true, remotePostcheck: false,
  });
  const heartbeats = calls.filter(([kind]) => kind === "heartbeat");
  assert.ok(heartbeats.length >= 2);
  assert.equal(heartbeats[0][1].fenceVersion, lease.fenceVersion);
  const [, finish] = calls.at(-1);
  assert.equal(finish.finishRequestId.length, 36);
  assert.equal(finish.finalText, "done");
  assert.equal(finish.streamEvents[0].kind, "result");
  assert.deepEqual(finish.observedFailure, { failed: false, category: null });
  assert.equal(finish.exitCode, 0);
  assert.equal(finish.signal, null);
  assert.equal(finish.stopReason, "normal");
});

test("desktop reports native stdin errors even if the runner exits zero", async () => {
  let finish;
  await run({
    async finishAttemptWithRetry(_id, result) { finish = result; },
  }, async () => ({ ...completed, stdinError: "stdin write failed" }));
  assert.deepEqual(finish.observedFailure, { failed: true, category: "execution_error" });
  assert.match(finish.outputLog, /stdin write failed/);
});

test("desktop tray shutdown drains delayed claims before confirming", async () => {
  const poll = deferred();
  const polling = deferred();
  const finish = deferred();
  const confirmed = deferred();
  const reports = [];
  const client = {
    pollWorkerTasks: () => { polling.resolve(); return poll.promise; },
    async finishAttemptWithRetry(id, result, options) {
      reports.push([id, result.stopReason, result.exitCode, result.signal, options.maxTotalMs]);
      await finish.promise;
    },
  };
  const slot = createDaemonSlot();
  const events = new EventTarget();
  let confirmedShutdown = false;
  const unsubscribe = listenForShutdown(events, slot, async (command) => {
    assert.equal(command, "confirm_app_shutdown");
    confirmedShutdown = true;
    confirmed.resolve();
  });
  slot.start(() => startAgentDaemon(client, "desktop", () => assert.fail("spawned after stop"), 5000));
  await within(polling.promise);
  events.dispatchEvent(new Event("taskduo:shutdown-request"));
  poll.resolve({ tasks: [], attempts: [makeLease()] });
  await sleep(10);
  assert.equal(confirmedShutdown, false);
  assert.deepEqual(reports, [["attempt-one", "worker_shutdown", null, null, 5000]]);
  finish.resolve();
  await within(confirmed.promise);
  let restarted = false;
  slot.start(() => { restarted = true; return { async stopAndDrain() {} }; });
  await Promise.resolve();
  assert.equal(restarted, false);
  unsubscribe();
});

test("desktop tray shutdown reaps and reports an active lease before confirming", async () => {
  const lease = makeLease({ workingDirectory });
  const running = deferred();
  const exit = deferred();
  const confirmed = deferred();
  const calls = [];
  const client = {
    async pollWorkerTasks() { return { protocolVersion: 2, tasks: [task], attempts: [lease] }; },
    async finishAttemptWithRetry(_id, result) { calls.push(["finish", result.stopReason]); },
  };
  const invoke = async (command, args) => {
    switch (command) {
      case "validate_leased_working_directory": return true;
      case "run_leased_agent_attempt": running.resolve(); return exit.promise;
      case "cancel_leased_agent_attempt":
        calls.push(["cancel", args.leaseToken, args.reason]);
        exit.resolve({ ...completed, stopReason: args.reason });
        return true;
      case "confirm_app_shutdown": calls.push(["confirm"]); confirmed.resolve(); return;
      default: assert.fail(`Unexpected IPC command ${command}`);
    }
  };
  const slot = createDaemonSlot();
  const events = new EventTarget();
  const unsubscribe = listenForShutdown(events, slot, invoke);
  slot.start(() => startAgentDaemon(client, "desktop", invoke, 5000));
  try {
    await within(running.promise);
    events.dispatchEvent(new Event("taskduo:shutdown-request"));
    await within(confirmed.promise);
    assert.deepEqual(calls, [["cancel", lease.leaseToken, "worker_shutdown"], ["finish", "worker_shutdown"], ["confirm"]]);
  } finally {
    exit.resolve(completed);
    await slot.shutdown();
    unsubscribe();
  }
});

for (const [label, reply, reason] of [
  ["409", () => { throw new TaskDuoHttpError("Lease revoked", 409, "Conflict", "https://example.com"); }, "watchdog"],
  ["stale", () => ({ stale: true }), "watchdog"],
  ["cancellation", () => ({ cancelRequested: true }), "user_abort"],
]) {
  test(`desktop propagates ${label} to native cancellation and awaits reap before finish`, async () => {
    const exit = deferred();
    const calls = [];
    const client = {
      async heartbeatAttempt() { return reply(); },
      async finishAttemptWithRetry(_id, result) { calls.push(["finish", result.stopReason]); },
    };
    await within(run(client, async (command, args) => {
      if (command === "run_leased_agent_attempt") return exit.promise;
      assert.equal(command, "cancel_leased_agent_attempt");
      assert.equal(args.leaseToken, "test-lease");
      assert.ok(args.leaseExpiresAtMs > Date.now());
      calls.push(["cancel", args.reason]);
      await sleep(10);
      calls.push(["reaped", args.reason]);
      exit.resolve({ ...completed, stopReason: reason });
    }));
    assert.deepEqual(calls, [["cancel", reason], ["reaped", reason], ["finish", reason]]);
  });
}

test("desktop renews active native deadline and stops when heartbeat failures consume the renewed TTL", async () => {
  const exit = deferred();
  const extensions = [];
  const expiry = new Date(Date.now() + 150).toISOString();
  let beats = 0;
  let finish;
  await within(run({
    async heartbeatAttempt() {
      if (++beats === 1) return { leaseExpiresAt: expiry };
      throw new Error("heartbeat unavailable");
    },
    async finishAttemptWithRetry(_id, result) { finish = result; },
  }, async (command, args) => {
    if (command === "run_leased_agent_attempt") return exit.promise;
    if (command === "extend_leased_agent_attempt") {
      assert.equal(args.leaseToken, "test-lease");
      extensions.push(args.leaseExpiresAtMs);
      return true;
    }
    assert.equal(command, "cancel_leased_agent_attempt");
    exit.resolve({ ...completed, stopReason: args.reason });
  }, makeLease({ leaseExpiresAt: new Date(Date.now() + 85).toISOString(), heartbeatIntervalMs: 25 })));
  assert.deepEqual(extensions, [Date.parse(expiry)]);
  assert.equal(finish.stopReason, "watchdog");
});

test("desktop refuses expired leases and leases requiring unsupported postcheck", async () => {
  const results = [];
  const client = {
    async finishAttemptWithRetry(_id, result) { results.push(result); },
  };
  const invoke = () => assert.fail("spawned ineligible lease");
  await run(client, invoke, makeLease({ leaseExpiresAt: new Date(Date.now() - 1).toISOString() }));
  await run(client, invoke, makeLease({ postcheckSpec: { requiredFiles: ["manifest.json"] } }));
  assert.equal(results[0].stopReason, "watchdog");
  assert.deepEqual(results[1].observedFailure, { failed: true, category: "unsupported_runner" });
  assert.match(results[1].outputLog, /remote postcheck.*unsupported/i);
});

test("desktop fetches missing task, resolves named project, and rejects missing project directories", async () => {
  const lease = makeLease({ workingDirectory: "missing-config" });
  const finished = deferred();
  const calls = [];
  const client = {
    async pollWorkerTasks() { return { tasks: [], attempts: [lease] }; },
    async getTask(id) { assert.equal(id, task.id); return { ...task, project: "Project name" }; },
    async listProjects() { return [{ name: "Project name", localPath: "present-project" }]; },
    async finishAttemptWithRetry(_id, result) { finished.resolve(result); },
  };
  const daemon = startAgentDaemon(client, "desktop", async (command, args) => {
    if (command === "validate_leased_working_directory") {
      calls.push(args.workingDir);
      return args.workingDir === "present-project";
    }
    assert.equal(command, "run_leased_agent_attempt");
    assert.equal(args.request.workingDir, "present-project");
    return completed;
  }, 5000);
  try {
    assert.equal((await within(finished.promise)).exitCode, 0);
  } finally {
    await daemon.stopAndDrain();
  }
  assert.deepEqual(calls, ["missing-config", "present-project"]);

  let finish;
  await run({
    async finishAttemptWithRetry(_id, result) { finish = result; },
  }, () => assert.fail("used home for project"), makeLease({ projectId: "unknown-project", workingDirectory: null }));
  assert.deepEqual(finish.observedFailure, { failed: true, category: "working_dir_missing" });
});

test("desktop pauses incompatible servers and releases accidental legacy claims", async () => {
  const fallback = deferred();
  const paused = deferred();
  const dispatched = [];
  const releaseCalls = [];
  const invoke = () => assert.fail("spawned legacy work");
  const reports = [];
  const heartbeatDaemon = startAgentDaemon({
    async sendHeartbeat() { dispatched.push("heartbeat"); return { protocolVersion: 1 }; },
    async pollWorkerTasks() { dispatched.push("poll"); },
  }, "desktop", invoke, 5, (reason) => reports.push(reason));
  await sleep(30);
  await heartbeatDaemon.stopAndDrain();
  assert.deepEqual(dispatched, ["heartbeat"]);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /requires.*v2/i);

  const pollDaemon = startAgentDaemon({
    async pollWorkerTasks() { return { protocolVersion: 1, attempts: [], tasks: [task, { ...task, id: "second" }] }; },
    async updateTask(id, input, options) {
      assert.ok(options.signal instanceof AbortSignal);
      releaseCalls.push(id);
      if (id === task.id && releaseCalls.filter((call) => call === task.id).length === 1) {
        throw new TaskDuoHttpError("Unavailable", 503, "Unavailable", "https://example.com", 0);
      }
      if (id === task.id) fallback.resolve([id, input]);
    },
  }, "desktop", invoke, 5000, (reason) => { reports.push(reason); paused.resolve(); });
  try {
    assert.deepEqual(await within(fallback.promise), [task.id, { status: "ai_todo", worker: null }]);
    await within(paused.promise);
  } finally {
    await pollDaemon.stopAndDrain();
  }
  assert.equal(reports.length, 2);
  assert.deepEqual(releaseCalls, [task.id, "second", task.id]);
});

test("desktop checks lease project identity before resolving a directory or spawning", async () => {
  for (const [candidate, lease, message] of [
    [{ ...task, projectId: "other" }, makeLease({ projectId: "lease-project", workingDirectory }), /project ID mismatch/i],
    [{ ...task, project: { id: "other", localPath: workingDirectory } }, makeLease({ projectId: "lease-project" }), /project ID mismatch/i],
    [task, makeLease(), /explicit working directory/i],
  ]) {
    let finish;
    await runLeasedAttempt({
      async finishAttemptWithRetry(_id, result) { finish = result; },
    }, "desktop", candidate, lease, () => assert.fail("resolved or ran unverified work"), new AbortController().signal);
    assert.equal(finish.observedFailure.category, "working_dir_missing");
    assert.match(finish.outputLog, message);
  }
});

test("desktop prefers the lease directory and verifies catalog fallback by project ID", async () => {
  const candidate = { ...task, project: { name: "Shared name", localPath: "unverified" } };
  for (const hasLeaseDirectory of [true, false]) {
    const checked = [];
    let finish;
    const lease = makeLease({ projectId: "lease-project", workingDirectory });
    await runLeasedAttempt({
      async listProjects() {
        assert.equal(hasLeaseDirectory, false);
        return [
          { id: "other", name: "Shared name", localPath: "unverified" },
          { id: "lease-project", name: "Verified", localPath: "verified" },
        ];
      },
      async finishAttemptWithRetry(_id, result) { finish = result; },
    }, "desktop", candidate, lease, async (command, args) => {
      if (command === "validate_leased_working_directory") {
        checked.push(args.workingDir);
        return args.workingDir === "verified" || hasLeaseDirectory;
      }
      assert.equal(command, "run_leased_agent_attempt");
      assert.equal(args.request.workingDir, hasLeaseDirectory ? workingDirectory : "verified");
      return completed;
    }, new AbortController().signal);
    assert.equal(finish.exitCode, 0);
    assert.deepEqual(checked, hasLeaseDirectory ? [workingDirectory] : [workingDirectory, "verified"]);
  }
});

test("desktop reuses claim ID after uncertain poll failures and rotates after a definitive failure", async () => {
  const ids = [];
  const checked = deferred();
  const client = {
    async pollWorkerTasks({ claimRequestId }) {
      ids.push(claimRequestId);
      if (ids.length === 1) throw new Error("response lost");
      if (ids.length === 2) throw new TaskDuoHttpError("Invalid", 400, "Bad Request", "https://example.com");
      if (ids.length === 3) return { protocolVersion: 2, attempts: [], tasks: [] };
      checked.resolve();
      return { protocolVersion: 2, attempts: [], tasks: [] };
    },
  };
  const daemon = startAgentDaemon(client, "desktop", () => assert.fail("spawned empty lease"), 5);
  try {
    await within(checked.promise);
  } finally {
    await daemon.stopAndDrain();
  }
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
  assert.notEqual(ids[2], ids[3]);
});

test("desktop settings keep replacement daemons idle until the prior drain completes", async () => {
  const prior = deferred();
  const slot = createDaemonSlot();
  const events = [];
  const release = slot.start(() => ({
    async stopAndDrain() { events.push("drain"); await prior.promise; },
  }));
  await Promise.resolve();
  release();
  const cancelled = slot.start(() => assert.fail("started superseded configuration"));
  cancelled();
  const started = deferred();
  slot.start(() => {
    events.push("next");
    started.resolve();
    return { async stopAndDrain() {} };
  });
  await sleep(10);
  assert.deepEqual(events, ["drain"]);
  prior.resolve();
  await within(started.promise);
  assert.deepEqual(events, ["drain", "next"]);
});

test("desktop rejects declined heartbeat even when it includes a future deadline", async () => {
  let finished;
  await run({
    async heartbeatAttempt() {
      return { ok: false, leaseExpiresAt: new Date(Date.now() + 5000).toISOString() };
    },
    async finishAttemptWithRetry(_id, result) { finished = result; },
  }, () => assert.fail("invoked native execution for unconfirmed near-expiry lease"), makeLease({
    leaseExpiresAt: new Date(Date.now() + 100).toISOString(), heartbeatIntervalMs: 200,
  }));
  assert.equal(finished.stopReason, "watchdog");
});

test("desktop preserves completion when a native extension arrives after process exit", async () => {
  const exit = deferred();
  const expiry = new Date(Date.now() + 10_000).toISOString();
  let finish;
  const calls = [];
  await within(run({
    async heartbeatAttempt() { return { ok: true, leaseExpiresAt: expiry }; },
    async finishAttemptWithRetry(_id, result) { finish = result; },
  }, async (command) => {
    calls.push(command);
    if (command === "run_leased_agent_attempt") return exit.promise;
    if (command === "extend_leased_agent_attempt") {
      setTimeout(() => exit.resolve(completed), 10);
      return false;
    }
    assert.fail("cancelled a completed native attempt");
  }));
  assert.deepEqual(calls, ["run_leased_agent_attempt", "extend_leased_agent_attempt"]);
  assert.equal(finish.stopReason, "normal");
});

test("desktop timeout and shutdown cancel active native execution before reporting", async () => {
  for (const reason of ["hard_timeout", "worker_shutdown"]) {
    const exit = deferred();
    const controller = new AbortController();
    const calls = [];
    await within(run({
      async finishAttemptWithRetry(_id, result) { calls.push(["finish", result.stopReason]); },
    }, async (command, args) => {
      if (command === "run_leased_agent_attempt") {
        if (reason === "worker_shutdown") setTimeout(() => controller.abort(), 5);
        return exit.promise;
      }
      assert.equal(command, "cancel_leased_agent_attempt");
      calls.push(["cancel", args.reason]);
      exit.resolve({ ...completed, stopReason: args.reason });
    }, makeLease({ timeoutSec: reason === "hard_timeout" ? 0.01 : null }), controller.signal));
    assert.deepEqual(calls, [["cancel", reason], ["finish", reason]]);
  }
});

test("desktop fails closed on ambiguous or unavailable named project configuration", async () => {
  for (const listProjects of [
    async () => [{ name: "Shared name", localPath: "one" }, { name: "Shared name", localPath: "two" }],
    async () => { throw new Error("Project list unavailable"); },
  ]) {
    let finish;
    await runLeasedAttempt({
      listProjects,
      async finishAttemptWithRetry(_id, result) { finish = result; },
    }, "desktop", { ...task, project: "Shared name" }, makeLease(),
    () => assert.fail("used an unverified project directory"), new AbortController().signal);
    assert.equal(finish.observedFailure.category, "working_dir_missing");
  }
});

test("desktop bounds multibyte finish output and keeps sanitized stderr diagnostic events", async () => {
  let finish;
  await run({
    async finishAttemptWithRetry(_id, result) { finish = result; },
  }, async () => ({
    ...completed,
    stdout: "first line\n" + "unknown model 進行中🙂\n".repeat(45_000) + "last line\n",
    stderr: "\x1b[33mwarning\x1b[0m\n" + JSON.stringify({
      type: "error", code: 429, message: "\x1b[31mToo many requests\x1b[0m",
    }) + "\n",
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(finish), "utf8") <= 1_500_000);
  assert.match(finish.outputLog, /^first line/);
  assert.match(finish.outputLog, /Output truncated/);
  assert.match(finish.outputLog, /last line/);
  assert.doesNotMatch(finish.outputLog, /\x1b/);
  assert.equal(finish.observedFailure.category, "rate_limited");
  assert.ok(finish.streamEvents.some(({ kind, errorMessage }) =>
    kind === "error" && errorMessage === "Too many requests"));
});

for (const attemptScopeToken of [undefined, null, "scope-desktop-fixture"]) {
  test(`desktop forwards the optional attempt scope token (${attemptScopeToken ?? "absent"})`, async () => {
    const requests = [];
    await run({
      async heartbeatAttempt() { return {}; },
      async finishAttemptWithRetry() { return {}; },
    }, async (command, args) => {
      assert.equal(command, "run_leased_agent_attempt");
      requests.push(args.request);
      return completed;
    }, makeLease({ attemptScopeToken }));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].attemptScopeToken, attemptScopeToken ?? undefined);
    assert.equal(requests[0].attemptId, "attempt-one");
    assert.equal(requests[0].leaseToken, "test-lease");
    assert.equal("env" in requests[0], false);
  });
}

test("desktop sends systemResources from collect_system_resources on heartbeat and poll", async () => {
  const sample = {
    cpu: { cores: 8, usagePercent: 25.5, loadAvg: [2.04, 1.8, 1.5] },
    memory: { totalBytes: 16_000_000_000, freeBytes: 8_000_000_000, usedBytes: 8_000_000_000, usagePercent: 50.0 },
    disk: { totalBytes: 500_000_000_000, freeBytes: 200_000_000_000, usedBytes: 300_000_000_000, usagePercent: 60.0 },
    updatedAt: "2026-12-26T06:00:00.000Z",
  };
  const heartbeats = [];
  const polls = [];
  const polled = deferred();
  const client = {
    async sendHeartbeat(payload) {
      heartbeats.push(payload);
      return { protocolVersion: 2 };
    },
    async pollWorkerTasks(payload) {
      polls.push(payload);
      polled.resolve();
      return { protocolVersion: 2, tasks: [], attempts: [] };
    },
    async finishAttemptWithRetry() {},
  };
  const daemon = startAgentDaemon(
    client,
    "desktop",
    async (command) => {
      if (command === "collect_system_resources") return sample;
      throw new Error(`unexpected command: ${command}`);
    },
    5000,
  );
  try {
    await within(polled.promise);
  } finally {
    await daemon.stopAndDrain();
  }
  assert.deepEqual(heartbeats[0].systemResources, sample);
  assert.deepEqual(polls[0].systemResources, sample);
});

test("desktop runs concurrent attempts when maxConcurrency > 1 and skips poll when slots are full", async () => {
  const firstStarted = deferred();
  const secondStarted = deferred();
  const releaseBoth = deferred();
  const busyHeartbeat = deferred();
  const polls = [];
  const heartbeats = [];
  const attemptIds = ["a-1", "a-2"];
  let pollCount = 0;

  const client = {
    async sendHeartbeat(payload) {
      heartbeats.push(payload);
      if (payload.status === "busy" && payload.availableSlots === 0) {
        busyHeartbeat.resolve();
      }
      return { protocolVersion: 2 };
    },
    async pollWorkerTasks(payload) {
      polls.push(payload);
      pollCount += 1;
      if (pollCount === 1) {
        return {
          protocolVersion: 2,
          recommendedPollIntervalMs: 500,
          tasks: [
            { id: "t-1", title: "Task 1" },
            { id: "t-2", title: "Task 2" },
          ],
          attempts: [
            makeLease({ attemptId: attemptIds[0], taskId: "t-1", workingDirectory }),
            makeLease({ attemptId: attemptIds[1], taskId: "t-2", workingDirectory }),
          ],
        };
      }
      return { protocolVersion: 2, tasks: [], attempts: [] };
    },
    async heartbeatAttempt() { return {}; },
    async finishAttemptWithRetry() {},
  };
  const invoke = async (command, args) => {
    if (command === "collect_system_resources") {
      return { cpu: { cores: 4, usagePercent: 10, loadAvg: [0.4] }, updatedAt: new Date().toISOString() };
    }
    if (command === "validate_leased_working_directory") return args.workingDir === workingDirectory;
    if (command === "run_leased_agent_attempt") {
      if (args.request.attemptId === attemptIds[0]) firstStarted.resolve();
      if (args.request.attemptId === attemptIds[1]) secondStarted.resolve();
      await releaseBoth.promise;
      return completed;
    }
    throw new Error(`unexpected command: ${command}`);
  };
  const daemon = startAgentDaemon(client, "desktop", invoke, 5000, undefined, { maxConcurrency: 2 });
  try {
    await within(Promise.all([firstStarted.promise, secondStarted.promise]));
    await within(busyHeartbeat.promise);
    assert.equal(polls.length, 1);
    assert.equal(polls[0].capabilities.concurrentAttempts, true);
    assert.equal(polls[0].maxConcurrency, 2);
    assert.equal(polls[0].availableSlots, 2);
    const busy = heartbeats.find((h) => h.status === "busy");
    assert.ok(busy);
    assert.equal(busy.availableSlots, 0);
    assert.deepEqual([...busy.activeAttemptIds].sort(), attemptIds);
  } finally {
    releaseBoth.resolve();
    await daemon.stopAndDrain();
  }
});

test("desktop injects Task ID, task_complete guidance, and DoD retry warning when DoDs are present", async () => {
  const requests = [];
  await runLeasedAttempt({
    async heartbeatAttempt() { return {}; },
    async finishAttemptWithRetry() { return {}; },
  }, "desktop", {
    ...task,
    dods: [{ text: "Verify output", completed: false }],
  }, makeLease({
    workingDirectory,
    aiAgent: "claude",
    retryContext: { kind: "dod", attempt: 2, maxAttempts: 4, incompleteDods: ["Verify output"] },
  }), (command, args) => {
    if (command === "validate_leased_working_directory") return Promise.resolve(args.workingDir === workingDirectory);
    requests.push(args.request);
    return Promise.resolve(completed);
  }, new AbortController().signal);
  assert.equal(requests.length, 1);
  assert.match(requests[0].prompt, /^🚨 \[DoD Retry 2\/4\]/);
  assert.match(requests[0].prompt, /Task ID: task-one/);
  assert.match(requests[0].prompt, /task_complete\(id: "task-one"/);
});
