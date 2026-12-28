import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BUILT_IN_RUNNERS,
  DEFAULT_V2_WORKER_CAPABILITIES,
  MAX_STREAM_LINE_CHARS,
  StructuredStreamParser,
  UnsupportedRunnerError,
  WORKER_PROTOCOL_VERSION_V1,
  WORKER_PROTOCOL_VERSION_V2,
  WorkingDirectoryMissingError,
  buildBuiltInCommandSpec,
  ensureAutonomousEnv,
  extractObservedFailureFacts,
  hasWorkerCapability,
  isBuiltInRunner,
  isDefaultModelAlias,
  normalizeRunnerId,
  normalizeWorkerCapabilities,
  parseStreamText,
  sanitizeModelSpec,
  supportsCloudExecution,
  workerCapabilitiesToList,
} from "../dist/index.js";

test("protocol versions and opt-in capability normalization", () => {
  assert.equal(WORKER_PROTOCOL_VERSION_V1, 1);
  assert.equal(WORKER_PROTOCOL_VERSION_V2, 2);
  assert.deepEqual(workerCapabilitiesToList(DEFAULT_V2_WORKER_CAPABILITIES), [
    "attempt_lease", "structured_finish", "process_tree_kill",
  ]);
  const disabled = {
    attemptLease: false, structuredFinish: false, processTreeKill: false, remotePostcheck: false,
  };
  for (const input of [null, undefined, [], {}]) {
    assert.deepEqual(normalizeWorkerCapabilities(input), disabled);
  }
  assert.deepEqual(normalizeWorkerCapabilities(["attempt_lease", "extra", "attempt_lease"]), {
    ...disabled, attemptLease: true,
  });
  assert.deepEqual(normalizeWorkerCapabilities({ remotePostcheck: true, processTreeKill: false }), {
    ...disabled, remotePostcheck: true,
  });
  assert.equal(hasWorkerCapability(["structured_finish"], "structured_finish"), true);
  assert.equal(hasWorkerCapability({ processTreeKill: true }, "process_tree_kill"), true);
  assert.equal(hasWorkerCapability(null, "remote_postcheck"), false);
});

const fixtures = [
  ["antigravity-success.jsonl", "antigravity", "Implemented the parser.", null],
  ["antigravity-rate-limit.jsonl", "antigravity", "", "rate_limited"],
  ["claude-success.jsonl", "claude", "All checks pass.", null],
  ["claude-is-error.jsonl", "claude", "", "model_invalid"],
  ["codex-turn-failed.jsonl", "codex", "", "capacity_unavailable"],
  ["quoted-false-positive.txt", "plain", null, null],
];

for (const [file, agent, finalText, category] of fixtures) {
  test(`shared fixture ${file}`, () => {
    const output = readFileSync(new URL(`../fixtures/stream-events/${file}`, import.meta.url), "utf8");
    const parsed = parseStreamText(agent, output);
    assert.equal(parsed.hasExecutionError, category !== null);
    if (finalText !== null) assert.equal(parsed.finalText, finalText);
    assert.equal(extractObservedFailureFacts({
      output, exitCode: 0, streamEvents: parsed.events, streamErrorDetected: parsed.hasExecutionError,
    }).category, category);
  });
}

test("oversized stream metadata is found across chunks and excludes nested fields", () => {
  const payload = "x".repeat(MAX_STREAM_LINE_CHARS);
  const cases = [
    [{ payload, type: "system_message" }, "internal", false],
    [{ payload, type: "thread.started" }, "internal", false],
    [{ payload, type: "assistant", is_error: true }, "error", true],
    [{ payload, type: "turn.failed" }, "error", true],
    [{ payload, subtype: "error_during_execution" }, "error", true],
    [{ payload, subtype: "error_" + "a".repeat(130) }, "error", true],
    [{ payload, error: { message: "failure" } }, "error", true],
    [{ payload, error: 0 }, "oversized_omitted", false],
    [{ payload, event: "result", result: { status: "FAILED" } }, "error", true],
    [{ payload, event: "result", result: { status: "SUCCESS" } }, "oversized_omitted", false],
    [{ payload, nested: { type: "error", is_error: true } }, "oversized_omitted", false],
    [{ payload: `${payload}\\"type":"error"` }, "oversized_omitted", false],
  ];
  for (const [data, kind, error] of cases) {
    const parser = new StructuredStreamParser("generic");
    const line = JSON.stringify(data);
    parser.push(line.slice(0, 65537));
    const display = parser.push(line.slice(65537) + "\r\n");
    assert.equal(parser.getEvents()[0].kind, kind);
    assert.equal(parser.hasExecutionError(), error);
    if (kind === "internal") assert.equal(display, "");
    if (kind === "error") assert.match(display, /Oversized error stream event omitted/);
    if (kind === "oversized_omitted") assert.match(display, /omitted/i);
  }
});

