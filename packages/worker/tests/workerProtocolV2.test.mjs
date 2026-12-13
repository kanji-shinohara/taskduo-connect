import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { TaskDuoClient, TaskDuoHttpError } from "@taskduo/sdk";
import { buildAgentCommand, buildWorkerTaskPrompt, getAgentSpawnEnv, WorkerRunner } from "../dist/index.js";

const task = { id: "task-1", title: "Leased test", dods: [{ text: "Verify", completed: false }] };
const lease = {
  taskId: task.id, attemptId: "attempt-1", attemptNo: 1, leaseToken: "lease-fixture",
  fenceVersion: 2, aiAgent: "test-runner", heartbeatIntervalMs: 10, timeoutSec: 5,
  leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
};

function fixture(t, body, streamFormat) {
  const dir = mkdtempSync(join(tmpdir(), "attempt-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skill = join(dir, "skill");
  mkdirSync(skill);
  writeFileSync(join(skill, "runner.json"), JSON.stringify({
    schemaVersion: 1, id: lease.aiAgent, displayName: "Test Runner", runtime: "node", entry: "cli.mjs",
    ...(streamFormat && { capabilities: { streamFormat } }),
  }));
  if (body) writeFileSync(join(skill, "cli.mjs"), body);
  const last = process.env.TASKDUO_SKILL_RUNNERS_DIR;
  process.env.TASKDUO_SKILL_RUNNERS_DIR = dir;
  t.after(() => {
    if (last === undefined) delete process.env.TASKDUO_SKILL_RUNNERS_DIR;
    else process.env.TASKDUO_SKILL_RUNNERS_DIR = last;
  });
  return { dir, task: { ...task, project: { localPath: dir } } };
}

function setup(overrides = {}, options = {}) {
  const calls = { polls: [], beats: [], finishes: [], legacy: [] };
  const client = {
    pollWorkerTasks: async (payload) => {
      calls.polls.push(payload);
      return { tasks: [] };
    },
    heartbeatAttempt: async (id, payload) => { calls.beats.push({ id, payload }); return {}; },
    finishAttemptWithRetry: async (id, payload) => { calls.finishes.push({ id, payload }); return {}; },
    startTask: async (...args) => { calls.legacy.push(args); },
    getTask: async (...args) => { calls.legacy.push(args); return { status: "ai_in_progress" }; },
    updateTask: async (...args) => { calls.legacy.push(args); },
    completeTask: async (...args) => { calls.legacy.push(args); },
    ...overrides,
  };
  const runner = new WorkerRunner({ client, workerName: "fixture", pollIntervalMs: 5, ...options });
  runner.updateAgentHealth = async () => {};
  runner.updateWorkerCredits = async () => {};
  runner.collectSystemResources = async () => { runner.cachedSystemResources = { updatedAt: "now" }; };
  return { runner, client, calls };
}

async function until(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("Timed out waiting for attempt activity");
}

test("v2 poll advertises capabilities and a fresh claim ID; attempt finishes with structured facts", async (t) => {
  const keyNames = ["TASKDUO_API_KEY", "TASKDUO_SERVER_TOKEN", "GITHUB_TOKEN", "AWS_SESSION_TOKEN"];
  const saved = keyNames.map((key) => process.env[key]);
  for (const key of keyNames) process.env[key] = "fixture-value";
  t.after(() => keyNames.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }));
  const data = fixture(t, `
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    if (prompt.includes("call task_complete")) process.exit(32);
    if (${JSON.stringify(keyNames)}.some((name) => name in process.env)) process.exit(33);
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text",
      text: [process.env.TASKDUO_AUTONOMOUS, process.env.TASKDUO_TASK_ID, process.env.TASKDUO_ATTEMPT_ID, process.env.TASKDUO_LEASE_MODE].join(":")
    }] } }));
    console.error("diagnostic");
    await new Promise(resolve => setTimeout(resolve, 120));
  `);
  const { runner, client, calls } = setup();
  const leased = { ...lease, aiAgent: "TEST-RUNNER" };
  client.pollWorkerTasks = async (payload) => {
    calls.polls.push(payload);
    return calls.polls.length === 1 ? { tasks: [data.task], attempts: [leased] } : { tasks: [] };
  };
  const running = runner.start();
  try {
    await until(() => calls.polls.length >= 2 && calls.finishes.length === 1);
  } finally {
    runner.stop();
    await running;
  }
  assert.equal(calls.polls[0].protocolVersion, 2);
  assert.deepEqual(calls.polls[0].capabilities, {
    attemptLease: true, structuredFinish: true, processTreeKill: true, remotePostcheck: false,
  });
  assert.match(calls.polls[0].claimRequestId, /^[\da-f-]{36}$/);
  assert.notEqual(calls.polls[0].claimRequestId, calls.polls[1].claimRequestId);
  const beat = calls.beats.find(({ payload }) => payload.lastOutputAt && payload.outputBytes > 0);
  assert.equal(beat.id, lease.attemptId);
  assert.equal(beat.payload.workerName, "fixture");
  assert.equal(beat.payload.leaseToken, lease.leaseToken);
  assert.equal(beat.payload.fenceVersion, lease.fenceVersion);
  assert.deepEqual(beat.payload.systemResources, { updatedAt: "now" });
  const [{ id, payload }] = calls.finishes;
  assert.equal(id, lease.attemptId);
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.signal, null);
  assert.equal(payload.stopReason, "normal");
  assert.match(payload.finishRequestId, /^[\da-f-]{36}$/);
  assert.equal(payload.finalText, "1:task-1:attempt-1:v2");
  assert.match(payload.outputLog, /diagnostic/);
  assert.ok(payload.streamEvents.some((event) => event.kind === "text" && event.text === payload.finalText));
  assert.deepEqual(payload.observedFailure, { failed: false, category: null });
  assert.deepEqual(calls.legacy, []);
});

