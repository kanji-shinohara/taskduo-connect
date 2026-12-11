/**
 * @taskduo/worker - Unified Skill Runner Protocol (USRP v1) Registry
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoundedText, ensureAutonomousEnv } from "@taskduo/runner-core";
import type { RunnerModelInfo, RunnerStatusInfo } from "@taskduo/sdk";
import { createExecutionStop, quoteCmdShimArgument, runChild } from "./childExecution.js";
import { findExecutable, getAgentSpawnEnv } from "./commandBuilder.js";

export interface SkillRunnerManifest {
  schemaVersion: number;
  id: string;
  displayName: string;
  vendor?: string;
  runtime: "node" | "python" | "binary";
  entry: string;
  requiresSkills?: string[];
  defaultModel?: string;
  capabilities?: {
    streamFormat?: "stream-json" | "codex-jsonl" | "plain-text";
    supportsStdin?: boolean;
    supportsModelSelection?: boolean;
    supportsEffort?: boolean;
    supportsQuota?: boolean;
  };
}

export interface DiscoveredSkillRunner {
  manifest: SkillRunnerManifest;
  skillDir: string;
  manifestPath: string;
  discoveryRoots: string[];
}

export interface SkillDiscoveryOptions {
  includeDefaultRoots?: boolean;
}

export type ResolvedRunnerRuntime =
  | {
      cmd: string;
      prefixArgs: string[];
      useShell: boolean;
      unavailableReason?: undefined;
    }
  | {
      cmd?: undefined;
      prefixArgs?: undefined;
      useShell?: undefined;
      unavailableReason: string;
    };

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function parseRunnerDirsEnv(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const sepPattern = process.platform === "win32" ? /[,;]+/ : /[,:]+/;
  return raw
    .split(sepPattern)
    .map((p) => expandHome(p))
    .filter(Boolean);
}

export function getSkillDiscoveryRoots(
  customDirs?: string[],
  options?: SkillDiscoveryOptions,
): string[] {
  const priorityDirs =
    customDirs !== undefined
      ? customDirs.map((d) => expandHome(d)).filter(Boolean)
      : parseRunnerDirsEnv(process.env.TASKDUO_SKILL_RUNNERS_DIR);

  if (options?.includeDefaultRoots === false) {
    return priorityDirs;
  }

  const home = os.homedir();
  const defaultRoots = [
    path.join(home, ".agents", "skills"),
    path.join(home, ".gemini", "config", "skills-pool"),
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".claude", "skills"),
  ];

  return [...priorityDirs, ...defaultRoots];
}

function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function parseManifestFile(manifestPath: string): SkillRunnerManifest | null {
  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;

    const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
    const entry = typeof parsed.entry === "string" ? parsed.entry.trim() : "";
    const runtime = parsed.runtime;

    if (!id || !entry) return null;
    if (runtime !== "node" && runtime !== "python" && runtime !== "binary") {
      return null;
    }

    return {
      schemaVersion: typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 1,
      id,
      displayName:
        typeof parsed.displayName === "string" && parsed.displayName.trim()
          ? parsed.displayName.trim()
          : id,
      ...(typeof parsed.vendor === "string" && parsed.vendor.trim()
        ? { vendor: parsed.vendor.trim() }
        : {}),
      runtime,
      entry,
      ...(Array.isArray(parsed.requiresSkills)
        ? {
            requiresSkills: parsed.requiresSkills.filter(
              (s: unknown): s is string => typeof s === "string" && s.trim().length > 0,
            ),
          }
        : {}),
      ...(typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
        ? { defaultModel: parsed.defaultModel.trim() }
        : {}),
      ...(parsed.capabilities && typeof parsed.capabilities === "object"
        ? { capabilities: parsed.capabilities }
        : {}),
    };
  } catch {
    return null;
  }
}

export function discoverSkillRunners(
  customDirs?: string[],
  options?: SkillDiscoveryOptions,
): DiscoveredSkillRunner[] {
  const roots = getSkillDiscoveryRoots(customDirs, options);
  const discovered: DiscoveredSkillRunner[] = [];
  const seenIds = new Set<string>();

  const registerCandidate = (skillDir: string, manifestPath: string) => {
    if (!isExistingFile(manifestPath)) return;
    const manifest = parseManifestFile(manifestPath);
    if (!manifest) return;
    const normalizedId = manifest.id.toLowerCase();
    if (seenIds.has(normalizedId)) return;
    seenIds.add(normalizedId);
    discovered.push({
      manifest,
      skillDir,
      manifestPath,
      discoveryRoots: roots,
    });
  };

  for (const rootDir of roots) {
    if (!isExistingDirectory(rootDir)) continue;

    // 1. Support a directory directly containing runner.json
    registerCandidate(rootDir, path.join(rootDir, "runner.json"));

    // 2. Support child skill directories (including symlinked directories)
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(rootDir).sort();
    } catch {
      continue;
    }

    for (const entryName of entries) {
      if (entryName.startsWith(".")) continue;
      const childDir = path.join(rootDir, entryName);
      if (!isExistingDirectory(childDir)) continue;
      registerCandidate(childDir, path.join(childDir, "runner.json"));
    }
  }

  return discovered;
}

function hasRequiredSkill(
  reqName: string,
  skillDir: string,
  discoveryRoots: string[],
): boolean {
  const siblingPath = path.join(path.dirname(skillDir), reqName);
  if (isExistingDirectory(siblingPath)) {
    return true;
  }

  for (const root of discoveryRoots) {
    if (path.basename(root) === reqName && isExistingDirectory(root)) {
      return true;
    }
    if (isExistingDirectory(path.join(root, reqName))) {
      return true;
    }
  }

  return false;
}

export function resolveRunnerRuntime(
  runner: DiscoveredSkillRunner,
  env?: Record<string, string>,
): ResolvedRunnerRuntime {
  const spawnEnv = env ?? getAgentSpawnEnv();
  const roots =
    runner.discoveryRoots && runner.discoveryRoots.length > 0
      ? runner.discoveryRoots
      : getSkillDiscoveryRoots();

  if (runner.manifest.requiresSkills && runner.manifest.requiresSkills.length > 0) {
    for (const reqName of runner.manifest.requiresSkills) {
      if (!hasRequiredSkill(reqName, runner.skillDir, roots)) {
        return { unavailableReason: `Missing required skill: ${reqName}` };
      }
    }
  }

  switch (runner.manifest.runtime) {
    case "node": {
      const entryAbsPath = path.resolve(runner.skillDir, runner.manifest.entry);
      if (!isExistingFile(entryAbsPath)) {
        return { unavailableReason: `Entry script not found: ${runner.manifest.entry}` };
      }
      return {
        cmd: process.execPath,
        prefixArgs: [entryAbsPath],
        useShell: false,
      };
    }

    case "python": {
      const entryAbsPath = path.resolve(runner.skillDir, runner.manifest.entry);
      if (!isExistingFile(entryAbsPath)) {
        return { unavailableReason: `Entry script not found: ${runner.manifest.entry}` };
      }
      if (process.platform === "win32") {
        const pyExe = findExecutable("python", spawnEnv);
        if (pyExe) {
          return { cmd: pyExe, prefixArgs: [entryAbsPath], useShell: false };
        }
        const pyLauncher = findExecutable("py", spawnEnv);
        if (pyLauncher) {
          return { cmd: pyLauncher, prefixArgs: ["-3", entryAbsPath], useShell: false };
        }
        const py3Exe = findExecutable("python3", spawnEnv);
        if (py3Exe) {
          return { cmd: py3Exe, prefixArgs: [entryAbsPath], useShell: false };
        }
        return { unavailableReason: "Python runtime not found" };
      }

      const posixPy =
        findExecutable("python3", spawnEnv) || findExecutable("python", spawnEnv);
      if (!posixPy) {
        return { unavailableReason: "Python runtime not found" };
      }
      return {
        cmd: posixPy,
        prefixArgs: [entryAbsPath],
        useShell: false,
      };
    }

    case "binary": {
      const relCandidate = path.resolve(runner.skillDir, runner.manifest.entry);
      const resolvedBin = isExistingFile(relCandidate)
        ? relCandidate
        : findExecutable(runner.manifest.entry, spawnEnv);
      if (!resolvedBin) {
        return { unavailableReason: `Binary not found: ${runner.manifest.entry}` };
      }
      const useShell =
        process.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin);
      return {
        cmd: resolvedBin,
        prefixArgs: [],
        useShell,
      };
    }
  }
}

interface ProbeExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

async function runRunnerProbeCommand(
  cmd: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; useShell: boolean },
  timeoutMs: number,
): Promise<ProbeExecResult> {
  const stdout = new BoundedText(256 * 1024);
  const stderr = new BoundedText(16 * 1024);
  const { cwd, env, useShell } = options;
  try {
    const quote = useShell ? quoteCmdShimArgument : (argument: string) => argument;
    const exit = await runChild(quote(cmd), args.map(quote), {
      cwd, env, shell: useShell, timeoutMs,
      onStdout: (text) => stdout.append(text),
      onStderr: (text) => stderr.append(text),
    }, createExecutionStop());
    return {
      code: exit.code, stdout: stdout.toString(), stderr: stderr.toString(),
      timedOut: exit.stopReason === "hard_timeout", spawnError: exit.error?.message,
    };
  } catch (error) {
    return {
      code: null, stdout: stdout.toString(), stderr: stderr.toString(),
      timedOut: false, spawnError: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseJsonFromStdout(stdout: string): any {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") || candidate.startsWith("[")) {
        try {
          return JSON.parse(candidate);
        } catch {
          // try previous line
        }
      }
    }
    return null;
  }
}

function normalizeModelList(parsed: any): RunnerModelInfo[] | undefined {
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.models)
      ? parsed.models
      : null;
  if (!rawList) return undefined;

  const models: RunnerModelInfo[] = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      const id = item.trim();
      models.push({ id, displayName: id });
    } else if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim()) {
      const id = item.id.trim();
      const displayName =
        typeof item.displayName === "string" && item.displayName.trim()
          ? item.displayName.trim()
          : typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : id;
      const effort =
        item.effort === "low" || item.effort === "medium" || item.effort === "high"
          ? item.effort
          : undefined;
      models.push({
        id,
        displayName,
        ...(effort ? { effort } : {}),
      });
    }
  }
  return models;
}

export async function probeSkillRunner(
  runner: DiscoveredSkillRunner,
  env?: Record<string, string>,
  timeoutMs = 8000,
): Promise<RunnerStatusInfo> {
  const spawnEnv = ensureAutonomousEnv(env ?? getAgentSpawnEnv());
  if (process.platform === "win32") {
    for (const key of Object.keys(spawnEnv)) {
      if (key !== "TASKDUO_AUTONOMOUS" && key.toUpperCase() === "TASKDUO_AUTONOMOUS") delete spawnEnv[key];
    }
  }
  const capability = runner.manifest.capabilities;
  const baseInfo: Omit<RunnerStatusInfo, "status"> = {
    id: runner.manifest.id,
    displayName: runner.manifest.displayName || runner.manifest.id,
    ...(runner.manifest.vendor ? { vendor: runner.manifest.vendor } : {}),
    isBuiltIn: false,
    capabilities: {
      supportsModelSelection: capability?.supportsModelSelection,
      supportsEffort: capability?.supportsEffort,
      supportsStdin: capability?.supportsStdin,
    },
    ...(runner.manifest.defaultModel ? { defaultModel: runner.manifest.defaultModel } : {}),
  };

  const resolved = resolveRunnerRuntime(runner, spawnEnv);
  if (resolved.unavailableReason !== undefined) {
    return {
      ...baseInfo,
      status: "unavailable",
      message: resolved.unavailableReason,
    };
  }

  const checkRes = await runRunnerProbeCommand(
    resolved.cmd,
    [...resolved.prefixArgs, "--check", "--json"],
    { cwd: runner.skillDir, env: spawnEnv, useShell: resolved.useShell },
    timeoutMs,
  );

  if (checkRes.timedOut) {
    return { ...baseInfo, status: "error", message: "Health check timed out" };
  }
  if (checkRes.spawnError) {
    return { ...baseInfo, status: "error", message: checkRes.spawnError };
  }

  const parsedCheck = parseJsonFromStdout(checkRes.stdout);
  let status: RunnerStatusInfo["status"] = checkRes.code === 0 ? "ok" : "error";
  let version: string | undefined;
  let message: string | undefined;

  if (parsedCheck && typeof parsedCheck === "object" && !Array.isArray(parsedCheck)) {
    if (
      parsedCheck.status === "ok" ||
      parsedCheck.status === "unavailable" ||
      parsedCheck.status === "error" ||
      parsedCheck.status === "offline"
    ) {
      status = parsedCheck.status;
    }
    if (typeof parsedCheck.version === "string" && parsedCheck.version.trim()) {
      version = parsedCheck.version.trim();
    }
    if (typeof parsedCheck.message === "string" && parsedCheck.message.trim()) {
      message = parsedCheck.message.trim();
    }
  } else if (checkRes.code !== 0) {
    message =
      checkRes.stderr.trim() ||
      checkRes.stdout.trim() ||
      `Exited with code ${checkRes.code}`;
  }

  let models: RunnerModelInfo[] | undefined;
  if (
    (status === "ok" || status === "unavailable") &&
    runner.manifest.capabilities?.supportsModelSelection !== false
  ) {
    const modelsRes = await runRunnerProbeCommand(
      resolved.cmd,
      [...resolved.prefixArgs, "--list-models", "--json"],
      { cwd: runner.skillDir, env: spawnEnv, useShell: resolved.useShell },
      timeoutMs,
    );
    if (!modelsRes.timedOut && !modelsRes.spawnError && modelsRes.code === 0) {
      models = normalizeModelList(parseJsonFromStdout(modelsRes.stdout));
    }
  }

  return {
    ...baseInfo,
    status,
    ...(version ? { version } : {}),
    ...(message ? { message } : {}),
    ...(models ? { models } : {}),
  };
}
