import assert from "node:assert/strict";
import test from "node:test";
import { BoundedText, MAX_FINISH_PAYLOAD_BYTES, boundAttemptFinishRequest } from "../dist/browser.js";

const request = {
  workerName: "worker", leaseToken: "example", fenceVersion: 1, finishRequestId: "request",
  exitCode: 1, signal: null, stopReason: "normal", finishedAt: "2026-01-01T00:00:00Z",
  outputLog: "", streamEvents: [], observedFailure: { failed: true, category: "rate_limited" },
};

test("bounds finish serialization in UTF-8, keeps terminal events, and preserves observed failure", () => {
  const input = {
    ...request,
    outputLog: "HEAD" + '日🙂"\\\n'.repeat(500_000) + "TAIL",
    finalText: "日".repeat(1_000_000),
    streamEvents: [
      { kind: "text_delta", text: "日".repeat(1_000_000) },
      { kind: "result", text: "日".repeat(1_000_000) },
      { kind: "tool_result", text: "日".repeat(1_000_000) },
      { kind: "error", errorMessage: "HTTP 429 " + "日".repeat(1_000_000) },
    ],
  };
  const bounded = boundAttemptFinishRequest(input);
  assert.equal(MAX_FINISH_PAYLOAD_BYTES, 1_500_000);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= MAX_FINISH_PAYLOAD_BYTES);
  assert.match(bounded.outputLog, /^HEAD[\s\S]*truncated[\s\S]*TAIL$/i);
  assert.ok(bounded.finalText.length < input.finalText.length);
  assert.deepEqual(bounded.streamEvents.map(({ kind }) => kind), ["result", "error"]);
  assert.match(bounded.streamEvents[1].errorMessage, /HTTP 429/);
  assert.deepEqual(bounded.observedFailure, input.observedFailure);
  assert.equal(input.streamEvents.length, 4);
});

test("preserves a small request and enforces a custom serialized byte budget", () => {
  assert.deepEqual(boundAttemptFinishRequest(request), request);
  const bounded = boundAttemptFinishRequest({ ...request, outputLog: '日"'.repeat(5_000) }, 512);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 512);
  assert.throws(() => boundAttemptFinishRequest(request, 1), RangeError);
});

test("live text retains the head and rolling tail within a UTF-8 byte capacity", () => {
  const text = new BoundedText(100);
  text.append("HEAD ");
  for (let index = 0; index < 10_000; index++) text.append("日本🙂");
  text.append(" TAIL");
  assert.match(text.toString(), /^HEAD[\s\S]*truncated[\s\S]*TAIL$/i);
  assert.ok(Buffer.byteLength(text.toString()) <= 100);
  assert.doesNotMatch(text.toString(), /\uFFFD/);
});