for (const [scenario, reason] of [
  ["cancellation", "user_abort"],
  ["stale response", "watchdog"],
  ["HTTP 409", "watchdog"],
  ["shutdown", "worker_shutdown"],
]) {
  test(`active child tree stops on ${scenario} and heartbeats last through finish`, { skip: process.platform === "win32" }, async (t) => {
    const data = fixture(t, `
      import { spawn } from "node:child_process";
      const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
      const exitWithSignal = () => process.kill(process.pid, "SIGUSR2");
      process.on("SIGTERM", () => {
        if (descendant.exitCode !== null || descendant.signalCode !== null) exitWithSignal();
        else descendant.once("exit", exitWithSignal);
      });
      console.log("ready");
      setInterval(() => {}, 1000);
    `);
    const { runner, client, calls } = setup();
    let ready = false;
    let beatCountAtFinish;
    client.heartbeatAttempt = async (_id, payload) => {
      calls.beats.push(payload);
      if (!payload.outputBytes) return {};
      ready = true;
      if (reason === "user_abort") return { cancelRequested: true };
      if (scenario === "HTTP 409") throw new TaskDuoHttpError("Stale lease", 409, "Conflict", "/heartbeat");
      if (scenario === "stale response") return { stale: true };
      return {};
    };
    client.finishAttemptWithRetry = async (id, payload) => {
      beatCountAtFinish = calls.beats.length;
      await delay(45);
      calls.finishes.push({ id, payload });
    };
    const running = runner.executeLeasedAttempt(data.task, lease);
    try {
      await until(() => ready);
      if (reason === "worker_shutdown") runner.stop();
    } finally {
      await running;
    }
    const [{ payload }] = calls.finishes;
    assert.equal(payload.exitCode, null);
    assert.equal(payload.signal, "SIGUSR2");
    assert.equal(payload.stopReason, reason);
    assert.ok(calls.beats.length > beatCountAtFinish);
    const stoppedBeats = calls.beats.length;
    await delay(25);
    assert.equal(calls.beats.length, stoppedBeats);
    assert.deepEqual(calls.legacy, []);
  });
}

test("missing project working directory is finished as a startup error", async (t) => {
  const { dir } = fixture(t, 'throw new Error("must not run");');
  const { runner, calls } = setup();
  await runner.executeLeasedAttempt({ ...task, project: { localPath: join(dir, "missing") } }, lease);
  const [{ payload }] = calls.finishes;
  assert.equal(payload.stopReason, "startup_error");
  assert.equal(payload.exitCode, null);
  assert.deepEqual(payload.observedFailure, { failed: true, category: "working_dir_missing" });
  assert.deepEqual(calls.legacy, []);
});

test("unknown and unavailable dynamic runners are rejected; Kiro defers default/auto selection", (t) => {
  fixture(t);
  assert.throws(() => buildAgentCommand("alien", { prompt: "test" }), { code: "UNSUPPORTED_RUNNER" });
  assert.throws(() => buildAgentCommand("TEST-RUNNER", { prompt: "test" }), /UNSUPPORTED_RUNNER.*Entry script not found/);
  for (const model of ["auto", "default", ""]) {
    const config = buildAgentCommand("kiro-cli", { prompt: "test", model });
    assert.deepEqual(config.args.slice(0, 3), ["chat", "--no-interactive", "--trust-all-tools"]);
    assert.ok(!config.args.includes("--model"));
  }
  assert.equal(getAgentSpawnEnv({ TASKDUO_AUTONOMOUS: "0" }).TASKDUO_AUTONOMOUS, "1");
  assert.doesNotMatch(buildWorkerTaskPrompt(task, "claude", true), /task_complete/);
  assert.match(buildWorkerTaskPrompt(task, "claude"), /task_complete/);
});

