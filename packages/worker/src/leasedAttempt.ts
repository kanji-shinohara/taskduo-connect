import { randomUUID } from "node:crypto";
import {
  boundAttemptFinishRequest,
  extractObservedFailureFacts,
  UnsupportedRunnerError,
  type AttemptFinishRequest,
  type ExecutionAttemptLease,
} from "@taskduo/runner-core";
import {
  retryTransientRequest,
  type Task,
  type TaskDuoClient,
  type WorkerSystemResources,
} from "@taskduo/sdk";
import {
  buildWorkerTaskPrompt,
  invocationDiagnostics,
  invocationStartupError,
  resolveTaskDirectory,
  runAgentInvocation,
  stoppedInvocation,
  type InvocationResult,
} from "./agentInvocation.js";
import type { ExecutionStop } from "./childExecution.js";
import { untilExecutionStops, watchLease } from "./leaseWatch.js";
import { runRemotePostcheck, type PostcheckRegistry } from "./remotePostcheck.js";

interface AttemptContext {
  client: Pick<TaskDuoClient, "getTask" | "listProjects" | "heartbeatAttempt" | "finishAttemptWithRetry">;
  workerName: string;
  execution: ExecutionStop;
  postcheckRegistry?: PostcheckRegistry;
  systemResources(): WorkerSystemResources | undefined;
}

interface OutputProgress {
  lastOutputAt?: string;
  outputBytes: number;
}

function attemptIdentity(lease: ExecutionAttemptLease, workerName: string) {
  return { workerName, leaseToken: lease.leaseToken, fenceVersion: lease.fenceVersion };
}

async function execute(
  task: Task | undefined,
  lease: ExecutionAttemptLease,
  { client, execution, postcheckRegistry }: AttemptContext,
  watch: ReturnType<typeof watchLease>,
  onOutput: (bytes: number) => void,
) {
  if (execution.reason) return { invocation: stoppedInvocation(lease.aiAgent, execution.reason) };
  let cwd: string;
  let invocation: InvocationResult;
  try {
    if (lease.postcheckSpec && !postcheckRegistry) {
      throw new UnsupportedRunnerError(lease.aiAgent, "Remote postcheck is disabled");
    }
    const claimedTask = task ?? await untilExecutionStops(execution, (signal) =>
      retryTransientRequest((retrySignal) => client.getTask(lease.taskId, { signal: retrySignal }), { signal }));
    if (claimedTask && claimedTask.id !== lease.taskId) {
      throw new Error("Resolved task did not match the execution lease");
    }
    const workingDirectory = claimedTask && await untilExecutionStops(execution, (signal) =>
      resolveTaskDirectory(claimedTask, client, lease, signal));
    if (!claimedTask || !workingDirectory || !await watch.confirmBeforeSpawn()) {
      return { invocation: stoppedInvocation(lease.aiAgent, execution.reason ?? "watchdog") };
    }
    const timeoutMs = (lease.timeoutSec ?? 1800) * 1000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new Error("Invalid leased attempt timeout");
    }
    cwd = workingDirectory;
    invocation = await runAgentInvocation(lease.aiAgent, {
      cwd,
      prompt: buildWorkerTaskPrompt(claimedTask, lease.aiAgent, {
        leased: true,
        retryContext: lease.retryContext,
        executionEnvironment: lease.executionEnvironment,
      }),
      model: lease.aiModel,
      effort: lease.effort,
      executionEnvironment: lease.executionEnvironment,
      cloud: lease.cloud,
      timeoutMs,
      env: {
        TASKDUO_TASK_ID: claimedTask.id,
        TASKDUO_ATTEMPT_ID: lease.attemptId,
        ...(lease.attemptScopeToken && { TASKDUO_ATTEMPT_TOKEN: lease.attemptScopeToken }),
        TASKDUO_LEASE_MODE: "v2",
      },
      execution,
      onOutput,
      canSpawn: watch.valid,
    });
  } catch (error) {
    const failed = execution.reason
      ? stoppedInvocation(lease.aiAgent, execution.reason)
      : invocationStartupError(lease.aiAgent, error);
    return { invocation: failed };
  }

  const { streamErrorDetected } = invocationDiagnostics(invocation);
  const successful = invocation.code === 0 && !invocation.signal && !streamErrorDetected &&
    invocation.stopReason === "normal" && watch.valid();
  const remotePostcheckResult = lease.postcheckSpec && successful
    ? await runRemotePostcheck(lease.postcheckSpec, cwd, postcheckRegistry, execution)
    : undefined;
  return { invocation, remotePostcheckResult };
}

async function finish(
  client: AttemptContext["client"], lease: ExecutionAttemptLease,
  request: AttemptFinishRequest,
): Promise<void> {
  const shutdown = request.stopReason === "worker_shutdown";
  try {
    await client.finishAttemptWithRetry(lease.attemptId, boundAttemptFinishRequest(request),
      shutdown ? { maxTotalMs: 10_000, signal: AbortSignal.timeout(10_000) } : undefined);
  } catch (error) {
    console.warn(`[Worker] Could not finish attempt ${lease.attemptId}:`, error);
  }
}

export async function releaseUnstartedLease(
  client: AttemptContext["client"], lease: ExecutionAttemptLease, workerName: string,
): Promise<void> {
  await finish(client, lease, {
    ...attemptIdentity(lease, workerName),
    finishRequestId: randomUUID(),
    exitCode: null, signal: null, stopReason: "worker_shutdown",
    finishedAt: new Date().toISOString(), outputLog: "", streamEvents: [],
    observedFailure: { failed: true, category: "cancelled" },
  });
}

export async function runLeasedAttempt(
  task: Task | undefined,
  lease: ExecutionAttemptLease,
  context: AttemptContext,
  ready?: Promise<void>,
): Promise<void> {
  const progress: OutputProgress = { outputBytes: 0 };
  const watch = watchLease(lease, context.execution, () => {
    const resources = context.systemResources();
    return context.client.heartbeatAttempt(lease.attemptId, {
      ...attemptIdentity(lease, context.workerName),
      ...progress,
      systemResources: resources && { ...resources },
    });
  });
  try {
    await ready;
    const started = Date.now();
    const startedMonotonic = performance.now();
    const { invocation, remotePostcheckResult } = await execute(task, lease, context, watch, (bytes) => {
      progress.lastOutputAt = new Date().toISOString();
      progress.outputBytes += bytes;
    });
    const { formatter, code: exitCode, signal, outputLogs } = invocation;
    const stopReason = invocation.stopReason === "normal"
      ? context.execution.reason ?? "normal"
      : invocation.stopReason;
    const diagnostics = invocationDiagnostics(invocation);
    await finish(context.client, lease, {
      ...attemptIdentity(lease, context.workerName),
      finishRequestId: randomUUID(),
      exitCode, signal, stopReason,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedMonotonic),
      outputLog: outputLogs,
      finalText: formatter.getFinalText(),
      streamEvents: diagnostics.streamEvents,
      observedFailure: extractObservedFailureFacts({ ...diagnostics, exitCode, signal, stopReason }),
      remotePostcheckResult,
    });
  } finally {
    watch.close();
  }
}
