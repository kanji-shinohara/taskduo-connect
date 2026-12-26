import {
  TaskDuoHttpError,
  retryTransientRequest,
  type ExecutionAttemptLease,
  type Task,
  type TaskDuoClient,
  type WorkerSystemResources,
} from "@taskduo/sdk";
import {
  BoundedText,
  boundAttemptFinishRequest,
  buildBuiltInCommandSpec,
  extractObservedFailureFacts,
  StructuredStreamParser,
  UnsupportedRunnerError,
  WORKER_PROTOCOL_VERSION_V2,
  WorkingDirectoryMissingError,
  type AttemptStopReason,
  type LeaseRetryContext,
  type WorkerCapabilities,
} from "@taskduo/runner-core/browser";
import { LeasedAttemptLifetime, untilStopped } from "./leasedAttemptLifetime";

const DESKTOP_CAPABILITIES: WorkerCapabilities = {
  attemptLease: true,
  structuredFinish: true,
  processTreeKill: true,
  remotePostcheck: false,
};
const INCOMPATIBLE_SERVER = "Desktop Agent requires a TaskDuo server with worker protocol v2 support.";
const SHUTDOWN_FINISH_MS = 5000;
const LEGACY_RELEASE_MS = 4000;

type AgentClient = Pick<TaskDuoClient, "pollWorkerTasks" | "finishAttemptWithRetry"> & Partial<
  Pick<TaskDuoClient, "sendHeartbeat" | "heartbeatAttempt" | "getTask" | "listProjects" | "updateTask">
>;
export type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface NativeResult {
  exitCode: number | null;
  signal: string | null;
  stopReason: AttemptStopReason;
  stdout: string;
  stderr: string;
  stdinError?: string;
}

function requestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function agentSupportsMcp(agentType?: string): boolean {
  const normalized = String(agentType || "").trim().toLowerCase();
  return normalized === "antigravity" || normalized === "claude" || normalized === "claude-code";
}

function taskPrompt(
  task: Task,
  agentType?: string,
  retryContext?: LeaseRetryContext | null,
): string {
  const content = task.content || task.description;
  let dods: unknown = task.dods;
  if (typeof dods === "string") {
    try {
      dods = JSON.parse(dods);
    } catch {
      dods = undefined;
    }
  }
  const requirements = Array.isArray(dods)
    ? dods.flatMap((dod) => typeof dod?.text === "string"
      ? [`- [${dod.completed ? "x" : " "}] ${dod.text}`]
      : [])
    : [];
  const supportsMcp = agentSupportsMcp(agentType);
  const completionInstruction = requirements.length
    ? supportsMcp
      ? `Task ID: ${task.id}\nWhen all work and DoD checks pass, call TaskDuo MCP task_complete(id: "${task.id}", summary: "...", dods: [...all items with completed: true]) before exiting (unless the task prompt explicitly forbids tool calls beyond a single command).`
      : "Please verify all DoD items and return the execution results in stdout (the Worker daemon will handle task completion in TaskDuo)."
    : undefined;
  const retryBanner = retryContext?.kind === "dod"
    ? [
        `🚨 [DoD Retry ${retryContext.attempt}/${retryContext.maxAttempts}] Previous attempt finished without closing the DoD items in TaskDuo.`,
        "Incomplete DoD items:",
        retryContext.incompleteDods?.length
          ? retryContext.incompleteDods.map((text, idx) => `  ${idx + 1}. ${text}`).join("\n")
          : "  (Verify all unclosed DoD items above)",
        supportsMcp
          ? `Action required: Verify whether the work from the previous attempt already succeeded before re-running external side effects, then call TaskDuo MCP task_complete(id: "${task.id}", summary: "...", dods: [...all items with completed: true]).`
          : "Action required: Verify all DoD items and include the expected completion output in stdout.",
      ].join("\n")
    : undefined;
  return [
    retryBanner,
    task.title,
    content,
    requirements.length ? `## Definition of Done\n${requirements.join("\n")}` : undefined,
    completionInstruction,
  ].filter(Boolean).join("\n\n");
}