test("postcheck hashes local files, rejects traversal and symlinks, captures command and timeout results", async (t) => {
  const { dir, task: localTask } = fixture(t, 'console.log("executed");');
  const outside = mkdtempSync(join(tmpdir(), "attempt-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(dir, "artifact.txt"), "artifact");
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "result.txt"), "artifact");
  writeFileSync(join(outside, "outside.txt"), "outside");
  const requiredFiles = [
    "artifact.txt", "nested/result.txt", "missing", "nested", "nested/../artifact.txt",
    "../" + outside.split(/[\\/]/).at(-1) + "/outside.txt",
  ];
  if (process.platform !== "win32") {
    symlinkSync(outside, join(dir, "link"));
    symlinkSync(join(dir, "artifact.txt"), join(dir, "linked-artifact.txt"));
    requiredFiles.push("link/outside.txt", "linked-artifact.txt");
  }
  const { runner, calls } = setup({}, { allowRemotePostcheck: true, postcheckRegistry: {
    verify: { executable: process.execPath, args: ["-e", "console.log('verified');console.error('x'.repeat(5000))"] },
    hang: { executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
  } });
  await runner.executeLeasedAttempt(localTask, {
    ...lease, postcheckSpec: { requiredFiles, timeoutSec: 0.35, checks: [{ id: "verify" }, { id: "hang" }] },
  });
  const [{ payload: { remotePostcheckResult: result } }] = calls.finishes;
  assert.equal(result.passed, false);
  const digest = createHash("sha256").update("artifact").digest("hex");
  assert.deepEqual({ ...result.artifactHashes }, { "artifact.txt": digest, "nested/result.txt": digest });
  assert.deepEqual(result.missingFiles, requiredFiles.slice(2));
  assert.equal(result.commandResults[0].exitCode, 0);
  assert.match(result.commandResults[0].stdoutTail, /verified/);
  assert.equal(Buffer.byteLength(result.commandResults[0].stderrTail), 4096);
  assert.equal(result.commandResults[0].passed, true);
  assert.equal(result.commandResults[1].passed, false);
  if (process.platform !== "win32") assert.equal(result.commandResults[1].exitCode, null);
});

test("transient finish errors retry an identical request without legacy task mutations", async (t) => {
  const data = fixture(t, 'console.log("finished");');
  const { runner, client, calls } = setup();
  const requests = [];
  const sdk = new TaskDuoClient({ baseUrl: "https://example.test" });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(init.body);
    if (requests.length === 1) return new Response(null, { status: 503 });
    if (requests.length === 2) throw new TypeError("fetch failed");
    return Response.json({ ok: true });
  });
  client.finishAttemptWithRetry = (id, payload) => sdk.finishAttemptWithRetry(id, payload, { sleep: async () => {} });
  await runner.executeLeasedAttempt(data.task, lease);
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests).size, 1);
  assert.deepEqual(calls.legacy, []);
});

test("legacy reporter retries after the child exits without overwriting the task", async (t) => {
  const data = fixture(t, 'console.log("finished");');
  const { runner, client, calls } = setup();
  let reports = 0;
  client.completeTask = async () => {
    if (++reports === 1) throw new TypeError("fetch failed");
  };
  await runner.executeTask({ ...data.task, aiAgent: lease.aiAgent });
  assert.equal(reports, 2);
  assert.ok(calls.legacy.every((args) => args[1]?.status !== "ai_error"));
});

test("hard timeout finishes with the real exit details and timeout facts", async (t) => {
  const data = fixture(t, 'setInterval(() => {}, 1000);');
  const { runner, calls } = setup();
  await runner.executeLeasedAttempt(data.task, { ...lease, timeoutSec: 0.1 });
  const [{ payload }] = calls.finishes;
  assert.equal(payload.stopReason, "hard_timeout");
  if (process.platform !== "win32") {
    assert.equal(payload.exitCode, null);
    assert.equal(payload.signal, "SIGTERM");
  }
  assert.deepEqual(payload.observedFailure, { failed: true, category: "timeout" });
  assert.deepEqual(calls.legacy, []);
});

test("an attempts-only response fetches task details and never calls legacy completion", async (t) => {
  const data = fixture(t, 'console.log("leased without embedded task");');
  const { runner, client, calls } = setup();
  const lookups = [];
  client.getTask = async (id) => { lookups.push(id); return data.task; };
  client.pollWorkerTasks = async () => ({ protocolVersion: 2, tasks: [], attempts: [lease] });
  client.finishAttemptWithRetry = async (id, payload) => {
    calls.finishes.push({ id, payload });
    runner.stop();
  };
  await runner.start();
  assert.deepEqual(lookups, [task.id]);
  assert.equal(calls.finishes[0].payload.finalText, "leased without embedded task");
  assert.deepEqual(calls.legacy, []);
});

test("lost finish reports are left for lease expiry even if execution failed", async (t) => {
  const data = fixture(t, `
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "Invalid model selection" } }));
    process.exitCode = 17;
  `);
  const { runner, client, calls } = setup();
  client.finishAttemptWithRetry = async (id, payload) => {
    calls.finishes.push({ id, payload });
    throw new TypeError("fetch failed");
  };
  await runner.executeLeasedAttempt(data.task, lease);
  const [{ payload }] = calls.finishes;
  assert.equal(payload.exitCode, 17);
  assert.deepEqual(payload.observedFailure, { failed: true, category: "model_invalid" });
  assert.equal(payload.streamEvents.at(-1).kind, "error");
  assert.deepEqual(calls.legacy, []);
});

