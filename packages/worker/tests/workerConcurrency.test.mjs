import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_V2_WORKER_CAPABILITIES,
  hasWorkerCapability,
  normalizeWorkerCapabilities,
  workerCapabilitiesToList,
} from "../../runner-core/dist/contracts.js";

test("concurrent_attempts capability defaults to false for backward compatibility", () => {
  assert.equal(DEFAULT_V2_WORKER_CAPABILITIES.concurrentAttempts, false);
  assert.equal(hasWorkerCapability(undefined, "concurrent_attempts"), false);
  assert.equal(hasWorkerCapability(["attempt_lease"], "concurrent_attempts"), false);
  assert.equal(hasWorkerCapability(["attempt_lease", "concurrent_attempts"], "concurrent_attempts"), true);

  const normalized = normalizeWorkerCapabilities({
    attemptLease: true,
    concurrentAttempts: true,
  });
  assert.equal(normalized.concurrentAttempts, true);
  assert.ok(workerCapabilitiesToList(normalized).includes("concurrent_attempts"));
});
