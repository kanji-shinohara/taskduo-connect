import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractObservedFailureFacts,
  hasExternalSourceFailureReport,
  isThirdAiIpOrProxyUnavailable,
  stripNonTopLevelLogLines,
} from "../dist/failureFacts.js";

test("retains only top-level lines and recognizes external source reports", () => {
  const output = [
    "before",
    "Context:",
    "[SOURCE FAILED]",
    "--- Context End ---",
    "  │ HTTP 429",
    " > invalid model selection",
    " | status = error",
    "after",
  ].join("\r\n");

  assert.equal(stripNonTopLevelLogLines(output), "before\r\nafter");
  assert.equal(hasExternalSourceFailureReport(output), false);
  assert.equal(hasExternalSourceFailureReport("  [SOURCE FAILED] integration"), true);
  assert.equal(hasExternalSourceFailureReport("status = error"), true);
  assert.equal(hasExternalSourceFailureReport("Documented status = error"), false);
  assert.deepEqual(extractObservedFailureFacts({ output, exitCode: 1 }), {
    failed: true,
    category: "execution_error",
  });
});

test("recognizes explicit ThirdAI access and proxy diagnostics", () => {
  assert.equal(isThirdAiIpOrProxyUnavailable("IP制限により推論リクエストが拒否されました"), true);
  assert.equal(isThirdAiIpOrProxyUnavailable("RuntimeError: ThirdAI Proxy failed to start"), true);
  assert.equal(isThirdAiIpOrProxyUnavailable(" > ThirdAI Proxy failed to start"), false);
});

test("successful prose stays successful unless a runtime marker is at the top level", () => {
  const prose = "Fixed HTTP 429 handling and resolved an EADDRINUSE bug.";
  assert.deepEqual(extractObservedFailureFacts({ output: prose, exitCode: 0 }), {
    failed: false,
    category: null,
  });
  for (const [output, category] of [
    ["[AGY_ERROR] HTTP 429", "rate_limited"],
    ["AGY_ERROR: Too many requests", "rate_limited"],
    ["[EXECUTION_ERROR] request failed", "execution_error"],
    ["[Process Error] spawn failed", "execution_error"],
    ["[PROMPT_FILE_ERROR] Missing prompt", "prompt_file_missing"],
    ["UNSUPPORTED_RUNNER", "unsupported_runner"],
    ["WORKING_DIR_MISSING", "working_dir_missing"],
    ["[System] Worker execution timed out", "timeout"],
    ["[agy] print timeout after 20 seconds", "timeout"],
  ]) {
    assert.deepEqual(extractObservedFailureFacts({ output, exitCode: 0 }), {
      failed: true,
      category,
    }, output);
    assert.deepEqual(extractObservedFailureFacts({ output: `  > ${output}`, exitCode: 0 }), {
      failed: false,
      category: null,
    }, output);
  }
});

test("prioritizes cancellation and stop timeouts over diagnostic text", () => {
  for (const [stopReason, category] of [
    ["user_abort", "cancelled"],
    ["worker_shutdown", "cancelled"],
    ["inactivity_timeout", "timeout"],
    ["hard_timeout", "timeout"],
    ["watchdog", "timeout"],
  ]) {
    assert.deepEqual(extractObservedFailureFacts({
      output: "invalid model selection",
      exitCode: 1,
      stopReason,
    }), { failed: true, category });
  }
});

test("prioritizes permanent failures and quota exhaustion over transient limits", () => {
  for (const [diagnostic, category] of [
    ["model 'provider/model-id' is not recognized", "model_invalid"],
    ["invalid model selection", "model_invalid"],
    ["agent is blocked", "agent_blocked"],
    ["authentication token expired", "auth_expired"],
    ["permission denied", "permission_denied"],
    ["required environment variable is missing", "env_missing"],
    ["EADDRINUSE", "port_conflict"],
    ["quota exhausted", "quota_exhausted"],
    ["You exceeded your current quota", "quota_exhausted"],
  ]) {
    assert.deepEqual(extractObservedFailureFacts({
      output: `HTTP 429\n${diagnostic}`,
      exitCode: 1,
    }), { failed: true, category });
  }
  assert.equal(extractObservedFailureFacts({
    output: "Service is temporarily unavailable due to capacity",
    signal: "SIGTERM",
    exitCode: 0,
  }).category, "capacity_unavailable");
});

test("uses structured and startup diagnostics and ignores tool failures and quotations", () => {
  assert.deepEqual(extractObservedFailureFacts({
    output: "",
    exitCode: 0,
    streamEvents: [{ kind: "tool_result", isError: true, errorMessage: "invalid model selection" }],
  }), { failed: false, category: null });
  assert.deepEqual(extractObservedFailureFacts({
    output: "",
    exitCode: 0,
    streamEvents: [
      { kind: "error", errorMessage: "> invalid model selection\nHTTP 429" },
      { kind: "result", isError: true, errorMessage: "Context:\nquota exhausted\n--- Context End ---" },
    ],
  }), { failed: true, category: "rate_limited" });
  assert.deepEqual(extractObservedFailureFacts({
    output: "",
    exitCode: 0,
    startupErrorMessage: "EACCES",
  }), { failed: true, category: "permission_denied" });
  assert.deepEqual(extractObservedFailureFacts({
    output: "",
    exitCode: 0,
    streamErrorDetected: true,
  }), { failed: true, category: "execution_error" });
});

test("diagnostic streams outrank stdout prose and stdout markers can be disabled", () => {
  const output = "Document the unknown model response";
  assert.equal(extractObservedFailureFacts({ output, exitCode: 0,
    streamEvents: [{ kind: "error", errorMessage: "HTTP 429" }] }).category, "rate_limited");
  assert.equal(extractObservedFailureFacts({ output, stderr: "EACCES", exitCode: 1 }).category,
    "permission_denied");
  assert.equal(extractObservedFailureFacts({ output, stderr: "[Process Error] HTTP 429", exitCode: 0 }).category,
    "rate_limited");
  assert.deepEqual(extractObservedFailureFacts({ output: "[Process Error] example", stderr: "", exitCode: 0 }),
    { failed: false, category: null });
});