test("legacy path refuses to spawn in a configured path that is a file", async (t) => {
  const data = fixture(t, 'throw new Error("must not run");');
  const localPath = join(data.dir, "file");
  writeFileSync(localPath, "");
  const { runner, calls } = setup();
  await runner.executeTask({ ...task, aiAgent: lease.aiAgent, project: { localPath } });
  assert.equal(calls.legacy[1][1].status, "ai_error");
  assert.match(calls.legacy[1][1].result, /WORKING_DIR_MISSING/);
  assert.deepEqual(calls.finishes, []);
});

test("heartbeat cancellation also stops an active postcheck command", async (t) => {
  const data = fixture(t, 'console.log("agent done");');
  const { runner, client, calls } = setup({}, { allowRemotePostcheck: true, postcheckRegistry: {
    hang: { executable: process.execPath, args: ["-e", "require('fs').writeFileSync('postcheck-ready',''); setInterval(() => {}, 1000)"] },
  } });
  client.heartbeatAttempt = async () => ({
    cancelRequested: existsSync(join(data.dir, "postcheck-ready")),
  });
  await runner.executeLeasedAttempt(data.task, {
    ...lease, postcheckSpec: {
      timeoutSec: 1,
      checks: [{ id: "hang" }],
    },
  });
  const [{ payload }] = calls.finishes;
  assert.equal(payload.stopReason, "user_abort");
  assert.deepEqual(payload.observedFailure, { failed: true, category: "cancelled" });
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.remotePostcheckResult.commandResults[0].passed, false);
  assert.deepEqual(calls.legacy, []);
});

test("queued leases get heartbeats and cancellation before their turn", async (t) => {
  const data = fixture(t, `
    if (process.env.TASKDUO_ATTEMPT_ID === "attempt-2") {
      throw new Error("A cancelled queued attempt must never spawn");
    }
    await new Promise((resolve) => setTimeout(resolve, 140));
    console.log("first attempt done");
  `);
  const { runner, client, calls } = setup();
  const second = { ...lease, attemptId: "attempt-2", taskId: "task-2" };
  const events = [];
  client.pollWorkerTasks = async () => ({
    tasks: [data.task, { ...data.task, id: second.taskId }],
    attempts: [lease, second],
  });
  client.heartbeatAttempt = async (id) => {
    events.push(`heartbeat:${id}`);
    return { cancelRequested: id === second.attemptId };
  };
  client.finishAttemptWithRetry = async (id, payload) => {
    events.push(`finish:${id}`);
    calls.finishes.push({ id, payload });
    if (id === second.attemptId) runner.stop();
  };
  await runner.start();
  assert.ok(events.indexOf("heartbeat:attempt-2") < events.indexOf("finish:attempt-1"));
  assert.equal(calls.finishes[0].payload.finalText, "first attempt done");
  const { payload } = calls.finishes[1];
  assert.equal(payload.stopReason, "user_abort");
  assert.equal(payload.exitCode, null);
  assert.equal(payload.outputLog, "");
  assert.deepEqual(calls.legacy, []);
});

test("a legacy poll with empty attempts runs every claimed task", async () => {
  const tasks = [task, { ...task, id: "another-task" }];
  for (const protocolVersion of [undefined, 1, 2, 3]) {
    const { runner, calls } = setup({
      pollWorkerTasks: async () => ({ protocolVersion, attempts: [], tasks }),
    });
    runner.executeTask = async (legacyTask) => { calls.legacy.push(legacyTask); };
    await runner.poll();
    assert.deepEqual(calls.legacy, protocolVersion === undefined || protocolVersion === 1 ? tasks : []);
  }
});

test("a legacy batch returns its unstarted claims when stopped between tasks", async () => {
  const pending = { ...task, id: "another-task" };
  const { runner, calls } = setup({
    pollWorkerTasks: async () => ({ protocolVersion: 1, attempts: [], tasks: [task, pending] }),
  });
  runner.executeTask = async (claimedTask) => {
    assert.equal(claimedTask.id, task.id);
    runner.stop();
  };
  await runner.poll();
  assert.deepEqual(calls.legacy, [[pending.id, { status: "ai_todo", worker: null }]]);
});

for (const [lookup, taskForAttempt] of [
  ["tasks/task-1", undefined],
  ["projects", { ...task, projectId: "project-1" }],
]) {
  test(`shutdown aborts ${lookup} and prevents retries after draining`, async (t) => {
    const sdk = new TaskDuoClient({ baseUrl: "https://example.test" });
    const signals = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url, `https://example.test/api/${lookup}`);
      signals.push(options.signal);
      return new Response("Service unavailable", { status: 503 });
    });
    const { runner, calls } = setup({
      getTask: sdk.getTask.bind(sdk),
      listProjects: sdk.listProjects.bind(sdk),
    });
    const running = runner.executeLeasedAttempt(taskForAttempt, lease);
    await until(() => signals.length > 0 || calls.finishes.length > 0);
    await runner.stopAndDrain();
    await running;
    assert.equal(calls.finishes[0].payload.stopReason, "worker_shutdown");
    await delay(550);
    assert.equal(signals.length, 1);
  });
}

