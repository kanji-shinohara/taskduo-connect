import test from "node:test";
import assert from "node:assert/strict";
import { WorkerRunner } from "../dist/runner.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(client = {}) {
  const launched = [];
  const runner = new WorkerRunner({
    workerName: "test-worker", pollIntervalMs: 10, busyHeartbeatIntervalMs: 5,
    client: {
      pollWorkerTasks: async () => ({ tasks: [] }),
      sendHeartbeat: async () => ({}),
      ...client,
    },
  });
  runner.updateAgentHealth = async () => { };
  runner.readWorkerQuota = async () => ({ remaining: 1 });
  runner.resolveScriptPath = () => null;
  runner.launchCliLogin = (agent) => { launched.push(agent); return true; };
  return { runner, launched };
}

test("poll response cliLogin launches login on this worker once per agent", async () => {
  let polls = 0;
  const { runner, launched } = setup({
    pollWorkerTasks: async () => {
      polls++;
      return { tasks: [], cliLogin: polls === 1 ? ["codex", "codex", "claude"] : [] };
    },
  });
  const running = runner.start();
  try {
    for (let i = 0; i < 100 && polls < 3; i++) await delay(5);
    assert.deepEqual(launched.sort(), ["claude", "codex"]);
  } finally { runner.stop(); await running; }
});

test("heartbeat response cliLogin launches login and ignores unknown agents", async () => {
  const { runner, launched } = setup({
    sendHeartbeat: async () => ({ cliLogin: ["kiro", "rm -rf /"] }),
  });
  await runner.pushQuotaHeartbeat();
  assert.deepEqual(launched, ["kiro"]);
});
