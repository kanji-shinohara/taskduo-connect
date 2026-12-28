import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildAgentCommand } from "../dist/commandBuilder.js";
import {
  buildAgyCloudPtyCommand,
  buildClaudeCloudPtyCommand,
  supportsAgyPtyCloudRunner,
  supportsClaudePtyCloudRunner,
} from "../dist/cloudPtyBridge.js";
import {
  buildWorkerTaskPrompt,
  resolveTaskDirectory,
} from "../dist/agentInvocation.js";

test("buildAgentCommand builds PTY cloud commands for antigravity and claude, and native cloud for kiro", () => {
  if (supportsAgyPtyCloudRunner()) {
    const agyPty = buildAgentCommand("antigravity", {
      prompt: "Run cloud refactor",
      executionEnvironment: "cloud",
      cloud: { project: "DemoProject" },
    });
    assert.equal(agyPty.cmd, "python3");
    assert.equal(agyPty.useShell, false);
    assert.equal(agyPty.streamFormat, "plain-text");
    assert.equal(agyPty.args.includes("--remote-agent"), true);
    assert.equal(agyPty.args.includes("--dangerously-skip-permissions"), true);
    assert.equal(agyPty.args[agyPty.args.indexOf("--project") + 1], "DemoProject");
    assert.equal(agyPty.stdinInput, "Run cloud refactor");
  }

  const agyDisabled = buildAgentCommand(
    "antigravity",
    {
      prompt: "Run cloud refactor",
      executionEnvironment: "cloud",
      cloud: { project: "DemoProject" },
    },
    { TASKDUO_AGY_CLOUD_PTY: "0" },
  );
  assert.equal(agyDisabled.args.includes("--remote-agent"), false);
  assert.equal(agyDisabled.args.includes("--print"), true);

  if (supportsClaudePtyCloudRunner()) {
    const claudePty = buildAgentCommand("claude", {
      prompt: "Implement feature",
      executionEnvironment: "cloud",
      cloud: { environment: "ccpool_demo", sessionName: "impl-feature" },
    });
    assert.equal(claudePty.cmd, "python3");
    assert.equal(claudePty.useShell, false);
    assert.equal(claudePty.streamFormat, "plain-text");
    assert.equal(claudePty.args[claudePty.args.indexOf("--environment") + 1], "ccpool_demo");
    assert.equal(claudePty.args[claudePty.args.indexOf("--name") + 1], "impl-feature");
    assert.equal(claudePty.stdinInput, "Implement feature");
  }

  const claudeExisting = buildAgentCommand("claude", {
    prompt: "Follow up",
    executionEnvironment: "cloud",
    cloud: { session: "session_abc123" },
  });
  assert.deepEqual(claudeExisting.args.slice(0, 3), ["--cloud", "session_abc123", "-p"]);
  assert.equal(claudeExisting.streamFormat, "stream-json");
  assert.equal(claudeExisting.stdinInput, "Follow up");

  const kiroCloud = buildAgentCommand("kiro", {
    prompt: "Audit PR",
    executionEnvironment: "cloud",
    cloud: { repo: "example-org/example-repo" },
  });
  assert.deepEqual(kiroCloud.args.slice(0, 7), [
    "chat",
    "--agent-engine",
    "v3",
    "--no-interactive",
    "--cloud",
    "--repo",
    "example-org/example-repo",
  ]);
  assert.equal(kiroCloud.streamFormat, "stream-json");
  assert.equal(kiroCloud.stdinInput, "Audit PR");
});

test("resolveTaskDirectory and buildWorkerTaskPrompt handle cloud execution without local repo or MCP", async () => {
  const dir = await resolveTaskDirectory(
    { id: "task-1", title: "Cloud task", projectId: "proj-1" },
    { listProjects: async () => [] },
    {
      attemptId: "att-1",
      taskId: "task-1",
      attemptNo: 1,
      leaseToken: "tok",
      fenceVersion: 1,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      heartbeatIntervalMs: 20_000,
      aiAgent: "antigravity",
      projectId: "proj-1",
      workingDirectory: "/nonexistent/path/for/cloud/worker",
      executionEnvironment: "cloud",
    },
  );
  assert.equal(dir, os.homedir());

  const cloudPrompt = buildWorkerTaskPrompt(
    {
      id: "task-1",
      title: "Cloud task",
      content: "Run tests",
      dods: [{ text: "Tests pass", completed: false }],
    },
    "antigravity",
    { leased: true, executionEnvironment: "cloud" },
  );
  assert.doesNotMatch(cloudPrompt, /TaskDuo MCP task_complete/);
  assert.match(cloudPrompt, /Worker daemon will handle task completion/);
});