test("poll retries retain claim IDs until success or a definitive client error", async () => {
  const claims = [];
  const replies = [
    new TypeError("fetch failed"),
    new TaskDuoHttpError("Unavailable", 503, "Unavailable", "/poll"),
    new TaskDuoHttpError("Timed out", 408, "Timeout", "/poll"),
    new TaskDuoHttpError("Too early", 425, "Too Early", "/poll"),
    new TaskDuoHttpError("Rejected", 400, "Bad Request", "/poll"),
    {},
    {},
  ];
  const { runner } = setup({ pollWorkerTasks: async (payload) => {
    claims.push(payload.claimRequestId);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  } });
  for (let i = 0; i < 7; i++) await runner.poll();
  assert.equal(new Set(claims.slice(0, 5)).size, 1);
  assert.equal(new Set(claims.slice(4)).size, 3);
});

test("stopAndDrain waits for a late poll and releases all its leases before returning", async (t) => {
  const data = fixture(t, 'throw new Error("must not spawn after stop");');
  let deliverPoll;
  let finish;
  const finishing = new Promise((resolve) => { finish = resolve; });
  const { runner, client, calls } = setup({
    pollWorkerTasks: () => new Promise((resolve) => { deliverPoll = resolve; }),
  });
  client.finishAttemptWithRetry = async (id, payload, options) => {
    calls.finishes.push({ id, payload, options });
    await finishing;
  };
  const running = runner.start();
  await until(() => Boolean(deliverPoll));
  let drained = false;
  const drain = runner.stopAndDrain().then(() => { drained = true; });
  await delay(10);
  assert.equal(drained, false);
  deliverPoll({ tasks: [data.task], attempts: [lease, { ...lease, attemptId: "attempt-late" }] });
  await until(() => calls.finishes.length === 2);
  assert.equal(drained, false);
  for (const { payload, options } of calls.finishes) {
    assert.equal(payload.stopReason, "worker_shutdown");
    assert.equal(payload.exitCode, null);
    assert.equal(payload.signal, null);
    assert.equal(payload.outputLog, "");
    assert.ok(options.maxTotalMs <= 10_000);
  }
  finish();
  await Promise.all([drain, running]);
  assert.deepEqual(calls.legacy, []);
  assert.deepEqual(calls.beats, []);
});

test("shutdown releases late v1 claims without starting them", async () => {
  let deliverPoll;
  const { runner, calls } = setup({
    pollWorkerTasks: () => new Promise((resolve) => { deliverPoll = resolve; }),
  });
  const poll = runner.poll();
  await until(() => Boolean(deliverPoll));
  const drained = runner.stopAndDrain();
  deliverPoll({ protocolVersion: 1, attempts: [], tasks: [task] });
  await Promise.all([drained, poll]);
  assert.deepEqual(calls.legacy, [[task.id, { status: "ai_todo", worker: null }]]);
  assert.deepEqual(calls.finishes, []);
});

test("expired and queued-expired leases never spawn", async (t) => {
  const data = fixture(t, `
    if (process.env.TASKDUO_ATTEMPT_ID !== "attempt-1") throw new Error("expired attempt spawned");
    await new Promise((resolve) => setTimeout(resolve, 160));
  `);
  const { runner, calls } = setup();
  await runner.executeLeasedAttempt(data.task, {
    ...lease, attemptId: "attempt-expired", leaseExpiresAt: new Date(Date.now() - 100).toISOString(),
  });
  await runner.executeLeasedBatch([data.task], [
    lease, { ...lease, attemptId: "attempt-queued", leaseExpiresAt: new Date(Date.now() + 80).toISOString() },
  ]);
  for (const { payload } of calls.finishes.filter(({ id }) => id !== lease.attemptId)) {
    assert.equal(payload.stopReason, "watchdog");
    assert.equal(payload.exitCode, null);
    assert.equal(payload.outputLog, "");
  }
  assert.equal(calls.finishes.length, 3);
});

test("lease renewal extends execution; a failed heartbeat eventually stops a running child", async (t) => {
  const data = fixture(t, 'console.log("agent active"); setInterval(() => {}, 1000);');
  const { runner, client, calls } = setup();
  const initial = Date.now() + 200;
  const extended = initial + 200;
  client.heartbeatAttempt = async () => Date.now() + 35 < initial
    ? { leaseExpiresAt: new Date(extended).toISOString() }
    : { leaseExpiresAt: new Date(initial).toISOString() };
  await runner.executeLeasedAttempt(data.task, { ...lease, leaseExpiresAt: new Date(initial).toISOString() });
  const [{ payload }] = calls.finishes;
  assert.equal(payload.stopReason, "watchdog");
  assert.match(payload.outputLog, /agent active/);
  assert.ok(Date.parse(payload.finishedAt) >= extended - 5);
});

