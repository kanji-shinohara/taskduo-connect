/**
 * @taskduo/worker - Unified Skill Runner Protocol (USRP v1) Unit Tests
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { observeChildProcessExit, terminateProcessTree } from "@taskduo/runner-core";

import {
  discoverSkillRunners,
  resolveRunnerRuntime,
  probeSkillRunner,
  buildAgentCommand,
  sanitizeModelName,
  AgentStreamFormatter,
} from "../dist/index.js";

function createTempDir(prefix = "taskduo-usrp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockRunner(skillDir, manifest, scriptBody) {
  fs.mkdirSync(skillDir, { recursive: true });
  const entryRel = manifest.entry || "scripts/runner.mjs";
  const entryFull = path.join(skillDir, entryRel);
  fs.mkdirSync(path.dirname(entryFull), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "runner.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  if (scriptBody !== undefined) {
    fs.writeFileSync(entryFull, scriptBody, "utf8");
  }
}

const STANDARD_MOCK_SCRIPT = `
const args = process.argv.slice(2);
if (args.includes("--check") && args.includes("--json")) {
  console.log(JSON.stringify({ status: "ok", version: "1.2.3", message: "Ready" }));
  process.exit(0);
}
if (args.includes("--list-models") && args.includes("--json")) {
  console.log(JSON.stringify({
    models: [
      { id: "provider/gpt-6", displayName: "GPT-6 (Provider)", effort: "high" },
      { id: "codex-mini", displayName: "Codex Mini" }
    ]
  }));
  process.exit(0);
}
process.exit(0);
`;

test("discoverSkillRunners discovers child dirs, direct dirs, symlinks, deduplicates by priority, and ignores invalid manifests", (t) => {
  const rootA = createTempDir("usrp-rootA-");
  const rootB = createTempDir("usrp-rootB-");
  const directDir = createTempDir("usrp-direct-");
  const symlinkTarget = createTempDir("usrp-symtarget-");

  t.after(() => {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
    fs.rmSync(directDir, { recursive: true, force: true });
    fs.rmSync(symlinkTarget, { recursive: true, force: true });
  });

  // High-priority runner in rootA
  writeMockRunner(
    path.join(rootA, "custom-opencode"),
    {
      schemaVersion: 1,
      id: "custom-opencode",
      displayName: "Custom OpenCode (Primary)",
      vendor: "OpenCode",
      runtime: "node",
      entry: "scripts/runner.mjs",
    },
    STANDARD_MOCK_SCRIPT,
  );

  // Duplicate id in lower-priority rootB (should be ignored in favor of rootA)
  writeMockRunner(
    path.join(rootB, "custom-opencode-dup"),
    {
      schemaVersion: 1,
      id: "custom-opencode",
      displayName: "Custom OpenCode (Secondary)",
      runtime: "node",
      entry: "scripts/runner.mjs",
    },
    STANDARD_MOCK_SCRIPT,
  );

  // Direct runner.json inside directDir
  writeMockRunner(
    directDir,
    {
      schemaVersion: 1,
      id: "direct-codex",
      displayName: "Direct Codex Runner",
      runtime: "node",
      entry: "scripts/runner.mjs",
    },
    STANDARD_MOCK_SCRIPT,
  );

  // Symlinked runner inside rootB
  writeMockRunner(
    symlinkTarget,
    {
      schemaVersion: 1,
      id: "symlinked-runner",
      displayName: "Symlinked Runner",
      runtime: "node",
      entry: "scripts/runner.mjs",
    },
    STANDARD_MOCK_SCRIPT,
  );
  fs.symlinkSync(symlinkTarget, path.join(rootB, "linked-skill"), "dir");

  // Invalid JSON and missing required fields in rootA (should be gracefully ignored)
  const brokenDir = path.join(rootA, "broken-json");
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, "runner.json"), "{ invalid json", "utf8");

  const incompleteDir = path.join(rootA, "incomplete-manifest");
  fs.mkdirSync(incompleteDir, { recursive: true });
  fs.writeFileSync(
    path.join(incompleteDir, "runner.json"),
    JSON.stringify({ schemaVersion: 1, displayName: "Missing ID" }),
    "utf8",
  );

  const discovered = discoverSkillRunners([rootA, rootB, directDir], {
    includeDefaultRoots: false,
  });

  const ids = discovered.map((r) => r.manifest.id);
  assert.deepEqual(ids, ["custom-opencode", "symlinked-runner", "direct-codex"]);
  const primary = discovered.find((r) => r.manifest.id === "custom-opencode");
  assert.equal(primary.manifest.displayName, "Custom OpenCode (Primary)");
});

test("probeSkillRunner handles ok + --list-models, unavailable check, and missing/satisfied requiresSkills", async (t) => {
  const tempRoot = createTempDir("usrp-probe-");
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // 1. Healthy runner with model listing
  writeMockRunner(
    path.join(tempRoot, "codex-runner"),
    {
      schemaVersion: 1,
      id: "codex",
      displayName: "Codex CLI",
      vendor: "OpenAI",
      runtime: "node",
      entry: "scripts/runner.mjs",
      defaultModel: "provider/gpt-6",
      capabilities: {
        streamFormat: "codex-jsonl",
        supportsStdin: true,
        supportsModelSelection: true,
        supportsEffort: true,
      },
    },
    STANDARD_MOCK_SCRIPT,
  );

  // 2. Runner reporting status: unavailable via --check --json
  writeMockRunner(
    path.join(tempRoot, "unavail-runner"),
    {
      schemaVersion: 1,
      id: "unavail-tool",
      displayName: "Unavailable Tool",
      runtime: "node",
      entry: "scripts/runner.mjs",
    },
    `console.log(JSON.stringify({ status: "unavailable", message: "CLI binary not installed" }));`,
  );

  // 3. Runner with missing requiresSkills
  writeMockRunner(
    path.join(tempRoot, "needs-dep-runner"),
    {
      schemaVersion: 1,
      id: "needs-dep",
      displayName: "Needs Dependency",
      runtime: "node",
      entry: "scripts/runner.mjs",
      requiresSkills: ["companion-skill"],
    },
    STANDARD_MOCK_SCRIPT,
  );

  const discovered = discoverSkillRunners([tempRoot], { includeDefaultRoots: false });
  assert.equal(discovered.length, 3);

  const codexRunner = discovered.find((r) => r.manifest.id === "codex");
  const codexStatus = await probeSkillRunner(codexRunner);
  assert.equal(codexStatus.status, "ok");
  assert.equal(codexStatus.version, "1.2.3");
  assert.equal(codexStatus.defaultModel, "provider/gpt-6");
  assert.equal(codexStatus.models?.length, 2);
  assert.deepEqual(codexStatus.models[0], {
    id: "provider/gpt-6",
    displayName: "GPT-6 (Provider)",
    effort: "high",
  });

  const unavailRunner = discovered.find((r) => r.manifest.id === "unavail-tool");
  const unavailStatus = await probeSkillRunner(unavailRunner);
  assert.equal(unavailStatus.status, "unavailable");
  assert.match(unavailStatus.message || "", /not installed/);

  const depRunner = discovered.find((r) => r.manifest.id === "needs-dep");
  const missingDepStatus = await probeSkillRunner(depRunner);
  assert.equal(missingDepStatus.status, "unavailable");
  assert.equal(missingDepStatus.message, "Missing required skill: companion-skill");

  // Create sibling companion-skill and verify it resolves as ok
  fs.mkdirSync(path.join(tempRoot, "companion-skill"), { recursive: true });
  const satisfiedDepStatus = await probeSkillRunner(depRunner);
  assert.equal(satisfiedDepStatus.status, "ok");
});

test("resolveRunnerRuntime reports unavailable when Python runtime is missing from PATH", (t) => {
  const tempRoot = createTempDir("usrp-py-");
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  writeMockRunner(
    path.join(tempRoot, "py-runner"),
    {
      schemaVersion: 1,
      id: "py-runner",
      displayName: "Python Runner",
      runtime: "python",
      entry: "scripts/runner.py",
    },
    "print('{}')\n",
  );

  const [runner] = discoverSkillRunners([tempRoot], { includeDefaultRoots: false });
  const resolved = resolveRunnerRuntime(runner, { PATH: "" });
  assert.equal(resolved.unavailableReason, "Python runtime not found");
});

test("sanitizeModelName and buildAgentCommand preserve provider/model-name slashes and configure stdinInput", (t) => {
  const tempRoot = createTempDir("usrp-cmd-");
  t.after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  writeMockRunner(
    path.join(tempRoot, "custom-opencode"),
    {
      schemaVersion: 1,
      id: "custom-opencode",
      displayName: "Custom OpenCode",
      runtime: "node",
      entry: "scripts/runner.mjs",
      capabilities: {
        streamFormat: "codex-jsonl",
        supportsStdin: true,
        supportsModelSelection: true,
        supportsEffort: true,
      },
    },
    STANDARD_MOCK_SCRIPT,
  );

  writeMockRunner(
    path.join(tempRoot, "no-stdin-runner"),
    {
      schemaVersion: 1,
      id: "no-stdin-runner",
      displayName: "No Stdin Runner",
      runtime: "node",
      entry: "scripts/runner.mjs",
      capabilities: {
        streamFormat: "plain-text",
        supportsStdin: false,
        supportsModelSelection: true,
        supportsEffort: false,
      },
    },
    STANDARD_MOCK_SCRIPT,
  );

  // Verify sanitizeModelName preserves provider slashes across label styles
  assert.equal(sanitizeModelName("custom-opencode", "provider/gpt-6"), "provider/gpt-6");
  assert.equal(
    sanitizeModelName("custom-opencode", "provider/gpt-6\tGPT-6 (Provider)"),
    "provider/gpt-6",
  );
  assert.equal(
    sanitizeModelName("custom-opencode", "GPT-6 Reasoning (provider/gpt-6)"),
    "provider/gpt-6",
  );
  assert.equal(
    sanitizeModelName("custom-opencode", "provider/gpt-6 (high)"),
    "provider/gpt-6",
  );

  const cmdWithStdin = buildAgentCommand(
    "custom-opencode",
    {
      prompt: "Implement feature X",
      model: "GPT-6 Reasoning (provider/gpt-6)",
      effort: "high",
      cwd: tempRoot,
    },
    { TASKDUO_SKILL_RUNNERS_DIR: tempRoot },
  );

  assert.equal(cmdWithStdin.cmd, process.execPath);
  assert.ok(cmdWithStdin.args[0].endsWith(path.join("custom-opencode", "scripts", "runner.mjs")));
  assert.deepEqual(cmdWithStdin.args.slice(1), [
    "--workdir",
    path.resolve(tempRoot),
    "--auto",
    "--model",
    "provider/gpt-6",
    "--effort",
    "high",
    "--stdin",
  ]);
  assert.equal(cmdWithStdin.stdinInput, "Implement feature X");
  assert.equal(cmdWithStdin.streamFormat, "codex-jsonl");

  const cmdWithoutStdin = buildAgentCommand(
    "no-stdin-runner",
    {
      prompt: "Run quick task",
      model: "provider/model-v2",
      effort: "medium",
      cwd: tempRoot,
    },
    { TASKDUO_SKILL_RUNNERS_DIR: tempRoot },
  );

  assert.deepEqual(cmdWithoutStdin.args.slice(1), [
    "--workdir",
    path.resolve(tempRoot),
    "--auto",
    "--model",
    "provider/model-v2",
    "-p",
    "Run quick task",
  ]);
  assert.equal(cmdWithoutStdin.stdinInput, undefined);
});

test("AgentStreamFormatter formats Codex JSONL events and preserves plain text lines", () => {
  const formatter = new AgentStreamFormatter("codex");

  const streamChunk = [
    JSON.stringify({ type: "thread.started", thread_id: "th_123" }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "it_1", type: "agent_message", text: "Inspecting workspace files..." },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "it_2", type: "command_execution", command: "npm test", exit_code: 0 },
    }),
    JSON.stringify({
      type: "error",
      message: "Rate limit warning",
    }),
    JSON.stringify({
      type: "turn.failed",
      error: { message: "Upstream connection closed" },
    }),
    "Plain text diagnostic line that must not be swallowed",
    "",
  ].join("\n");

  const output = formatter.format(streamChunk);
  assert.match(output, /Inspecting workspace files\.\.\./);
  assert.match(output, /\[\d{2}:\d{2}:\d{2}\] 🛠️ \[Command\] \$ npm test.*0/);
  assert.match(output, /\[\d{2}:\d{2}:\d{2}\] ❌ \[Error\] Rate limit warning/);
  assert.match(output, /\[\d{2}:\d{2}:\d{2}\] ❌ \[Error\] Upstream connection closed/);
  assert.match(output, /Plain text diagnostic line that must not be swallowed/);
  assert.doesNotMatch(output, /thread\.started/);
});

test("skill probe forces autonomous mode even with caller env", async (t) => {
  const root = createTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeMockRunner(root, {
    schemaVersion: 1, id: "autonomous-probe", displayName: "Probe", runtime: "node", entry: "probe.mjs",
  }, 'console.log(JSON.stringify({ status: process.env.TASKDUO_AUTONOMOUS === "1" ? "ok" : "error" }));');
  const [runner] = discoverSkillRunners([root], { includeDefaultRoots: false });
  const status = await probeSkillRunner(runner, { ...process.env, TASKDUO_AUTONOMOUS: "0" });
  assert.equal(status.status, "ok");
});

test("timed-out skill probes stop descendants and drain their inherited pipes", { skip: process.platform === "win32" }, async (t) => {
  const root = createTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeMockRunner(root, {
    schemaVersion: 1, id: "timeout-probe", displayName: "Probe", runtime: "node", entry: "probe.mjs",
  }, `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(`
      const fs = require("node:fs");
      fs.writeFileSync("probe-ready", "");
      process.on("SIGTERM", () => { fs.writeFileSync("probe-stopped", ""); process.exit(); });
      const timer = setTimeout(() => process.exit(19), 2500);
    `)}], { stdio: "inherit" });
    process.on("SIGTERM", () => child.once("exit", () => process.exit()));
  `);
  const [runner] = discoverSkillRunners([root], { includeDefaultRoots: false });
  const status = await probeSkillRunner(runner, undefined, 600);
  assert.equal(status.status, "error");
  assert.match(status.message, /timed out/i);
  assert.equal(fs.existsSync(path.join(root, "probe-ready")), true);
  assert.equal(fs.existsSync(path.join(root, "probe-stopped")), true);
});

test("the skill probe lifecycle force-stops a Windows tree before discarding inherited pipes", async () => {
  const child = new EventEmitter();
  child.pid = process.pid + 1;
  const calls = [];
  child.stdout = { destroy: () => calls.push("stdout") };
  child.stderr = { destroy: () => calls.push("stderr") };

  const result = new Promise((resolve) => {
    observeChildProcessExit(child, {
      graceMs: 0,
      stopTree: (signal) => terminateProcessTree(child.pid, signal, {
        platform: "win32",
        spawnSyncFn: (command, args, options) => {
          assert.match(command, /(?:^|\\)taskkill(?:\.exe)?$/i);
          assert.equal(options.windowsHide, true);
          calls.push(args);
          return { status: 0 };
        },
        killFn() { assert.fail("taskkill successfully handled the tree"); },
      }),
      onExit: resolve,
    });
  });
  child.emit("exit", 0, null);
  assert.deepEqual(await result, { code: 0, signal: null, stopReason: "normal" });
  const forcedTree = ["/PID", String(child.pid), "/T", "/F"];
  assert.deepEqual(calls, [forcedTree, forcedTree, "stdout", "stderr"]);
});

test("Windows executable resolution favors a native binary ahead of PATH shims", async (t) => {
  const { findExecutable } = await import("../dist/commandBuilder.js");
  const first = createTempDir();
  const second = createTempDir();
  t.after(() => [first, second].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const shim = path.join(first, "agy.cmd");
  const executable = path.join(second, "agy.exe");
  fs.writeFileSync(shim, "", { mode: 0o755 });
  fs.writeFileSync(executable, "", { mode: 0o755 });
  const env = { PATH: `${first};${second}` };
  assert.equal(findExecutable("agy", env, "win32"), executable);
  assert.equal(findExecutable("agy.exe", env, "win32"), executable);
  fs.rmSync(executable);
  assert.equal(findExecutable("agy", env, "win32"), shim);
});