test("cloudPtyBridge executes mock antigravity and claude CLIs cleanly in PTY and fails fast on prompts", () => {
  if (process.platform === "win32") return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-cloud-pty-test-"));
  const mockAgy = path.join(tmpDir, "mock-agy.py");
  const mockClaude = path.join(tmpDir, "mock-claude.py");

  fs.writeFileSync(
    mockAgy,
    `#!/usr/bin/env python3
import sys, time
args = sys.argv[1:]
prompt = args[args.index("--prompt-interactive") + 1] if "--prompt-interactive" in args else ""
sys.stdout.write("remote workspace\\r\\n? for shortcuts    remote · CLI Project\\r\\n")
sys.stdout.flush()
time.sleep(0.05)
sys.stdout.write("esc to cancel      remote · CLI Project\\r\\n⢿ Working...\\r\\n")
sys.stdout.flush()
time.sleep(0.05)
sys.stdout.write(f"\\x1b[1mWORKER_AGY_OK:{prompt}\\x1b[0m\\r\\n? for shortcuts    remote · CLI Project\\r\\n")
sys.stdout.flush()
for _ in range(40):
    time.sleep(0.1)
`,
    { mode: 0o755 },
  );

  fs.writeFileSync(
    mockClaude,
    `#!/usr/bin/env python3
import sys, time
args = sys.argv[1:]
if "--mock-upload-prompt" in args:
    sys.stdout.write("Upload this repository to Anthropic?\\r\\n❯ No, don't start the session\\r\\n")
    sys.stdout.flush()
    time.sleep(5)
    sys.exit(0)
prompt = args[args.index("--cloud") + 1] if "--cloud" in args else ""
sys.stdout.write("Starting cloud session https://claude.ai/code/session_worker123\\r\\n")
sys.stdout.write("esc to interrupt · Working\\r\\n")
sys.stdout.flush()
time.sleep(0.05)
sys.stdout.write(f"WORKER_CLAUDE_OK:{prompt}\\r\\n? for shortcuts\\r\\n")
sys.stdout.flush()
for _ in range(40):
    time.sleep(0.1)
`,
    { mode: 0o755 },
  );

  try {
    const agySpec = buildAgyCloudPtyCommand(mockAgy, ["--remote-agent"], "PING_AGY");
    const agyRes = spawnSync(agySpec.cmd, agySpec.args, {
      input: agySpec.stdinInput,
      encoding: "utf8",
      env: { ...process.env, TASKDUO_AGY_PTY_IDLE_SETTLE_SEC: "0.3" },
      timeout: 10000,
    });
    assert.equal(agyRes.status, 0, `stderr=${agyRes.stderr} stdout=${agyRes.stdout}`);
    assert.match(agyRes.stdout, /WORKER_AGY_OK:PING_AGY/);

    const claudeSpec = buildClaudeCloudPtyCommand(mockClaude, ["--name", "worker-test"], "PING_CLAUDE");
    const claudeRes = spawnSync(claudeSpec.cmd, claudeSpec.args, {
      input: claudeSpec.stdinInput,
      encoding: "utf8",
      env: { ...process.env, TASKDUO_CLAUDE_PTY_IDLE_SETTLE_SEC: "0.3" },
      timeout: 10000,
    });
    assert.equal(claudeRes.status, 0, `stderr=${claudeRes.stderr} stdout=${claudeRes.stdout}`);
    assert.match(claudeRes.stdout, /WORKER_CLAUDE_OK:PING_CLAUDE/);

    const uploadSpec = buildClaudeCloudPtyCommand(mockClaude, ["--mock-upload-prompt"], "PING_CLAUDE");
    const uploadRes = spawnSync(uploadSpec.cmd, uploadSpec.args, {
      input: uploadSpec.stdinInput,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(uploadRes.status, 2);
    assert.match(uploadRes.stderr, /requires GitHub App connection/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
