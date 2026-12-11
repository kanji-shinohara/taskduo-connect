import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runChild, type ExecutionStop } from "./childExecution.js";
import { findExecutable, getAgentSpawnEnv } from "./commandBuilder.js";

export function postcheckEnvironment(): Record<string, string> {
  const env: Record<string, string> = { TASKDUO_AUTONOMOUS: "1" };
  if (process.platform === "win32" && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }
  return env;
}

function relativeComponents(file: string): string[] | undefined {
  if (!file || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return;
  const parts = file.split(/[/\\]/).filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === ".." || /[:\0]/.test(part))) return;
  if (process.platform === "win32" && parts.some((part) => /[. ]$/.test(part))) return;
  return parts;
}

function platformHelperPython(): string | undefined {
  const searchEnv = getAgentSpawnEnv();
  const python = findExecutable("python3", searchEnv) ?? findExecutable("python", searchEnv);
  if (!python || (process.platform === "win32" && !/\.exe$/i.test(python))) return;
  return python;
}

function hasDescriptorPaths(): boolean {
  return process.platform === "linux" && existsSync("/proc/self/fd");
}

export function supportsRegularFilePostchecks(): boolean {
  return hasDescriptorPaths() || platformHelperPython() !== undefined;
}

async function openLinuxFile(root: string, parts: string[], signal: AbortSignal): Promise<FileHandle> {
  const dirs = [...root.split("/").filter(Boolean), ...parts.slice(0, -1)];
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let directory = await open("/", flags | constants.O_DIRECTORY);
  try {
    for (const part of dirs) {
      signal.throwIfAborted();
      const child = await open(`/proc/self/fd/${directory.fd}/${part}`, flags | constants.O_DIRECTORY);
      await directory.close();
      directory = child;
    }
    signal.throwIfAborted();
    return await open(`/proc/self/fd/${directory.fd}/${parts.at(-1)}`, flags);
  } finally {
    await directory.close();
  }
}

async function hashLinuxFile(root: string, parts: string[], signal: AbortSignal): Promise<string | undefined> {
  const file = await openLinuxFile(root, parts, signal);
  try {
    if (!(await file.stat()).isFile()) return;
    const stream = file.createReadStream({ autoClose: false, signal });
    const hash = createHash("sha256");
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

async function hashWithPlatformHelper(
  root: string, parts: string[], execution: ExecutionStop, timeoutMs: number,
): Promise<string | undefined> {
  // Node exposes descriptor-relative traversal through procfs on Linux only.
  const python = platformHelperPython();
  if (!python) return;
  const script = fileURLToPath(new URL("../scripts/postcheck_hash.py", import.meta.url));
  let stdout = "";
  const exit = await runChild(python, ["-I", "-S", script, root, ...parts], {
    env: postcheckEnvironment(), shell: false, timeoutMs,
    onStdout: (text) => { stdout = (stdout + text).slice(0, 128); },
  }, execution);
  const hash = stdout.trim();
  if (exit.code === 0 && exit.stopReason === "normal" && /^[\da-f]{64}$/.test(hash)) return hash;
}

export async function hashRequiredFile(
  root: string, file: string, execution: ExecutionStop, timeoutMs: number,
): Promise<string | undefined> {
  const parts = relativeComponents(file);
  if (!parts || execution.reason) return;
  const abort = new AbortController();
  const unbind = execution.onChildStop(() => abort.abort());
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return hasDescriptorPaths()
      ? await hashLinuxFile(root, parts, abort.signal)
      : await hashWithPlatformHelper(root, parts, execution, timeoutMs);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    unbind();
  }
}
