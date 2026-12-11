import { spawn, type SpawnOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  observeChildProcessExit,
  terminateProcessTree,
  type AttemptStopReason,
  type ChildProcessExitResult,
} from "@taskduo/runner-core";

export interface ExecutionStop {
  readonly reason: AttemptStopReason | undefined;
  requestStop(reason: AttemptStopReason): void;
  onChildStop(callback: (reason: AttemptStopReason) => void): () => void;
}

export function createExecutionStop(): ExecutionStop {
  let stopReason: AttemptStopReason | undefined;
  const stopCallbacks = new Set<(reason: AttemptStopReason) => void>();
  return {
    get reason() { return stopReason; },
    requestStop(reason) {
      if (stopReason) return;
      stopReason = reason;
      for (const stop of stopCallbacks) stop(reason);
    },
    onChildStop(callback) {
      stopCallbacks.add(callback);
      if (stopReason) callback(stopReason);
      return () => { stopCallbacks.delete(callback); };
    },
  };
}

interface ChildOptions extends SpawnOptions {
  stdinInput?: string;
  timeoutMs: number;
  onStdout?: (text: string, bytes: number) => void;
  onStderr?: (text: string, bytes: number) => void;
  onTimeout?: () => void;
  shouldStopOnOutput?: () => boolean;
}

function decodeOutput(handler?: (text: string, bytes: number) => void) {
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk: Buffer) { handler?.(decoder.write(chunk), chunk.length); },
    flush() {
      const remainder = decoder.end();
      if (remainder) handler?.(remainder, 0);
    },
  };
}

export async function runChild(
  command: string,
  args: string[],
  options: ChildOptions,
  execution: ExecutionStop,
): Promise<ChildProcessExitResult> {
  if (execution.reason) return { code: null, signal: null, stopReason: execution.reason };
  const { stdinInput, timeoutMs, onStdout, onStderr, onTimeout, shouldStopOnOutput, ...spawnOptions } = options;
  const child = spawn(command, args, {
    ...spawnOptions,
    detached: process.platform !== "win32",
    stdio: [stdinInput === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const stdout = decodeOutput(onStdout);
  const stderr = decodeOutput(onStderr);

  return new Promise((resolve) => {
    let stdinError: Error | undefined;
    const lifecycle = observeChildProcessExit(child, {
      stopTree: (signal) => { terminateProcessTree(child.pid, signal); },
      onExit(result) {
        clearTimeout(timeout);
        unbind();
        stdout.flush();
        stderr.flush();
        resolve(stdinError && !result.error ? { ...result, error: stdinError } : result);
      },
    });
    const timeout = setTimeout(() => {
      if (lifecycle.isStopping()) return;
      onTimeout?.();
      lifecycle.requestStop("hard_timeout");
    }, timeoutMs);
    const unbind = execution.onChildStop(lifecycle.requestStop);
    const read = (decoder: ReturnType<typeof decodeOutput>) => (chunk: Buffer) => {
      decoder.push(chunk);
      if (shouldStopOnOutput?.()) lifecycle.requestStop("startup_error");
    };
    child.stdout?.on("data", read(stdout));
    child.stderr?.on("data", read(stderr));
    if (stdinInput !== undefined && child.stdin) {
      child.stdin.on("error", (error) => { stdinError = new Error("Could not write agent stdin: " + error.message); });
      child.stdin.end(stdinInput);
    }
  });
}

/** Node joins shell arguments on Windows. Quote cmd-shim argv and reject expansion syntax. */
export function quoteCmdShimArgument(argument: string): string {
  if (/["%!?^\r\n\0]/.test(argument)) {
    throw new Error("UNSUPPORTED_RUNNER: Windows command shim cannot pass an argument safely");
  }
  return '"' + argument.replace(/\\+$/, "$&$&") + '"';
}