async function resolveWorkingDirectory(
  client: AgentClient,
  task: Task,
  lease: ExecutionAttemptLease,
  invoke: TauriInvoke,
  signal: AbortSignal,
): Promise<string> {
  const project = typeof task.project === "object" ? task.project : undefined;
  const embeddedId = project?.id?.trim();
  const projectId = lease.projectId?.trim() || task.projectId?.trim() || embeddedId;
  const projectName = (typeof task.project === "string" ? task.project : project?.name)?.trim();
  if ([task.projectId?.trim(), embeddedId].some((id) => id && id !== projectId)) {
    throw new WorkingDirectoryMissingError("Lease and task project ID mismatch");
  }
  const candidates = new Set([
    lease.workingDirectory, !projectId || projectId === embeddedId ? project?.localPath : undefined,
  ]);
  const valid = (workingDir: string) => !signal.aborted &&
    invoke<boolean>("validate_leased_working_directory", { workingDir });
  for (const directory of candidates) {
    if (directory && await valid(directory)) return directory;
  }
  if (!signal.aborted && (projectId || projectName)) {
    const projects = await client.listProjects?.({ signal }).catch(() => undefined);
    const matches = projects?.filter((item) => projectId ? item.id === projectId : item.name.trim() === projectName);
    const directory = matches?.length === 1 ? matches[0].localPath : undefined;
    if (directory && !candidates.has(directory) && await valid(directory)) return directory;
  }
  throw new WorkingDirectoryMissingError(lease.workingDirectory || projectId || projectName || project
    ? "No existing directory configured for this lease"
    : "An explicit working directory is required for a lease without a project");
}

async function executeAgent(
  client: AgentClient,
  task: Task,
  lease: ExecutionAttemptLease,
  invoke: TauriInvoke,
  lifetime: LeasedAttemptLifetime,
): Promise<NativeResult | undefined> {
  const workingDir = await untilStopped(
    resolveWorkingDirectory(client, task, lease, invoke, lifetime.signal), lifetime.signal,
  );
  if (!workingDir || !await lifetime.canSpawn()) return;
  const request = {
    attemptId: lease.attemptId, runnerId: lease.aiAgent, prompt: taskPrompt(task, lease.aiAgent, lease.retryContext),
    attemptScopeToken: lease.attemptScopeToken ?? undefined,
    model: lease.aiModel ?? undefined, effort: lease.effort ?? undefined,
    timeoutSec: lease.timeoutSec ?? undefined, leaseToken: lease.leaseToken,
    leaseExpiresAtMs: lifetime.leaseExpiresAtMs, workingDir,
  };
  lifetime.markRunning();
  return invoke<NativeResult>("run_leased_agent_attempt", {
    request: Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined)),
  });
}

function parseExecution(agent: string, result: NativeResult | undefined, startupErrorMessage?: string) {
  if (!result) return {
    outputLog: startupErrorMessage ?? "", stderr: "", finalText: "",
    streamEvents: [], streamErrorDetected: false,
  };
  const { streamFormat } = buildBuiltInCommandSpec({ runnerId: agent, prompt: "" });
  const stdout = new StructuredStreamParser(agent, { streamFormat });
  const stderr = new StructuredStreamParser(agent, { streamFormat, diagnosticOnly: true });
  const outputLog = new BoundedText(512 * 1024);
  const diagnostics = new BoundedText(256 * 1024);
  appendStream(stdout, result.stdout, outputLog);
  appendStream(stderr, result.stderr, diagnostics);
  const stderrLog = diagnostics.toString();
  if (stderrLog) outputLog.append("\n" + stderrLog);
  if (startupErrorMessage) outputLog.append("\n" + startupErrorMessage);
  return {
    outputLog: outputLog.toString(),
    stderr: stderrLog,
    finalText: stdout.getFinalText(),
    streamEvents: [...stdout.getEvents(), ...stderr.getEvents()],
    streamErrorDetected: stdout.hasExecutionError() || stderr.hasExecutionError(),
  };
}

