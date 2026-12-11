import path from "node:path";
import {
  stripAnsi,
  type RemotePostcheckCommandResult,
  type RemotePostcheckResult,
  type RemotePostcheckSpec,
} from "@taskduo/runner-core";
import { createExecutionStop, runChild, type ExecutionStop } from "./childExecution.js";
import { hashRequiredFile, postcheckEnvironment, supportsRegularFilePostchecks } from "./postcheckFiles.js";

const TAIL_BYTES = 4096;

export interface RegisteredPostcheck {
  /** Absolute path to a trusted local executable. Windows shell shims are excluded. */
  executable: string;
  args?: readonly string[];
  /** Validates all request arguments; registrations without a validator accept no request args. */
  validateArgs?: (args: readonly string[]) => boolean;
}

export type PostcheckRegistry = Readonly<Record<string, RegisteredPostcheck>>;

interface ApprovedCheck {
  id: string;
  executable: string;
  args: string[];
}

function validExecutable(executable: string): boolean {
  return path.isAbsolute(executable) && (process.platform !== "win32" || /\.exe$/i.test(executable));
}

export function supportsRemotePostchecks(registry: PostcheckRegistry): boolean {
  return Object.values(registry).some((check) => validExecutable(check.executable)) ||
    supportsRegularFilePostchecks();
}

function approvedChecks(spec: RemotePostcheckSpec, registry: PostcheckRegistry): ApprovedCheck[] | undefined {
  if (spec.commands !== undefined && !Array.isArray(spec.commands)) return;
  if (spec.checks !== undefined && !Array.isArray(spec.checks)) return;
  const requested = [
    ...(spec.commands ?? []).map((id) => ({ id, args: undefined })),
    ...(spec.checks ?? []),
  ];
  const approved: ApprovedCheck[] = [];
  for (const entry of requested) {
    if (!entry || typeof entry.id !== "string") return;
    const { id, args = [] } = entry;
    const check = Object.hasOwn(registry, id) ? registry[id] : undefined;
    if (!check || !validExecutable(check.executable)) return;
    if (!Array.isArray(args) || args.length > 64 ||
        args.some((arg) => typeof arg !== "string" || arg.includes("\0") || Buffer.byteLength(arg) > 4096)) return;
    try {
      if (check.validateArgs ? !check.validateArgs(args) : args.length > 0) return;
    } catch {
      // A failing local validator cannot approve a request.
      return;
    }
    approved.push({ id, executable: check.executable, args: [...(check.args ?? []), ...args] });
  }
  return approved;
}

function appendTail(tail: Buffer, text: string): Buffer {
  const chunk = Buffer.from(text);
  if (chunk.length >= TAIL_BYTES) return Buffer.from(chunk.subarray(-TAIL_BYTES));
  return Buffer.concat([tail.subarray(-TAIL_BYTES + chunk.length), chunk]);
}

function decodeTail(tail: Buffer): string {
  let start = 0;
  while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
  return stripAnsi(tail.subarray(start).toString("utf8"));
}

async function runPostcheckCommand(
  check: ApprovedCheck, cwd: string, timeoutMs: number, execution: ExecutionStop,
): Promise<RemotePostcheckCommandResult> {
  const start = performance.now();
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  try {
    const exit = await runChild(check.executable, check.args, {
      cwd, shell: false, env: postcheckEnvironment(), timeoutMs,
      onStdout: (text) => { stdout = appendTail(stdout, text); },
      onStderr: (text) => { stderr = appendTail(stderr, text); },
    }, execution);
    if (exit.error) stderr = appendTail(stderr, exit.error.message);
    return {
      command: check.id, exitCode: exit.code, signal: exit.signal,
      stdoutTail: decodeTail(stdout), stderrTail: decodeTail(stderr),
      durationMs: Math.round(performance.now() - start),
      passed: exit.code === 0 && !exit.signal && exit.stopReason === "normal" && !exit.error,
    };
  } catch (error) {
    return {
      command: check.id, exitCode: null, signal: null, stdoutTail: decodeTail(stdout),
      stderrTail: decodeTail(appendTail(stderr, String(error))),
      durationMs: Math.round(performance.now() - start), passed: false,
    };
  }
}

export async function runRemotePostcheck(
  spec: RemotePostcheckSpec, cwd: string, registry: PostcheckRegistry = {},
  execution: ExecutionStop = createExecutionStop(),
): Promise<RemotePostcheckResult> {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { passed: false, summary: "Invalid postcheck specification" };
  }
  const checks = approvedChecks(spec, registry);
  if (!checks) return { passed: false, summary: "Rejected unapproved postcheck command" };
  const timeoutSec = spec.timeoutSec ?? 60;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > 3600) {
    return { passed: false, summary: "Invalid postcheck timeout" };
  }
  if (spec.requiredFiles !== undefined &&
      (!Array.isArray(spec.requiredFiles) || spec.requiredFiles.some((file) => typeof file !== "string"))) {
    return { passed: false, summary: "Invalid postcheck file list" };
  }
  const artifactHashes: Record<string, string> = Object.create(null);
  const missingFiles: string[] = [];
  const commandResults: RemotePostcheckCommandResult[] = [];
  for (const file of spec.requiredFiles ?? []) {
    if (execution.reason) break;
    const hash = await hashRequiredFile(cwd, file, execution, timeoutSec * 1000);
    if (hash === undefined) missingFiles.push(file);
    else artifactHashes[file] = hash;
  }
  for (const check of checks) {
    if (execution.reason) break;
    commandResults.push(await runPostcheckCommand(check, cwd, timeoutSec * 1000, execution));
  }
  return {
    passed: !execution.reason && missingFiles.length === 0 && commandResults.every((result) => result.passed),
    artifactHashes, missingFiles, commandResults,
  };
}
