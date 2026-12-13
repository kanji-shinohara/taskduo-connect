import assert from "node:assert/strict";
import test from "node:test";
import { taskTimeoutSeconds, leasedInvocationTimeout } from "../dist/taskTimeout.js";

for (const [minutes, seconds] of [[1, 60], [240, 14400], [30, 1800], [null, 1800], [undefined, 1800], [0, 1800], [241, 1800], [1.5, 1800], [NaN, 1800], [Infinity, 1800], ["5", 1800]]) {
  test(`task timeout ${minutes} resolves to ${seconds}s`, () => {
    assert.equal(taskTimeoutSeconds(minutes), seconds);
  });
}

test("lease timeout takes precedence and leaves CLI shutdown grace", () => {
  assert.deepEqual(leasedInvocationTimeout(12.9, 240), { timeout: "12s", timeoutMs: 17900 });
  assert.deepEqual(leasedInvocationTimeout(undefined, 1), { timeout: "60s", timeoutMs: 65000 });
  assert.deepEqual(leasedInvocationTimeout(null, null), { timeout: "1800s", timeoutMs: 1805000 });
  assert.deepEqual(leasedInvocationTimeout(undefined, 240), { timeout: "14400s", timeoutMs: 14405000 });
});

test("short leases keep exact hard limits without a zero-second CLI timeout", () => {
  assert.deepEqual(leasedInvocationTimeout(0.1, 1), { timeoutMs: 100 });
  assert.deepEqual(leasedInvocationTimeout(9.999, 1), { timeoutMs: 9999 });
  assert.deepEqual(leasedInvocationTimeout(10, 1), { timeout: "10s", timeoutMs: 15000 });
});

test("lease rejects invalid and overflowing deadlines, and clamps grace", () => {
  for (const seconds of [NaN, Infinity, -Infinity, 0, -1, 2147483.648]) {
    assert.throws(() => leasedInvocationTimeout(seconds, 1), /Invalid leased attempt timeout/);
  }
  assert.deepEqual(leasedInvocationTimeout(2147483.647, 1), {
    timeout: "2147483s", timeoutMs: 2147483647,
  });
});