function appendStream(parser: StructuredStreamParser, captured: string, log: BoundedText): void {
  const chunkSize = 16 * 1024;
  for (let index = 0; index < captured.length; index += chunkSize) {
    log.append(parser.push(captured.slice(index, index + chunkSize)));
  }
  log.append(parser.flush());
}

export async function runLeasedAttempt(
  client: AgentClient,
  workerName: string,
  task: Task | undefined,
  lease: ExecutionAttemptLease,
  invoke: TauriInvoke,
  shutdown: AbortSignal,
  ready: Promise<void> = Promise.resolve(),
): Promise<void> {
  const identity = { workerName, leaseToken: lease.leaseToken, fenceVersion: lease.fenceVersion };
  const lifetime = new LeasedAttemptLifetime(client, lease, identity, invoke, shutdown);
  const startedAt = new Date();
  const start = performance.now();
  let result: NativeResult | undefined;
  let startupErrorMessage: string | undefined;
  try {
    await untilStopped(ready, lifetime.signal);
    if (!lifetime.signal.aborted) {
      if (lease.postcheckSpec) throw new UnsupportedRunnerError(lease.aiAgent, "remote postcheck is unsupported");
      const resolved = task ?? await untilStopped(
        client.getTask?.(lease.taskId, { signal: lifetime.signal }) ??
          Promise.reject(new Error("Could not resolve leased task")),
        lifetime.signal,
      );
      if (resolved) {
        if (resolved.id !== lease.taskId) throw new Error("Leased task ID did not match the response");
        result = await executeAgent(client, resolved, lease, invoke, lifetime);
      }
    }
  } catch (error) {
    startupErrorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    await lifetime.dispose();
  }
  startupErrorMessage ??= result?.stdinError;
  const stopReason = lifetime.stopReason ?? result?.stopReason ?? "startup_error";
  await finishLeasedAttempt(client, lease, identity, start, startedAt, stopReason, result, startupErrorMessage);
}

async function finishLeasedAttempt(
  client: AgentClient,
  lease: ExecutionAttemptLease,
  identity: { workerName: string; leaseToken: string; fenceVersion: number },
  start: number,
  startedAt: Date,
  stopReason: AttemptStopReason,
  result?: NativeResult,
  startupErrorMessage?: string,
): Promise<void> {
  const { outputLog, stderr, finalText, streamEvents, streamErrorDetected } =
    parseExecution(lease.aiAgent, result, startupErrorMessage);
  const exitCode = result?.exitCode ?? null;
  const signal = result?.signal ?? null;
  const observedFailure = extractObservedFailureFacts({
    output: outputLog, stderr, exitCode, signal, stopReason, streamEvents, streamErrorDetected, startupErrorMessage,
  });
  const options = stopReason === "worker_shutdown"
    ? { maxTotalMs: SHUTDOWN_FINISH_MS, signal: AbortSignal.timeout(SHUTDOWN_FINISH_MS) }
    : undefined;
  await client.finishAttemptWithRetry(lease.attemptId, boundAttemptFinishRequest({
    ...identity, finishRequestId: requestId(), exitCode, signal, stopReason,
    startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - start),
    outputLog, finalText, streamEvents, observedFailure,
  }), options);
}

async function releaseLegacyTasks(client: AgentClient, tasks: Task[] = []): Promise<void> {
  const updateTask = client.updateTask?.bind(client);
  await Promise.all(tasks.map(async (task) => {
    try {
      if (!updateTask) throw new Error("Legacy task release unavailable");
      await retryTransientRequest((signal) => updateTask(task.id, { status: "ai_todo", worker: null }, { signal }), {
        maxAttempts: 3, maxDelayMs: 500, maxTotalMs: LEGACY_RELEASE_MS,
      });
    } catch {
      console.warn("[AgentDaemon] Could not release an obsolete v1 task claim");
    }
  }));
}

function isDefinitivePollFailure(error: unknown): boolean {
  return error instanceof TaskDuoHttpError && error.status >= 400 && error.status < 500 &&
    ![408, 425, 429].includes(error.status);
}