test("an oversized quoted line stays quoted across chunks", () => {
  for (const prefix of ["> ", "Context: tool output\n", "Context:\n"]) {
    const parser = new StructuredStreamParser("generic");
    parser.push(prefix + "x".repeat(MAX_STREAM_LINE_CHARS + 1));
    parser.push('{"type":"turn.failed"}\n');
    assert.equal(parser.hasExecutionError(), false);
    if (prefix.startsWith("Context:")) {
      parser.push("[AGY_ERROR] quoted\n--- Context End ---\n");
      assert.equal(parser.hasExecutionError(), false);
    }
    parser.push("[Process Error] " + "x".repeat(MAX_STREAM_LINE_CHARS) + "\n");
    assert.equal(parser.hasExecutionError(), true);
  }
});

test("ordinary 66 KiB assistant messages reach final text and display intact", () => {
  const text = "a".repeat(66 * 1024);
  const parsed = parseStreamText("claude", JSON.stringify({
    type: "assistant", message: { content: [{ type: "text", text }] },
  }));
  assert.equal(parsed.finalText, text);
  assert.equal(parsed.formattedOutput, text);
});

test("stream limits measure UTF-8 bytes and retain bounded oversized diagnostics", () => {
  const parser = new StructuredStreamParser("codex", { streamFormat: "codex-jsonl" });
  const line = JSON.stringify({ type: "turn.failed", payload: "日".repeat(400_000),
    error: { code: 429, message: "Service requested a pause " + "x".repeat(500) } });
  parser.push(line.slice(0, 300_000));
  parser.push(line.slice(300_000) + "\n");
  const [event] = parser.getEvents();
  assert.match(event.errorMessage, /Oversized.*Service requested a pause/);
  assert.ok(event.errorMessage.length < 400);
  assert.equal(extractObservedFailureFacts({ output: "unknown model", exitCode: 0,
    streamEvents: [event] }).category, "rate_limited");
});

test("nested result errors classify rate limits before and after the stream line limit", () => {
  const errors = [
    "HTTP 429 " + "x".repeat(500),
    { code: 429, message: "Please retry later " + "x".repeat(500) },
    { error_code: 429, message: "Please retry later " + "x".repeat(500) },
  ];
  for (const error of errors) {
    for (const payload of ["", "x".repeat(MAX_STREAM_LINE_CHARS)]) {
      const parser = new StructuredStreamParser("antigravity");
      const line = JSON.stringify({ event: "result", result: { payload, error } });
      parser.push(line.slice(0, -8));
      parser.push(line.slice(-8) + "\n");
      const [event] = parser.getEvents();
      assert.equal(extractObservedFailureFacts({ output: "", exitCode: 0,
        streamEvents: [event] }).category, "rate_limited");
      if (payload) assert.ok(event.errorMessage.length < 300);
    }
  }

  const output = JSON.stringify({ event: "result", result: {
    status: "SUCCESS", payload: "x".repeat(MAX_STREAM_LINE_CHARS),
    toolOutput: { error: { code: 429 } },
  } });
  assert.equal(parseStreamText("antigravity", output).hasExecutionError, false);
  for (const payload of ["", "x".repeat(MAX_STREAM_LINE_CHARS)]) {
    const toolOutput = JSON.stringify({ event: "tool_result", result: { payload, error: { code: 429 } } });
    assert.equal(parseStreamText("antigravity", toolOutput).hasExecutionError, false);
  }
});

test("plain stdout keeps JSON examples and runtime markers out of failure tracking", () => {
  const example = '{"type":"error","message":"HTTP 429"}';
  const stdout = new StructuredStreamParser("kiro", { streamFormat: "plain-text" });
  stdout.push(`${example}\n[Process Error] example\n`);
  assert.equal(stdout.hasExecutionError(), false);
  assert.match(stdout.getFinalText(), /HTTP 429/);

  const stderr = new StructuredStreamParser("kiro", { diagnosticOnly: true, streamFormat: "plain-text" });
  stderr.push(`\x1b[31mwarning\x1b[0m\n${example}\n`);
  assert.equal(stderr.hasExecutionError(), true);
  assert.equal(stderr.getFinalText(), "");
  assert.deepEqual(stderr.getEvents().map(({ kind }) => kind), ["error"]);
});

