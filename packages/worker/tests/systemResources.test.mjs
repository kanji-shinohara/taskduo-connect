import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import test from "node:test";
import { WorkerRunner } from "../dist/runner.js";

function assertSystemResources(resources) {
  assert.ok(resources, "expected systemResources in the worker payload");
  const { cpu, memory, updatedAt } = resources;
  assert.ok(cpu.model && cpu.model === cpu.model.trim());
  assert.ok(Number.isInteger(cpu.cores) && cpu.cores >= 0);
  assert.ok(cpu.usagePercent >= 0 && cpu.usagePercent <= 100);
  assert.equal(cpu.loadAvg.length, 3);
  assert.ok(cpu.loadAvg.every(Number.isFinite));
  assert.ok(memory.totalBytes > 0);
  assert.ok(memory.freeBytes >= 0 && memory.usedBytes >= 0);
  assert.equal(memory.freeBytes + memory.usedBytes, memory.totalBytes);
  assert.equal(
    memory.usagePercent,
    Math.round((memory.usedBytes / memory.totalBytes) * 1000) / 10,
  );
  assert.equal(new Date(updatedAt).toISOString(), updatedAt);
}

function mockPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("pollWorkerTasks includes system resources", async () => {
  let payload;
  const runner = new WorkerRunner({
    workerName: "test-worker",
    pollIntervalMs: 1,
    client: {
      pollWorkerTasks: async (request) => {
        payload = request;
        runner.stop();
        return { tasks: [] };
      },
    },
  });
  runner.updateAgentHealth = async () => {};
  runner.updateWorkerCredits = async () => {};
  const stopTimer = setTimeout(() => runner.stop(), 4000);
  try {
    await runner.start();
    assertSystemResources(payload?.systemResources);
  } finally {
    clearTimeout(stopTimer);
    runner.stop();
  }
});

test("sendHeartbeat includes system resources alongside quota", async () => {
  let payload;
  const runner = new WorkerRunner({
    workerName: "test-worker",
    client: {
      sendHeartbeat: async (request) => {
        payload = request;
        return {};
      },
    },
  });
  runner.readWorkerQuota = async () => ({ remaining: 42 });
  await runner.updateWorkerCredits(true);
  assert.equal(payload?.quota.remaining, 42);
  assertSystemResources(payload.systemResources);
});

test("collects CPU deltas across cores and uses Linux MemAvailable", async (t) => {
  mockPlatform(t, "linux");
  const cpu = (user, idle) => ({
    model: " Test CPU ",
    times: { user, idle, nice: 0, sys: 0, irq: 0 },
  });
  const cpus = t.mock.method(os, "cpus", () => [cpu(10, 20), cpu(30, 40)]);
  t.mock.method(os, "loadavg", () => [1.234, 5.678, 0]);
  t.mock.method(fs.promises, "readFile", async (file) => {
    assert.equal(file, "/proc/meminfo");
    return "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 250 kB\n";
  });
  const runner = new WorkerRunner({ client: {} });
  cpus.mock.mockImplementation(() => [cpu(20, 30), cpu(50, 80)]);

  const resources = await runner.collectSystemResources();
  assert.deepEqual(resources.cpu, {
    model: "Test CPU",
    cores: 2,
    usagePercent: 37.5,
    loadAvg: [1.23, 5.68, 0],
  });
  assert.deepEqual(resources.memory, {
    totalBytes: 1024000,
    freeBytes: 256000,
    usedBytes: 768000,
    usagePercent: 75,
  });
  assert.equal((await runner.collectSystemResources()).cpu.usagePercent, 37.5);
});

test("falls back to OS memory counters when Linux meminfo is unavailable", async (t) => {
  mockPlatform(t, "linux");
  t.mock.method(fs.promises, "readFile", async () => {
    throw new Error("meminfo unavailable");
  });
  t.mock.method(os, "totalmem", () => 2000);
  t.mock.method(os, "freemem", () => 500);
  t.mock.method(os, "cpus", () => []);
  const runner = new WorkerRunner({ client: {} });

  const { cpu, memory } = await runner.collectSystemResources();
  assert.equal(cpu.model, "Unknown CPU");
  assert.equal(cpu.cores, 0);
  assert.equal(cpu.usagePercent, 0);
  assert.deepEqual(memory, {
    totalBytes: 2000,
    freeBytes: 500,
    usedBytes: 1500,
    usagePercent: 75,
  });
});

test("calculates macOS memory from vm_stat page counts", async (t) => {
  mockPlatform(t, "darwin");
  t.mock.method(os, "totalmem", () => 300_000);
  const pageCounts = [
    "Pages purgeable: 2.",
    "Pages wired down: 3.",
    "Anonymous pages: 7.",
    "Pages occupied by compressor: 4.",
  ].join("\n");
  let stdout = `Mach Virtual Memory Statistics: (page size of 4096 bytes)\n${pageCounts}`;
  const originalExec = childProcess.exec;
  const exec = t.mock.fn((_command, _options, callback) => {
    callback(null, { stdout });
  });

  // Load the runner with the mocked exec before it promisifies the function.
  childProcess.exec = exec;
  syncBuiltinESMExports();
  let runner;
  try {
    const module = await import("../dist/runner.js?mock-vm-stat");
    runner = new module.WorkerRunner({ client: {} });
  } finally {
    childProcess.exec = originalExec;
    syncBuiltinESMExports();
  }

  assert.deepEqual((await runner.collectSystemResources()).memory, {
    totalBytes: 300_000,
    freeBytes: 250_848,
    usedBytes: 49_152,
    usagePercent: 16.4,
  });
  assert.deepEqual(exec.mock.calls[0].arguments.slice(0, 2), [
    "vm_stat",
    { timeout: 3000 },
  ]);

  stdout = pageCounts.replace("Anonymous pages: 7.", "Anonymous pages: 1.");
  assert.equal((await runner.collectSystemResources()).memory.usedBytes, 114_688);

  stdout = pageCounts.replace("Anonymous pages: 7.", "Anonymous pages: 80.");
  assert.deepEqual((await runner.collectSystemResources()).memory, {
    totalBytes: 300_000,
    freeBytes: 0,
    usedBytes: 300_000,
    usagePercent: 100,
  });
});