export interface AgentDaemon {
  stop(): void;
  stopAndDrain(): Promise<void>;
}

export interface AgentDaemonOptions {
  maxConcurrency?: number;
}

function clampMaxConcurrency(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(8, Math.max(1, Math.floor(value)));
}

function clampPollIntervalMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(60_000, Math.max(500, Math.round(value)));
}

async function sampleSystemResources(invoke: TauriInvoke): Promise<WorkerSystemResources | undefined> {
  try {
    const result = await invoke<WorkerSystemResources | undefined>("collect_system_resources");
    if (result && typeof result === "object" && !Array.isArray(result) && result.cpu) return result;
  } catch {
    // Older native shells or test stubs may not implement collect_system_resources.
  }
  return undefined;
}

export function startAgentDaemon(
  client: AgentClient,
  workerName: string,
  invoke: TauriInvoke,
  intervalMs = 15000,
  onIncompatible?: (error: string) => void,
  options?: AgentDaemonOptions,
): AgentDaemon {
  const shutdown = new AbortController();
  const maxConcurrency = clampMaxConcurrency(options?.maxConcurrency);
  const capabilities: WorkerCapabilities = {
    ...DESKTOP_CAPABILITIES,
    ...(maxConcurrency > 1 ? { concurrentAttempts: true } : {}),
  };
  const activeAttemptIds = new Set<string>();
  const activePromises = new Set<Promise<void>>();
  let inFlightPoll: Promise<void> | undefined;
  let pendingClaimRequestId: string | undefined;
  let confirmed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const buildPayload = async (status: "idle" | "busy") => {
    const availableSlots = Math.max(0, maxConcurrency - activeAttemptIds.size);
    const systemResources = await sampleSystemResources(invoke);
    return {
      name: workerName,
      status,
      protocolVersion: WORKER_PROTOCOL_VERSION_V2,
      capabilities,
      ...(maxConcurrency > 1 || activeAttemptIds.size > 0
        ? {
            maxConcurrency,
            availableSlots,
            activeAttemptIds: [...activeAttemptIds],
          }
        : {}),
      ...(systemResources ? { systemResources } : {}),
    };
  };

  const stop = () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    shutdown.abort();
  };
  const pause = () => {
    console.warn("[AgentDaemon] " + INCOMPATIBLE_SERVER);
    onIncompatible?.(INCOMPATIBLE_SERVER);
    stop();
  };
  const scheduleNext = (delayMs: number) => {
    if (stopped || shutdown.signal.aborted) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      schedule();
    }, clampPollIntervalMs(delayMs, intervalMs));
  };
  const poll = async (): Promise<number> => {
    let nextDelayMs = intervalMs;
    try {
      const availableSlots = Math.max(0, maxConcurrency - activeAttemptIds.size);
      const basePayload = await buildPayload(availableSlots > 0 ? "idle" : "busy");
      if (shutdown.signal.aborted) return nextDelayMs;

      if (!confirmed && client.sendHeartbeat) {
        const heartbeat = await client.sendHeartbeat(basePayload);
        if (shutdown.signal.aborted) return nextDelayMs;
        if (heartbeat.protocolVersion !== WORKER_PROTOCOL_VERSION_V2) {
          pause();
          return nextDelayMs;
        }
        confirmed = true;
      }

      if (availableSlots <= 0) {
        if (client.sendHeartbeat) {
          await client.sendHeartbeat(basePayload);
        }
        return nextDelayMs;
      }

      pendingClaimRequestId ??= requestId();
      const response = await client.pollWorkerTasks({
        ...basePayload,
        claimRequestId: pendingClaimRequestId,
      });
      pendingClaimRequestId = undefined;
      nextDelayMs = clampPollIntervalMs(
        (response as { recommendedPollIntervalMs?: number }).recommendedPollIntervalMs,
        intervalMs,
      );
      const legacyClaim = response.protocolVersion !== WORKER_PROTOCOL_VERSION_V2 &&
        !response.attempts?.length && Boolean(response.tasks?.length);
      if (legacyClaim || (response.protocolVersion !== WORKER_PROTOCOL_VERSION_V2 && response.attempts === undefined)) {
        await releaseLegacyTasks(client, response.tasks);
        if (!shutdown.signal.aborted) pause();
        return nextDelayMs;
      }
      const tasks = new Map(response.tasks?.map((task) => [task.id, task]));
      const attempts = response.attempts ?? [];
      if (maxConcurrency > 1) {
        for (const lease of attempts) {
          activeAttemptIds.add(lease.attemptId);
          const execPromise = runLeasedAttempt(
            client,
            workerName,
            tasks.get(lease.taskId),
            lease,
            invoke,
            shutdown.signal,
            Promise.resolve(),
          )
            .catch(() => console.warn("[AgentDaemon] Attempt finish failed"))
            .finally(() => {
              activeAttemptIds.delete(lease.attemptId);
              activePromises.delete(execPromise);
            });
          activePromises.add(execPromise);
        }
      } else {
        let ready = Promise.resolve();
        const executions = attempts.map((lease) => {
          activeAttemptIds.add(lease.attemptId);
          const execPromise = runLeasedAttempt(
            client,
            workerName,
            tasks.get(lease.taskId),
            lease,
            invoke,
            shutdown.signal,
            ready,
          )
            .catch(() => console.warn("[AgentDaemon] Attempt finish failed"))
            .finally(() => {
              activeAttemptIds.delete(lease.attemptId);
              activePromises.delete(execPromise);
            });
          ready = execPromise;
          activePromises.add(execPromise);
          return execPromise;
        });
        await Promise.all(executions);
      }
    } catch (error) {
      if (!confirmed && client.sendHeartbeat && error instanceof TaskDuoHttpError &&
          [404, 405, 501].includes(error.status)) {
        pause();
        return nextDelayMs;
      }
      if (isDefinitivePollFailure(error)) pendingClaimRequestId = undefined;
      console.warn("[AgentDaemon] Poll failed");
    }
    return nextDelayMs;
  };

  const schedule = () => {
    if (inFlightPoll || stopped || shutdown.signal.aborted) return;
    inFlightPoll = poll()
      .then((delayMs) => scheduleNext(delayMs))
      .finally(() => { inFlightPoll = undefined; });
  };
  queueMicrotask(schedule);
  return {
    stop,
    async stopAndDrain() {
      stop();
      await inFlightPoll;
      await Promise.allSettled([...activePromises]);
    },
  };
}