test("attempt expiry stops a running registered postcheck", async (t) => {
  const data = fixture(t, 'console.log("agent done");');
  const { runner, calls } = setup({}, { allowRemotePostcheck: true, postcheckRegistry: {
    hang: { executable: process.execPath, args: ["-e", "console.log('check active'); setInterval(() => {}, 1000)"] },
  } });
  await runner.executeLeasedAttempt(data.task, {
    ...lease, heartbeatIntervalMs: 25, leaseExpiresAt: new Date(Date.now() + 800).toISOString(),
    postcheckSpec: { checks: [{ id: "hang" }], timeoutSec: 5 },
  });
  const [{ payload }] = calls.finishes;
  assert.equal(payload.stopReason, "watchdog");
  assert.equal(payload.exitCode, 0);
  assert.match(payload.remotePostcheckResult.commandResults[0].stdoutTail, /check active/);
  assert.equal(payload.remotePostcheckResult.passed, false);
});

test("directory context prefers the lease, resolves project names and IDs, and rejects unresolved projects", async (t) => {
  const data = fixture(t, 'console.log(process.cwd());');
  const subdir = join(data.dir, "lease-dir");
  mkdirSync(subdir);
  const { runner, client, calls } = setup();
  client.listProjects = async () => [{ id: "project-1", name: "Project One", localPath: data.dir }];
  await runner.executeLeasedAttempt(data.task, { ...lease, workingDirectory: subdir });
  await runner.executeLeasedAttempt({ ...task, project: "Project One" }, lease);
  await runner.executeLeasedAttempt(task, { ...lease, projectId: "project-1" });
  client.listProjects = async () => [
    { id: "stale-project", name: "Old Project", localPath: join(data.dir, "missing") },
    { id: "project-1", name: "Project One", localPath: data.dir },
  ];
  await runner.executeLeasedAttempt({ ...task, project: "Project One", projectId: "stale-project" }, lease);
  await runner.executeLeasedAttempt({ ...task, project: "Unconfigured Project" }, lease);
  assert.ok(calls.finishes[0].payload.finalText.endsWith("lease-dir"));
  assert.equal(calls.finishes[1].payload.finalText, calls.finishes[2].payload.finalText);
  for (const { payload } of calls.finishes.slice(3)) {
    assert.deepEqual(payload.observedFailure, { failed: true, category: "working_dir_missing" });
    assert.equal(payload.exitCode, null);
  }
});

test("an unassociated leased task requires an explicit working directory", async (t) => {
  fixture(t, 'console.log("unassociated task ran");');
  const { runner, calls } = setup({ getTask: async () => ({ ...task, project: "", projectId: null }) });
  await runner.executeLeasedAttempt(undefined, lease);
  assert.equal(calls.finishes[0].payload.exitCode, null);
  assert.equal(calls.finishes[0].payload.observedFailure.category, "working_dir_missing");
});

test("a lease with a conflicting task project cannot use any working directory", async (t) => {
  const data = fixture(t, 'console.log("must not run");');
  const { runner, calls } = setup();
  for (const taskProject of [{ projectId: "other-project" }, { project: { id: "other-project", localPath: data.dir } }]) {
    await runner.executeLeasedAttempt({ ...data.task, ...taskProject }, {
      ...lease, projectId: "lease-project", workingDirectory: data.dir,
    });
  }
  for (const { payload } of calls.finishes) {
    assert.equal(payload.exitCode, null);
    assert.equal(payload.observedFailure.category, "working_dir_missing");
    assert.match(payload.outputLog, /project.*mismatch/i);
  }
});
test("a mismatched task returned by GET is never run for a lease", async (t) => {
  const data = fixture(t, 'console.log("must not run");');
  const { runner, calls } = setup({ getTask: async () => ({ ...data.task, id: "another-task" }) });
  await runner.executeLeasedAttempt(undefined, lease);
  assert.equal(calls.finishes[0].payload.exitCode, null);
  assert.equal(calls.finishes[0].payload.observedFailure.category, "execution_error");
  assert.match(calls.finishes[0].payload.outputLog, /did not match/);
});

test("postcheck opt-in, fixed executable, typed argv, and minimal environment", async (t) => {
  const data = fixture(t, 'console.log("agent ran");');
  const check = {
    executable: process.execPath,
    args: ["-e", "console.log(JSON.stringify({ arg: process.argv[1], autonomous: process.env.TASKDUO_AUTONOMOUS, secret: process.env.TASKDUO_API_KEY }))", "--"],
    validateArgs: (args) => args.length === 1 && typeof args[0] === "string" && args[0].length < 100,
  };
  const registry = { verify: check, broken: { ...check, validateArgs() { throw new Error("Invalid argument"); } } };
  const { runner: denied, calls: deniedCalls } = setup({}, { allowRemotePostcheck: false, postcheckRegistry: registry });
  await denied.poll();
  assert.equal(deniedCalls.polls[0].capabilities.remotePostcheck, false);
  await denied.executeLeasedAttempt(data.task, { ...lease, postcheckSpec: { checks: [{ id: "verify" }] } });
  assert.equal(deniedCalls.finishes[0].payload.exitCode, null);
  assert.equal(deniedCalls.finishes[0].payload.observedFailure.failed, true);

  const { runner, calls } = setup({}, { allowRemotePostcheck: true, postcheckRegistry: registry });
  await runner.poll();
  assert.equal(calls.polls[0].capabilities.remotePostcheck, true);
  const argument = "literal ; $() &";
  for (const spec of [
    { commands: ["unregistered executable"] },
    { checks: [{ id: "constructor" }] },
    { checks: [{ id: "verify", args: [] }] },
    { checks: [{ id: "broken", args: [argument] }] },
    { checks: [{ id: "verify", args: [argument] }] },
  ]) {
    await runner.executeLeasedAttempt(data.task, { ...lease, postcheckSpec: spec });
  }
  for (const { payload } of calls.finishes.slice(0, 4)) {
    assert.deepEqual(payload.remotePostcheckResult, {
      passed: false, summary: "Rejected unapproved postcheck command",
    });
  }
  const { remotePostcheckResult } = calls.finishes[4].payload;
  assert.equal(remotePostcheckResult.passed, true);
  assert.deepEqual(JSON.parse(remotePostcheckResult.commandResults[0].stdoutTail), {
    arg: argument, autonomous: "1",
  });
});

