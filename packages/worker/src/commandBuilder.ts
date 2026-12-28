/**
 * @taskduo/worker - AgentCommandBuilder
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  buildBuiltInCommandSpec,
  ensureAutonomousEnv,
  sanitizeModelSpec,
  UnsupportedRunnerError,
  type CloudExecutionConfig,
  type ExecutionEnvironment,
} from "@taskduo/runner-core";
import {
  buildAgyCloudPtyCommand,
  buildClaudeCloudPtyCommand,
  supportsAgyPtyCloudRunner,
  supportsClaudePtyCloudRunner,
} from "./cloudPtyBridge.js";
import type { SupportedAgent } from "./streamFormatter.js";
import {
  discoverSkillRunners,
  type DiscoveredSkillRunner,
  parseRunnerDirsEnv,
  resolveRunnerRuntime,
} from "./skillRunnerRegistry.js";

export interface AgentExecutionOptions {
  prompt: string;
  model?: string | null;
  effort?: "low" | "medium" | "high" | null;
  timeout?: string;
  project?: string | null;
  cwd?: string;
  executionEnvironment?: ExecutionEnvironment | null;
  cloud?: CloudExecutionConfig | null;
}

export interface AgentCommandConfig {
  cmd: string;
  args: string[];
  useShell: boolean;
  env: Record<string, string>;
  stdinInput?: string;
  streamFormat?: "stream-json" | "codex-jsonl" | "plain-text";
}

export function getAgentSpawnEnv(extraEnv?: Record<string, string | undefined>): Record<string, string> {
  const isWin = process.platform === "win32";
  const pathSeparator = isWin ? ";" : ":";
  const userHome = os.homedir();

  const standardSearchDirs = isWin
    ? [
        path.dirname(process.execPath),
        path.join(userHome, "AppData", "Roaming", "npm"),
        path.join(userHome, ".local", "bin"),
        path.join(userHome, ".antigravity", "antigravity", "bin"),
        "C:\\Program Files\\nodejs",
      ]
    : [
        path.dirname(process.execPath),
        path.join(userHome, ".local", "bin"),
        path.join(userHome, ".antigravity", "antigravity", "bin"),
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ];

  // Dynamic nvm detection
  if (!isWin) {
    const nvmDir = path.join(userHome, ".nvm", "versions", "node");
    if (fs.existsSync(nvmDir)) {
      try {
        const versions = fs.readdirSync(nvmDir).sort();
        if (versions.length > 0) {
          const latest = versions[versions.length - 1];
          standardSearchDirs.unshift(path.join(nvmDir, latest, "bin"));
        }
      } catch {
        // ignore
      }
    }
  }

  const currentPath = process.env.PATH || "";
  const combinedPath = [...standardSearchDirs, currentPath].filter(Boolean).join(pathSeparator);

  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    PATH: combinedPath,
  };

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) {
        env[k] = v;
      }
    }
  }

  if (isWin) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "TASKDUO_AUTONOMOUS") delete env[key];
    }
  }
  return ensureAutonomousEnv(env);
}

export function findExecutable(name: string, env: Record<string, string>, platform: string = process.platform): string | null {
  const isWin = platform === "win32";
  const pathSep = isWin ? ";" : ":";
  const dirs = (env.PATH || "").split(pathSep)
    .map((dir) => dir.replace(/^"|"$/g, ""))
    .filter((dir) => path.isAbsolute(dir));
  const exts = isWin && !/\.(exe|cmd|bat)$/i.test(name) ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const ext of exts) {
    for (const dir of dirs) {
      const fullPath = path.join(dir, `${name}${ext}`);
      try {
        if (!fs.statSync(fullPath, { throwIfNoEntry: false })?.isFile()) continue;
        fs.accessSync(fullPath, fs.constants.X_OK);
        return fullPath;
      } catch {
        // Skip inaccessible executables.
      }
    }
  }
  return null;
}

const RUNTIME_ENV = /^(?:PATH|HOME|USER|LOGNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|TERM|COLORTERM|XDG_(?:CACHE|CONFIG|DATA|STATE)_HOME|TASKDUO_(?:BASE_URL|API_URL))$/i;

export function getMinimalRuntimeEnv(env = process.env): Record<string, string> {
  const minimal: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (RUNTIME_ENV.test(key) && value !== undefined) minimal[key] = value;
  }
  // macOS LaunchAgent / stripped environments may omit USER/LOGNAME, which breaks
  // Keychain account lookup (e.g. Claude Code OAuth credentials under `-a $USER`).
  if (!minimal.USER || !minimal.LOGNAME) {
    try {
      const username = os.userInfo().username;
      if (username) {
        if (!minimal.USER) minimal.USER = username;
        if (!minimal.LOGNAME) minimal.LOGNAME = username;
      }
    } catch {
      // Ignore environments without passwd entries
    }
  }
  return ensureAutonomousEnv(minimal);
}

export function sanitizeModelName(agent: SupportedAgent, rawModel?: string | null): string | undefined {
  return sanitizeModelSpec(agent, rawModel);
}

function buildSkillCommand(
  runner: DiscoveredSkillRunner,
  options: AgentExecutionOptions,
  env: Record<string, string>,
): AgentCommandConfig {
  const runtime = resolveRunnerRuntime(runner, env);
  if (runtime.unavailableReason !== undefined) {
    throw new UnsupportedRunnerError(runner.manifest.id, runtime.unavailableReason);
  }

  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const args = [...runtime.prefixArgs, "--workdir", cwd, "--auto"];
  const capabilities = runner.manifest.capabilities;
  const model = sanitizeModelName(runner.manifest.id, options.model);
  if (model && capabilities?.supportsModelSelection !== false) args.push("--model", model);
  if (options.effort && capabilities?.supportsEffort) args.push("--effort", options.effort);

  const supportsStdin = capabilities?.supportsStdin !== false;
  args.push(...(supportsStdin ? ["--stdin"] : ["-p", options.prompt]));
  const useShell = runtime.useShell ||
    (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(runtime.cmd));
  return {
    cmd: runtime.cmd,
    args,
    useShell,
    env,
    ...(supportsStdin ? { stdinInput: options.prompt } : {}),
    ...(capabilities?.streamFormat ? { streamFormat: capabilities.streamFormat } : {}),
  };
}

export function buildAgentCommand(
  agent: SupportedAgent,
  options: AgentExecutionOptions,
  extraEnv?: Record<string, string | undefined>,
): AgentCommandConfig {
  const env = getAgentSpawnEnv(extraEnv);
  const leased = extraEnv?.TASKDUO_LEASE_MODE === "v2";
  const childEnv = leased ? {
    ...getMinimalRuntimeEnv(env),
    TASKDUO_ATTEMPT_ID: extraEnv.TASKDUO_ATTEMPT_ID!,
    ...(extraEnv.TASKDUO_ATTEMPT_TOKEN && { TASKDUO_ATTEMPT_TOKEN: extraEnv.TASKDUO_ATTEMPT_TOKEN }),
    TASKDUO_TASK_ID: extraEnv.TASKDUO_TASK_ID!,
    TASKDUO_LEASE_MODE: "v2",
  } : env;
  const customDirs = extraEnv?.TASKDUO_SKILL_RUNNERS_DIR !== undefined
    ? parseRunnerDirsEnv(extraEnv.TASKDUO_SKILL_RUNNERS_DIR)
    : undefined;
  const matched = discoverSkillRunners(customDirs).find(
    (runner) => runner.manifest.id.toLowerCase() === agent.trim().toLowerCase(),
  );
  if (matched) return buildSkillCommand(matched, options, childEnv);

  const spec = buildBuiltInCommandSpec({
    runnerId: agent,
    prompt: options.prompt,
    model: options.model,
    effort: options.effort,
    cwd: options.cwd && path.resolve(options.cwd),
    logFile: options.cwd ? path.join(os.tmpdir(), "agy_cli.log") : undefined,
    printTimeout: options.timeout,
    platform: process.platform,
    preferStdin: leased,
  });
  const found = spec.binaryCandidates.map((name) => findExecutable(name, env)).find(Boolean);
  if (!found && leased) throw new UnsupportedRunnerError(spec.runnerId, "Executable not found on PATH");
  const cmd = found ?? spec.binaryCandidates[0];

  if (options.executionEnvironment === "cloud") {
    const cloudConfig = options.cloud ?? undefined;
    const resolvedModel = sanitizeModelName(spec.runnerId as SupportedAgent, options.model);

    if (spec.runnerId === "antigravity") {
      const agyCloudArgs: string[] = [
        "--log-file",
        path.join(os.tmpdir(), "agy_cli.log"),
        "--remote-agent",
      ];
      if (cloudConfig?.newProject) {
        agyCloudArgs.push("--new-project");
      } else if (cloudConfig?.project?.trim()) {
        agyCloudArgs.push("--project", cloudConfig.project.trim());
      }
      if (resolvedModel) agyCloudArgs.push("--model", resolvedModel);
      const hasEffortInModel = Boolean(
        resolvedModel && /-(?:high|medium|low|xhigh|max)$/i.test(resolvedModel),
      );
      if (options.effort && !hasEffortInModel) agyCloudArgs.push("--effort", options.effort);
      agyCloudArgs.push("--dangerously-skip-permissions");

      if (env.TASKDUO_AGY_CLOUD_HEADLESS === "1") {
        agyCloudArgs.push("--output-format", "stream-json");
        if (leased) {
          agyCloudArgs.push("--input-format", "stream-json");
          return {
            cmd,
            args: agyCloudArgs,
            env: childEnv,
            useShell: false,
            stdinInput: `${JSON.stringify({ event: "user", message: { content: options.prompt } })}\n`,
            streamFormat: "stream-json",
          };
        }
        agyCloudArgs.push("--print", options.prompt);
        return {
          cmd,
          args: agyCloudArgs,
          env: childEnv,
          useShell: false,
          streamFormat: "stream-json",
        };
      }

      if (supportsAgyPtyCloudRunner(env)) {
        const ptySpec = buildAgyCloudPtyCommand(cmd, agyCloudArgs, options.prompt, env);
        return {
          cmd: ptySpec.cmd,
          args: ptySpec.args,
          env: childEnv,
          useShell: false,
          stdinInput: ptySpec.stdinInput,
          streamFormat: ptySpec.streamFormat,
        };
      }
    }

    if (spec.runnerId === "claude") {
      const session = cloudConfig?.session?.trim();
      if (session) {
        const args = ["--cloud", session, "-p", "--output-format", "stream-json", "--verbose"];
        if (resolvedModel) args.push("--model", resolvedModel);
        if (options.effort) args.push("--effort", options.effort);
        return {
          cmd,
          args,
          env: childEnv,
          useShell: false,
          stdinInput: options.prompt,
          streamFormat: "stream-json",
        };
      }

      if (supportsClaudePtyCloudRunner(env)) {
        const claudeExtraArgs: string[] = [];
        if (cloudConfig?.environment?.trim()) {
          claudeExtraArgs.push("--environment", cloudConfig.environment.trim());
        }
        if (cloudConfig?.sessionName?.trim()) {
          claudeExtraArgs.push("--name", cloudConfig.sessionName.trim());
        }
        if (resolvedModel) claudeExtraArgs.push("--model", resolvedModel);
        if (options.effort) claudeExtraArgs.push("--effort", options.effort);
        const ptySpec = buildClaudeCloudPtyCommand(cmd, claudeExtraArgs, options.prompt, env);
        return {
          cmd: ptySpec.cmd,
          args: ptySpec.args,
          env: childEnv,
          useShell: false,
          stdinInput: ptySpec.stdinInput,
          streamFormat: ptySpec.streamFormat,
        };
      }
    }

    if (spec.runnerId === "kiro") {
      const args = ["chat", "--agent-engine", "v3", "--no-interactive", "--cloud"];
      if (cloudConfig?.repo?.trim()) args.push("--repo", cloudConfig.repo.trim());
      args.push("--output-format", "stream-json");
      if (resolvedModel) args.push("--model", resolvedModel);
      if (options.effort) args.push("--effort", options.effort);
      return {
        cmd,
        args,
        env: childEnv,
        useShell: false,
        stdinInput: options.prompt,
        streamFormat: "stream-json",
      };
    }
  }

  return {
    cmd,
    args: spec.args,
    env: childEnv,
    useShell: spec.useShell && /\.(?:cmd|bat)$/i.test(cmd),
    stdinInput: spec.stdinInput,
    streamFormat: spec.streamFormat,
  };
}