test("decoded terminal sequences are removed before display and event retention", () => {
  const input = JSON.stringify({ type: "text", text: "\x1b]0;title\x07\x1b[2Jhello\x07" });
  const parsed = parseStreamText("claude", input);
  assert.equal(parsed.formattedOutput, "hello");
  assert.equal(parsed.finalText, "hello");
  assert.equal(parsed.events[0].text, "hello");
});

test("live formatted text and events stay bounded across many short stream lines", () => {
  const parser = new StructuredStreamParser("codex", { streamFormat: "codex-jsonl" });
  const delta = (text) => JSON.stringify({ type: "delta", text }) + "\n";
  parser.push(delta("HEAD "));
  parser.push('{"type":"error","error_code":429,"message":"Try later"}\n');
  for (let index = 0; index < 400; index++) parser.push(delta("日".repeat(512)));
  parser.push(delta(" TAIL"));
  assert.match(parser.getFinalText(), /^HEAD[\s\S]*truncated[\s\S]*TAIL$/i);
  assert.ok(Buffer.byteLength(parser.getFinalText()) <= 384_000);
  const events = parser.getEvents();
  assert.ok(Buffer.byteLength(JSON.stringify(events)) < 770_000);
  assert.equal(events.find(({ kind }) => kind === "error").errorCode, "429");
});

test("oversized JSON does not reach JSON.parse even with leading ANSI controls", (t) => {
  const line = '\x1b[31m{"payload":"' + "x".repeat(MAX_STREAM_LINE_CHARS)
    + '","t\\u0079pe":"turn.failed"}\x1b[0m';
  const parse = t.mock.method(JSON, "parse");
  const parsed = parseStreamText("codex", line);
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(parsed.hasExecutionError, true);
  assert.equal(parsed.events[0].rawType, "turn.failed");
});

test("display and failure tracking work without retaining events", () => {
  const chunks = [];
  const parser = new StructuredStreamParser("agy", {
    collectEvents: false, streaming: true, onFormattedText: (text) => chunks.push(text),
  });
  parser.push("│ [AGY_ERROR] quoted\n> [Process Error] quoted\n");
  assert.equal(parser.hasExecutionError(), false);
  parser.push("\x1b[31m[EXECUTION_ERROR] failure\x1b[0m");
  parser.flush();
  assert.equal(parser.hasExecutionError(), true);
  assert.deepEqual(parser.getErrorMessages(), ["[EXECUTION_ERROR] failure"]);
  assert.deepEqual(parser.getEvents(), []);
  assert.match(chunks.join(""), /failure/);
  assert.doesNotMatch(chunks.join(""), /\x1b/);
});

test("generic runners recognize structured output alongside text", () => {
  const kiro = parseStreamText("kiro", [
    JSON.stringify({ type: "runStarted" }),
    JSON.stringify({ type: "runError", data: { message: "The service failed." } }),
  ].join("\n"));
  assert.deepEqual(kiro.errorMessages, ["The service failed."]);
  const opencode = parseStreamText("opencode-thirdai", [
    JSON.stringify({ type: "step_start" }),
    JSON.stringify({ type: "text", part: { type: "text", text: "Complete." } }),
    JSON.stringify({ type: "step_finish" }),
  ].join("\n"));
  assert.equal(opencode.finalText, "Complete.");
  assert.equal(opencode.hasExecutionError, false);
  assert.equal(parseStreamText("custom", "Plain output").formattedOutput, "Plain output");
});

test("agent deltas and tool records are separate structured events", () => {
  const parsed = parseStreamText("antigravity", [
    { type: "textDelta", text: "abc" },
    { type: "delta", text: "def" },
    { toolCall: { name: "verify", id: "call-1" } },
    { toolResult: { toolCallId: "call-1", output: "OK" } },
  ].map((event) => JSON.stringify(event)).join("\n"));
  assert.equal(parsed.finalText, "abcdef");
  assert.deepEqual(parsed.events.map((event) => event.kind), [
    "text_delta", "text_delta", "tool_call", "tool_result",
  ]);
  assert.equal(parsed.events[3].toolCallId, "call-1");
});