test("plain stdout examples do not fail attempts, and stderr errors win over conflicting prose", async (t) => {
  const data = fixture(t, `
    console.log(JSON.stringify({ type: "error", message: "Unknown model" }));
    if (process.env.TASKDUO_ATTEMPT_ID === "stderr-attempt") {
      console.error(JSON.stringify({ type: "error", message: "HTTP 429 Rate limited" }));
      console.error("\\u001b[31mred\\u001b[0m");
    }
  `, "plain-text");
  const { runner, calls } = setup({}, { allowRemotePostcheck: true });
  const fileCheck = { requiredFiles: ["skill/runner.json"] };
  await runner.executeLeasedAttempt(data.task, { ...lease, postcheckSpec: fileCheck });
  await runner.executeLeasedAttempt(data.task, { ...lease, attemptId: "stderr-attempt", postcheckSpec: fileCheck });
  assert.deepEqual(calls.finishes[0].payload.observedFailure, { failed: false, category: null });
  assert.equal(calls.finishes[0].payload.remotePostcheckResult.passed, true);
  const { payload } = calls.finishes[1];
  assert.equal(payload.exitCode, 0);
  assert.deepEqual(payload.observedFailure, { failed: true, category: "rate_limited" });
  assert.equal(payload.remotePostcheckResult, undefined);
  assert.doesNotMatch(payload.outputLog, /\u001b/);
});

test("a nonzero CLI exit skips postcheck even without diagnostics", async (t) => {
  const data = fixture(t, "process.exitCode = 1;");
  const { runner, calls } = setup({}, { allowRemotePostcheck: true });
  await runner.executeLeasedAttempt(data.task, {
    ...lease, postcheckSpec: { requiredFiles: ["skill/runner.json"] },
  });
  assert.equal(calls.finishes[0].payload.exitCode, 1);
  assert.equal(calls.finishes[0].payload.remotePostcheckResult, undefined);
});

test("pre-spawn heartbeat must confirm a lease with little time remaining", async (t) => {
  const data = fixture(t, 'console.log("confirmed");');
  const { runner, client, calls } = setup();
  let confirms = 0;
  client.heartbeatAttempt = async () => {
    confirms++;
    return { ok: true, leaseExpiresAt: new Date(Date.now() + 30_000).toISOString() };
  };
  await runner.executeLeasedAttempt(data.task, {
    ...lease, heartbeatIntervalMs: 1_000, leaseExpiresAt: new Date(Date.now() + 200).toISOString(),
  });
  assert.equal(confirms, 1);
  assert.equal(calls.finishes[0].payload.finalText, "confirmed");

  client.heartbeatAttempt = async () => ({ stale: true });
  await runner.executeLeasedAttempt(data.task, {
    ...lease, heartbeatIntervalMs: 1_000, leaseExpiresAt: new Date(Date.now() + 200).toISOString(),
  });
  assert.equal(calls.finishes[1].payload.stopReason, "watchdog");
  assert.equal(calls.finishes[1].payload.outputLog, "");

  client.heartbeatAttempt = async () => ({ ok: false, leaseExpiresAt: new Date(Date.now() + 30_000).toISOString() });
  await runner.executeLeasedAttempt(data.task, {
    ...lease, heartbeatIntervalMs: 1_000, leaseExpiresAt: new Date(Date.now() + 200).toISOString(),
  });
  assert.equal(calls.finishes[2].payload.stopReason, "watchdog");
  assert.equal(calls.finishes[2].payload.outputLog, "");
});

test("a backward wall clock jump cannot extend a running attempt", async (t) => {
  const data = fixture(t, 'console.log("agent active"); setInterval(() => {}, 1000);');
  const { runner, client, calls } = setup();
  const realNow = Date.now;
  let wallOffset = 0;
  const start = performance.now();
  t.mock.method(Date, "now", () => realNow() + wallOffset);
  client.heartbeatAttempt = async (_id, payload) => {
    if (payload.outputBytes) wallOffset = -60 * 60 * 1000;
    return {};
  };
  await runner.executeLeasedAttempt(data.task, {
    ...lease, leaseExpiresAt: new Date(realNow() + 340).toISOString(), timeoutSec: 2,
  });
  assert.equal(wallOffset, -60 * 60 * 1000);
  assert.equal(calls.finishes[0].payload.stopReason, "watchdog");
  assert.ok(performance.now() - start < 1_500);
});

