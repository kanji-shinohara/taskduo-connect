import { spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { win32 } from "node:path";
import type { AttemptStopReason } from "./contracts.js";

type KillProcess = (pid: number, signal: NodeJS.Signals) => boolean | void;
type SpawnTaskkill = (
  command: string,
  args: string[],
  options: { stdio: "ignore"; windowsHide: true; timeout: number },
) => Pick<SpawnSyncReturns<Buffer>, "status" | "error">;

export interface TerminateProcessTreeOptions {
  platform?: NodeJS.Platform;
  killFn?: KillProcess;
  spawnSyncFn?: SpawnTaskkill;
}

function taskkillTree(pid: number, signal: NodeJS.Signals, spawnTaskkill: SpawnTaskkill): boolean {
  const root = process.env.SystemRoot;
  const executable = root && win32.isAbsolute(root) ? win32.join(root, "System32", "taskkill.exe") : "taskkill";
  const args = ["/PID", String(pid), "/T"];
  const options = { stdio: "ignore", windowsHide: true, timeout: 2_000 } as const;
  try {
    const result = spawnTaskkill(executable, signal === "SIGKILL" ? [...args, "/F"] : args, options);
    if (!result.error && result.status === 0) return true;
    // Force the tree before signalling the parent alone, while its PID can still locate descendants.
    if (signal !== "SIGKILL") {
      const forced = spawnTaskkill(executable, [...args, "/F"], options);
      return !forced.error && forced.status === 0;
    }
  } catch {
    // The caller can still signal the parent if taskkill is unavailable.
  }
  return false;
}

/** Signal a POSIX process group or a Windows process tree. */
export function terminateProcessTree(
  pid: number | undefined | null,
  signal: NodeJS.Signals = "SIGTERM",
  options: TerminateProcessTreeOptions = {},
): boolean {
  if (pid == null || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }

  const { platform = process.platform, killFn = process.kill, spawnSyncFn = spawnSync } = options;
  if (platform === "win32") {
    if (taskkillTree(pid, signal, spawnSyncFn)) return true;
  } else {
    try {
      return killFn(-pid, signal) !== false;
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ESRCH") {
        return false;
      }
    }
  }

  try {
    return killFn(pid, signal) !== false;
  } catch {
    return false;
  }
}

export interface ChildProcessExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stopReason: AttemptStopReason;
  error?: Error;
}

export interface ObserveChildProcessExitOptions {
  onExit: (result: ChildProcessExitResult) => void;
  stopTree?: (signal: NodeJS.Signals) => void;
  autoTerminateTree?: boolean;
  graceMs?: number;
}

export interface ChildProcessExitObserver {
  isStopping(): boolean;
  requestStop(reason: AttemptStopReason): void;
}

type ExitStatus = Pick<ChildProcessExitResult, "code" | "signal">;

/** Finalize once, allowing stdout and stderr to drain after the child exits. */
export function observeChildProcessExit(
  child: ChildProcess,
  options: ObserveChildProcessExitOptions,
): ChildProcessExitObserver {
  const graceMs = options.graceMs ?? 2_500;
  const stopTree = options.stopTree ?? ((signal: NodeJS.Signals) => {
    if (options.autoTerminateTree !== false && child.pid !== undefined) {
      terminateProcessTree(child.pid, signal);
    }
  });
  let observedExit: ExitStatus | undefined;
  let requestedReason: AttemptStopReason | undefined;
  let observedError: Error | undefined;
  let finalized = false;
  let escalationTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  function finalize(status: ExitStatus): void {
    if (finalized) return;
    finalized = true;
    clearTimeout(escalationTimer);
    clearTimeout(drainTimer);
    options.onExit({
      ...status,
      stopReason: requestedReason ?? "normal",
      ...(observedError && { error: observedError }),
    });
  }

  function signalTree(signal: NodeJS.Signals): void {
    try {
      stopTree(signal);
    } catch (error) {
      observedError ??= error instanceof Error ? error : new Error(String(error));
    }
  }

  child.on("error", (error: Error) => {
    if (finalized) return;
    observedError ??= error;
    if (observedExit) return;
    requestedReason ??= "startup_error";
    finalize({ code: null, signal: null });
  });

  child.once("exit", (code, signal) => {
    if (finalized) return;
    const status = { code, signal };
    observedExit = status;
    clearTimeout(escalationTimer);
    drainTimer = setTimeout(() => {
      signalTree("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      finalize(status);
    }, graceMs);
    signalTree("SIGKILL");
  });

  child.once("close", (code, signal) => finalize(observedExit ?? { code, signal }));

  function isStopping(): boolean {
    return finalized || observedExit !== undefined || requestedReason !== undefined;
  }

  return {
    isStopping,
    requestStop(reason) {
      if (isStopping()) return;
      requestedReason = reason;
      escalationTimer = setTimeout(() => signalTree("SIGKILL"), graceMs);
      signalTree("SIGTERM");
    },
  };
}