test("stream result and error events survive an ordinary event flood", () => {
  const parser = new StructuredStreamParser("generic");
  parser.push(JSON.stringify({ type: "result", result: "done" }) + "\n");
  parser.push("regular log\n".repeat(600));
  parser.push("[Process Error] failed\n".repeat(60));
  assert.equal(parser.getEvents().length, 500);
  assert.equal(parser.getEvents().filter((event) => event.kind === "error").length, 60);
  assert.equal(parser.getEvents().filter((event) => event.kind === "result").length, 1);
  assert.equal(parser.getErrorMessages().length, 50);
});

test("runner aliases, unsupported runner, and model cleanup", () => {
  assert.equal(normalizeRunnerId(" AGY "), "antigravity");
  assert.equal(normalizeRunnerId("Claude-Code"), "claude");
  assert.equal(normalizeRunnerId("kiro-cli"), "kiro");
  assert.equal(isBuiltInRunner("codex"), true);
  assert.equal(isBuiltInRunner("unknown"), false);
  assert.equal(isDefaultModelAlias(" AuTo "), true);
  assert.equal(sanitizeModelSpec("claude", "provider/model-id\tDisplay Name"), "provider/model-id");
  assert.equal(sanitizeModelSpec("codex", "provider/model-id  Display Name"), "provider/model-id");
  assert.equal(sanitizeModelSpec("kiro", "Display (provider/model-id)"), "provider/model-id");
  assert.equal(sanitizeModelSpec("claude", "provider/model-id (High)"), "provider/model-id");
  assert.equal(sanitizeModelSpec("agy", "provider/model-id (High)"), "provider/model-id (High)");
  assert.equal(sanitizeModelSpec("agy", "auto\tAutomatic"), undefined);
  assert.throws(() => buildBuiltInCommandSpec({ runnerId: "unknown", prompt: "hello" }), {
    name: UnsupportedRunnerError.name, code: "UNSUPPORTED_RUNNER", runnerId: "unknown",
  });
});

test("default model selections never emit model flags", () => {
  for (const runnerId of BUILT_IN_RUNNERS) {
    for (const model of [undefined, null, "DEFAULT", " auto ", "", "  "]) {
      const spec = buildBuiltInCommandSpec({ runnerId, prompt: "hello", model, platform: "linux" });
      assert.equal(spec.args.includes("--model"), false);
      assert.equal(spec.args.includes("-m"), false);
      assert.equal(spec.useShell, false);
    }
  }
});

test("saved Antigravity display names resolve to canonical IDs", () => {
  for (const [saved, canonical] of [
    ["Gemini 4 Argon (High)", "gemini-4-argon-high"],
    ["Gemini 4 Carbon (Medium)", "gemini-4-carbon-medium"],
    ["Gemini 4 Hydrogen (XHigh)", "gemini-4-hydrogen-xhigh"],
    ["Claude Opus 5.5 (Low)", "claude-opus-5-5-low"],
    ["Claude Sonnet 5.5 (High)", "claude-sonnet-5-5-high"],
  ]) assert.equal(sanitizeModelSpec("antigravity", saved), canonical);
});

test("Windows Antigravity candidates prefer native and accept multiline argv", () => {
  const prompt = "Implement this.\n- Verify it & report.";
  const spec = buildBuiltInCommandSpec({ runnerId: "agy", prompt,
    platform: "win32", directExecutable: true });
  assert.deepEqual(spec.binaryCandidates, ["agy.exe", "agy.cmd", "agy.bat", "agy"]);
  assert.equal(spec.useShell, false);
  assert.equal(spec.args.at(-1), prompt);
});

test("CLI contracts preserve working directory, model, and timeouts", () => {
  assert.deepEqual(buildBuiltInCommandSpec({
    runnerId: "kiro", prompt: "hello", model: "provider/model", platform: "linux",
  }).args, ["chat", "--no-interactive", "--trust-all-tools", "--model", "provider/model", "hello"]);
  assert.deepEqual(buildBuiltInCommandSpec({
    runnerId: "codex", prompt: "hello", cwd: ".", model: "provider/model", platform: "linux",
  }).args, ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox",
    "-C", ".", "-m", "provider/model", "hello"]);
  const agy = buildBuiltInCommandSpec({
    runnerId: "agy", prompt: "hello", cwd: ".", homeDir: "..", logFile: "agy.log",
    model: "model-xhigh", effort: "high", printTimeout: "30s", platform: "linux",
  });
  assert.deepEqual(agy.binaryCandidates, ["agy"]);
  assert.deepEqual(agy.args, [
    "--log-file", "agy.log", "--add-dir", ".", "--model", "model-xhigh", "--print-timeout",
    "30s", "--dangerously-skip-permissions", "--output-format", "stream-json", "--print", "hello",
  ]);
  const atHome = buildBuiltInCommandSpec({
    runnerId: "agy", prompt: "hello", cwd: ".", homeDir: ".", platform: "linux", effort: "low",
  });
  assert.equal(atHome.args.includes("--add-dir"), false);
  assert.equal(atHome.args[atHome.args.indexOf("--effort") + 1], "low");
  assert.throws(() => buildBuiltInCommandSpec({
    runnerId: "codex", prompt: "hello", cwd: "package.json",
  }), { name: WorkingDirectoryMissingError.name, code: "WORKING_DIR_MISSING" });
});