test("live log accumulation keeps its UTF-8 head, tail, and structured diagnostics", async (t) => {
  const data = fixture(t, `
    console.log("begin log");
    for (let i = 0; i < 950; i++) console.log("日本語".repeat(95));
    console.log("end log");
    console.error(JSON.stringify({ type: "error", code: 429, message: "HTTP 429 final diagnostic" }));
  `);
  const { runner, calls } = setup();
  await runner.executeLeasedAttempt(data.task, lease);
  const [{ payload }] = calls.finishes;
  assert.ok(Buffer.byteLength(payload.outputLog, "utf8") <= 384 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") <= 1_500_000);
  assert.match(payload.outputLog, /^begin log/);
  assert.match(payload.outputLog, /Output truncated/);
  assert.match(payload.outputLog, /end log/);
  assert.ok(payload.streamEvents.some(({ kind, errorMessage }) => kind === "error" && /final diagnostic/.test(errorMessage)));
  assert.deepEqual(payload.observedFailure, { failed: true, category: "rate_limited" });
});

test("environment opt-in advertises file-only postchecks; explicit false disables them", async (t) => {
  const key = "TASKDUO_WORKER_ALLOW_REMOTE_POSTCHECK";
  const saved = process.env[key];
  process.env[key] = "1";
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  const enabled = setup();
  const disabled = setup({}, { allowRemotePostcheck: false });
  await enabled.runner.poll();
  await disabled.runner.poll();
  assert.equal(enabled.calls.polls[0].capabilities.remotePostcheck, true);
  assert.equal(disabled.calls.polls[0].capabilities.remotePostcheck, false);
});

for (const attemptScopeToken of [undefined, null, "scope-worker-fixture"]) {
  test(`v2 child receives only the optional attempt scope token (${attemptScopeToken ?? "absent"})`, async (t) => {
    const data = fixture(t, `
      const expected = ${JSON.stringify(attemptScopeToken ?? null)};
      if ((process.env.TASKDUO_ATTEMPT_TOKEN ?? null) !== expected) process.exit(41);
      if (Object.values(process.env).includes("lease-fixture")) process.exit(42);
      if ("TASKDUO_LEASE_TOKEN" in process.env) process.exit(43);
      if (process.env.TASKDUO_ATTEMPT_ID !== "attempt-1") process.exit(44);
      console.log("scope checked");
    `);
    const { runner, calls } = setup();
    await runner.executeLeasedAttempt(data.task, { ...lease, attemptScopeToken });
    assert.equal(calls.finishes.length, 1);
    assert.equal(calls.finishes[0].payload.exitCode, 0);
  });
}


for (const [name, timeoutSec, timeoutMinutes, expected] of [
  ["lease precedence", 12.9, 240, "12s"],
  ["task minimum", undefined, 1, "60s"],
  ["task maximum", undefined, 240, "14400s"],
  ["default", undefined, null, "1800s"],
  ["short lease", 5, 1, null],
]) {
  test(`V2 CLI print timeout: ${name}`, { skip: process.platform === "win32" }, async (t) => {
    const data = fixture(t);
    t.mock.method(os, "homedir", () => data.dir);
    const bin = join(data.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "agy"), `#!/usr/bin/env node
const args = process.argv.slice(2);
const index = args.indexOf("--print-timeout");
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: index < 0 ? "absent" : args[index + 1] }] } }));
`, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    t.after(() => { process.env.PATH = previous; });
    const { runner, calls } = setup();
    await runner.executeLeasedAttempt({ ...data.task, timeoutMinutes }, { ...lease, aiAgent: "agy", timeoutSec });
    assert.equal(calls.finishes[0].payload.exitCode, 0);
    assert.equal(calls.finishes[0].payload.finalText, expected ?? "absent");
  });
}

for (const [timeoutMinutes, expected] of [[1, "60s"], [240, "14400s"], [null, "1800s"], [undefined, "1800s"], [1.5, "1800s"]]) {
  test(`legacy CLI print timeout for ${timeoutMinutes}`, { skip: process.platform === "win32" }, async (t) => {
    const data = fixture(t);
    t.mock.method(os, "homedir", () => data.dir);
    const bin = join(data.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "agy"), `#!/usr/bin/env node
const args = process.argv.slice(2);
const index = args.indexOf("--print-timeout");
if (index < 0 || args[index + 1] !== ${JSON.stringify(expected)}) process.exit(42);
console.log("timeout-ok");
`, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    t.after(() => { process.env.PATH = previous; });
    const { runner, client } = setup();
    let completed = false;
    client.completeTask = async () => { completed = true; };
    await runner.executeTask({ ...data.task, aiAgent: "agy", timeoutMinutes });
    assert.equal(completed, true);
  });
}
