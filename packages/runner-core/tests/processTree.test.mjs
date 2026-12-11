import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { win32 } from "node:path";
import test from "node:test";
import {
  observeChildProcessExit,
  terminateProcessTree,
} from "../dist/processTree.js";

test("POSIX termination targets the process group and falls back on ESRCH", () => {
  const pid = process.pid + 1;
  const calls = [];
  const options = {
    platform: "linux",
    killFn(target, signal) {
      calls.push([target, signal]);
    },
  };

  assert.equal(terminateProcessTree(pid, undefined, options), true);
  assert.deepEqual(calls, [[-pid, "SIGTERM"]]);

  calls.length = 0;
  assert.equal(
    terminateProcessTree(pid, "SIGKILL", {
      ...options,
      killFn(target, signal) {
        options.killFn(target, signal);
        if (target < 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
    }),
    true,
  );
  assert.deepEqual(calls, [[-pid, "SIGKILL"], [pid, "SIGKILL"]]);

  assert.equal(
    terminateProcessTree(pid, "SIGTERM", {
      ...options,
      killFn(target) {
        assert.equal(target, -pid);
        throw Object.assign(new Error("forbidden"), { code: "EPERM" });
      },
    }),
    false,
  );
  assert.equal(terminateProcessTree(pid, "SIGTERM", {
    ...options,
    killFn() { throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
  }), false);
});

test("Windows termination uses taskkill and falls back when spawning fails", () => {
  const pid = process.pid + 1;
  const commands = [];
  const calls = [];
  const options = {
    platform: "win32",
    spawnSyncFn(...args) {
      commands.push(args);
      return { status: 0 };
    },
    killFn(...args) {
      calls.push(args);
    },
  };

  assert.equal(terminateProcessTree(pid, "SIGKILL", options), true);
  assert.equal(terminateProcessTree(pid, "SIGTERM", options), true);
  const root = process.env.SystemRoot;
  const executable = root && win32.isAbsolute(root) ? win32.join(root, "System32", "taskkill.exe") : "taskkill";
  const taskkillOptions = { stdio: "ignore", windowsHide: true, timeout: 2_000 };
  assert.deepEqual(commands, [
    [executable, ["/PID", String(pid), "/T", "/F"], taskkillOptions],
    [executable, ["/PID", String(pid), "/T"], taskkillOptions],
  ]);
  const retries = [];
  assert.equal(terminateProcessTree(pid, "SIGTERM", {
    ...options,
    spawnSyncFn(_, args) {
      retries.push(args);
      return { status: args.includes("/F") ? 0 : 1 };
    },
  }), true);
  assert.deepEqual(retries, [["/PID", String(pid), "/T"], ["/PID", String(pid), "/T", "/F"]]);
  assert.deepEqual(calls, []);
  assert.equal(terminateProcessTree(pid, "SIGTERM", {
    ...options,
    spawnSyncFn(_, args) {
      return args.includes("/F") ? { status: 0 } : { status: null, error: new Error("timeout") };
    },
  }), true);
  assert.deepEqual(calls, []);
  assert.equal(terminateProcessTree(pid, "SIGTERM", {
    ...options,
    spawnSyncFn: () => ({ status: 1 }),
  }), true);
  assert.deepEqual(calls, [[pid, "SIGTERM"]]);
  calls.length = 0;
  assert.equal(terminateProcessTree(pid, "SIGTERM", {
    ...options,
    spawnSyncFn: () => ({ status: null, error: new Error("missing") }),
  }), true);
  assert.deepEqual(calls, [[pid, "SIGTERM"]]);
  assert.equal(terminateProcessTree(pid, "SIGTERM", {
    ...options,
    spawnSyncFn() { throw new Error("could not spawn"); },
    killFn: () => false,
  }), false);
});

test("termination refuses missing, invalid, and own process IDs", () => {
  const calls = [];
  const options = {
    killFn: (...args) => calls.push(args),
    spawnSyncFn: (...args) => calls.push(args),
  };
  for (const platform of ["linux", "win32"]) {
    for (const pid of [undefined, null, 0, -1, 1.5, Infinity, process.pid]) {
      assert.equal(terminateProcessTree(pid, undefined, { ...options, platform }), false);
    }
  }
  assert.deepEqual(calls, []);
});

test("a startup error finalizes once even if exit and close follow", () => {
  const child = new EventEmitter();
  const results = [];
  observeChildProcessExit(child, { onExit: (result) => results.push(result) });

  const error = new Error("spawn failed");
  child.emit("error", error);
  child.emit("exit", 1, null);
  child.emit("close", 1, null);

  assert.deepEqual(results, [{ code: null, signal: null, stopReason: "startup_error", error }]);
});

test("stop sends TERM, escalates to KILL, and preserves the first requested reason", async () => {
  const child = new EventEmitter();
  const signals = [];
  const results = [];
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  const controller = observeChildProcessExit(child, {
    graceMs: 5,
    onExit(result) {
      results.push(result);
      resolveExit();
    },
    stopTree(signal) {
      signals.push(signal);
      if (signal === "SIGKILL" && signals.length === 2) child.emit("exit", null, signal);
    },
  });
  assert.equal(controller.isStopping(), false);
  controller.requestStop("watchdog");
  controller.requestStop("worker_shutdown");
  assert.equal(controller.isStopping(), true);
  assert.deepEqual(signals, ["SIGTERM"]);

  await exited;
  child.emit("close", null, "SIGKILL");
  controller.requestStop("user_abort");

  assert.deepEqual(signals, ["SIGTERM", "SIGKILL", "SIGKILL", "SIGKILL"]);
  assert.deepEqual(results, [{ code: null, signal: "SIGKILL", stopReason: "watchdog" }]);
});

test("close finalizes after exit and keeps the observed exit status", async () => {
  const child = new EventEmitter();
  const signals = [];
  const results = [];
  observeChildProcessExit(child, {
    graceMs: 5,
    onExit: (result) => results.push(result),
    stopTree: (signal) => signals.push(signal),
  });

  child.emit("exit", 0, null);
  assert.deepEqual(results, []);
  child.emit("close", 0, null);
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 15));

  assert.deepEqual(signals, ["SIGKILL"]);
  assert.deepEqual(results, [{ code: 0, signal: null, stopReason: "normal" }]);
});

test("the exit drain timer finalizes even when close never arrives", async () => {
  const child = new EventEmitter();
  const destroyed = [];
  child.stdout = { destroy: () => destroyed.push("stdout") };
  child.stderr = { destroy: () => destroyed.push("stderr") };
  const signals = [];
  let resolveExit;
  const result = new Promise((resolve) => { resolveExit = resolve; });
  observeChildProcessExit(child, {
    graceMs: 5,
    onExit: resolveExit,
    stopTree: (signal) => signals.push(signal),
  });

  child.emit("exit", 7, null);
  assert.deepEqual(await result, { code: 7, signal: null, stopReason: "normal" });
  assert.deepEqual(destroyed, ["stdout", "stderr"]);
  assert.deepEqual(signals, ["SIGKILL", "SIGKILL"]);
});

test("a shutdown-hook error still allows close to finalize with the observed signal", () => {
  const child = new EventEmitter();
  const results = [];
  const error = new Error("signal failed");
  const observer = observeChildProcessExit(child, {
    onExit: (result) => results.push(result),
    stopTree() { throw error; },
  });

  observer.requestStop("user_abort");
  child.emit("close", null, "SIGTERM");
  child.emit("error", new Error("late error"));
  assert.deepEqual(results, [
    { code: null, signal: "SIGTERM", stopReason: "user_abort", error },
  ]);
});

test("a hard timeout kills descendants holding stdout open and finalizes once", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (context) => {
  const grandchildCode = [
    'process.on("SIGTERM", () => {});',
    'process.stdout.write("ready\\n");',
    "setInterval(() => {}, 1_000);",
  ].join("\n");
  const childCode = [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { stdio: ["ignore", "inherit", "inherit"] });`,
    "setInterval(() => {}, 1_000);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", childCode], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const close = once(child, "close");
  let closed = false;
  child.once("close", () => { closed = true; });
  context.after(() => {
    if (!closed) terminateProcessTree(child.pid, "SIGKILL");
  });

  const results = [];
  let resolveExit;
  const result = new Promise((resolve) => { resolveExit = resolve; });
  const controller = observeChildProcessExit(child, {
    onExit(exit) {
      results.push(exit);
      resolveExit(exit);
    },
    graceMs: 500,
  });
  const [data] = await Promise.race([
    once(child.stdout, "data"),
    close.then(() => assert.fail("child closed before the grandchild was ready")),
  ]);
  assert.match(data.toString(), /ready/);
  controller.requestStop("hard_timeout");

  assert.deepEqual(await result, { code: null, signal: "SIGTERM", stopReason: "hard_timeout" });
  assert.deepEqual(await close, [null, "SIGTERM"]);
  assert.equal(results.length, 1);
});