test("stdin keeps prompts out of argv on Windows and for larger prompts", () => {
  const prompt = 'hello & echo "not a shell argument"';
  for (const runnerId of ["claude", "codex", "kiro"]) {
    for (const options of [
      { platform: "win32", prompt }, { platform: "win32", prompt, directExecutable: true },
      { platform: "linux", prompt: "a".repeat(32769) },
      { platform: "linux", prompt, preferStdin: true }, { platform: "linux", prompt, requireStdin: true },
      { platform: "linux", prompt: "--help" },
    ]) {
      const spec = buildBuiltInCommandSpec({ runnerId, ...options });
      assert.equal(spec.useShell, options.platform === "win32" && !options.directExecutable);
      assert.equal(spec.stdinInput, options.prompt);
      assert.equal(spec.args.includes(options.prompt), false);
      if (runnerId === "codex") assert.equal(spec.args.at(-1), "-");
    }
  }
});

test("autonomous env returns a copy", () => {
  const env = { PATH: "bin", TASKDUO_AUTONOMOUS: "0" };
  assert.deepEqual(ensureAutonomousEnv(env), { PATH: "bin", TASKDUO_AUTONOMOUS: "1" });
  assert.equal(env.TASKDUO_AUTONOMOUS, "0");
});

test("cloud execution command specs for agy, claude, kiro, and codex", () => {
  assert.equal(supportsCloudExecution("agy"), true);
  assert.equal(supportsCloudExecution("claude"), true);
  assert.equal(supportsCloudExecution("kiro-cli"), true);
  assert.equal(supportsCloudExecution("codex"), false);

  const agyCloud = buildBuiltInCommandSpec({
    runnerId: "agy",
    prompt: "refactor",
    cwd: "/tmp/local",
    executionEnvironment: "cloud",
    cloud: { project: "remote-proj" },
  });
  assert.equal(agyCloud.args.includes("--remote-agent"), true);
  assert.equal(agyCloud.args.includes("--add-dir"), false);
  assert.equal(agyCloud.args[agyCloud.args.indexOf("--project") + 1], "remote-proj");

  const claudeCloudNew = buildBuiltInCommandSpec({
    runnerId: "claude",
    prompt: "fix tests",
    executionEnvironment: "cloud",
    cloud: { environment: "ccpool_123", sessionName: "fix-tests" },
    preferStdin: true,
  });
  assert.equal(claudeCloudNew.args[0], "--cloud");
  assert.equal(claudeCloudNew.args[1], "fix tests");
  assert.equal(claudeCloudNew.args.includes("-p"), false);
  assert.equal(claudeCloudNew.stdinInput, undefined);
  assert.equal(claudeCloudNew.streamFormat, "plain-text");

  const claudeCloudSession = buildBuiltInCommandSpec({
    runnerId: "claude",
    prompt: "continue work",
    executionEnvironment: "cloud",
    cloud: { session: "session_abc" },
    preferStdin: true,
  });
  assert.deepEqual(claudeCloudSession.args.slice(0, 3), ["--cloud", "session_abc", "-p"]);
  assert.equal(claudeCloudSession.stdinInput, "continue work");
  assert.equal(claudeCloudSession.streamFormat, "stream-json");

  const kiroCloud = buildBuiltInCommandSpec({
    runnerId: "kiro",
    prompt: "review",
    executionEnvironment: "cloud",
    cloud: { repo: "owner/repo" },
    preferStdin: true,
  });
  assert.deepEqual(kiroCloud.args.slice(0, 7), [
    "chat", "--agent-engine", "v3", "--no-interactive", "--cloud", "--repo", "owner/repo",
  ]);
  assert.equal(kiroCloud.stdinInput, "review");

  assert.throws(() => buildBuiltInCommandSpec({
    runnerId: "codex",
    prompt: "hello",
    executionEnvironment: "cloud",
  }), { name: UnsupportedRunnerError.name, code: "UNSUPPORTED_RUNNER" });
});