/** A replacement settings effect waits for all work from the preceding configuration. */
export function createDaemonSlot() {
  let drained = Promise.resolve();
  let deactivate: (() => void) | undefined;
  let shuttingDown = false;
  return {
    start(create: () => Pick<AgentDaemon, "stopAndDrain">): () => void {
      if (shuttingDown) return () => {};
      deactivate?.();
      let disposed = false;
      let daemon: Pick<AgentDaemon, "stopAndDrain"> | undefined;
      const started = drained.then(() => { if (!disposed) daemon = create(); })
        .catch(() => console.warn("[AgentDaemon] Daemon startup failed"));
      const stop = () => {
        if (disposed) return;
        disposed = true;
        deactivate = undefined;
        drained = (daemon ? daemon.stopAndDrain() : started.then(() => daemon?.stopAndDrain()))
          .catch(() => console.warn("[AgentDaemon] Daemon drain failed"));
      };
      deactivate = stop;
      return stop;
    },
    shutdown(): Promise<void> {
      shuttingDown = true;
      deactivate?.();
      return drained;
    },
  };
}

export function listenForShutdown(
  events: EventTarget,
  slot: Pick<ReturnType<typeof createDaemonSlot>, "shutdown">,
  invoke: TauriInvoke,
): () => void {
  const event = "taskduo:shutdown-request";
  const confirm = () => {
    void slot.shutdown().then(() => invoke("confirm_app_shutdown"))
      .catch(() => console.warn("[AgentDaemon] Could not confirm app shutdown"));
  };
  events.addEventListener(event, confirm, { once: true });
  return () => events.removeEventListener(event, confirm);
}
