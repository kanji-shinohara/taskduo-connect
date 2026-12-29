/**
 * @taskduo/worker - WorkerRunner
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import { spawn, exec } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  retryTransientRequest,
  TaskDuoClient,
  TaskDuoHttpError,
  type Task,
  type RunnerStatusInfo,
  type WorkerPollResponse,
  type WorkerSystemResources,
} from "@taskduo/sdk";
import {
  DEFAULT_V2_WORKER_CAPABILITIES,
  WORKER_PROTOCOL_VERSION_V2,
  extractObservedFailureFacts,
  type AttemptStopReason,
  type ExecutionAttemptLease,
} from "@taskduo/runner-core";
import { findExecutable, getAgentSpawnEnv } from "./commandBuilder.js";
import {
  applyRetryResults,
  isHighLoad,
  mergeQuotaWithPrevious,
  transientFailedAgents,
  type QuotaAgentKey,
} from "./quotaResilience.js";
import {
  buildWorkerTaskPrompt,
  invocationDiagnostics,
  resolveTaskDirectory,
  runAgentInvocation,
  type InvocationResult,
} from "./agentInvocation.js";
import { createExecutionStop, quoteCmdShimArgument, runChild, type ExecutionStop } from "./childExecution.js";
import { releaseUnstartedLease, runLeasedAttempt } from "./leasedAttempt.js";
import { supportsRemotePostchecks, type PostcheckRegistry } from "./remotePostcheck.js";
import {
  discoverSkillRunners,
  probeSkillRunner,
} from "./skillRunnerRegistry.js";
import {
  buildRunnerCloudCapability,
  probeClaudeAuthSummary,
  type ClaudeAuthSummary,
} from "./cloudCapability.js";

const execAsync = promisify(exec);
const QUOTA_RETRY_DELAYS_MS = [15000, 30000];
const CLI_LOGIN_AGENTS = new Set(["agy", "claude", "codex", "kiro"]);
const CLI_LOGIN_QUOTA_RECHECK_MS = 90 * 1000;
const __filename = fileURLToPath((import.meta as any).url);
const __dirname = path.dirname(__filename);

export interface WorkerOptions {
  workerName?: string;
  pollIntervalMs?: number;
  busyHeartbeatIntervalMs?: number;
  maxConcurrency?: number;
  client?: TaskDuoClient;
  allowRemotePostcheck?: boolean;
  postcheckRegistry?: PostcheckRegistry;
}

export { buildWorkerTaskPrompt } from "./agentInvocation.js";
export type { PostcheckRegistry, RegisteredPostcheck } from "./remotePostcheck.js";

function markQuotaStale(quota: Record<string, unknown>, staleReason: "monitor_failed" | "monitor_unavailable") {
  return Object.fromEntries(Object.entries(quota).map(([key, value]) => [
    key,
    value && typeof value === "object" && !Array.isArray(value)
      ? { ...value, freshness: "stale", staleReason }
      : value,
  ]));
}

function isDefinitiveClaimError(error: unknown): boolean {
  return error instanceof TaskDuoHttpError && error.status >= 400 && error.status < 500 &&
    ![408, 425, 429].includes(error.status);
}

function legacyPollTasks(response: WorkerPollResponse): Task[] {
  if (response.protocolVersion !== undefined && response.protocolVersion !== 1) return [];
  return Array.isArray(response.tasks) ? response.tasks : [];
}

export function shouldRequireHumanReviewForCompletedTask(task: Task): boolean {
  const isScheduleWorkflowStep =
    (task as any).externalSource === "schedule-run" &&
    typeof (task as any).externalId === "string" &&
    (task as any).externalId.includes(":");
  if (isScheduleWorkflowStep) {
    return false;
  }
  return (task as any).reportRequired ?? true;
}

/**
 * Returns true if stdout/stderr indicates ThirdAI inference was blocked by IP restriction
 * or the local ThirdAI proxy failed to start (e.g. off-VPN execution).
 */
export function isThirdAiIpOrProxyUnavailable(output: string): boolean {
  return /IP制限により推論リクエストが拒否されました|ThirdAI Proxy failed to start/i.test(
    output || "",
  );
}

/**
 * Determines whether a failed opencode-thirdai invocation should fail over to Claude CLI.
 */
export function shouldFailoverThirdAiToClaude(
  agentType: string,
  exitCode: number,
  outputLogs: string,
  projectAiAgent?: string | null,
): boolean {
  if (String(agentType || "").trim().toLowerCase() !== "opencode-thirdai") {
    return false;
  }
  const hasFailure =
    exitCode !== 0 || isThirdAiIpOrProxyUnavailable(outputLogs);
  if (!hasFailure) {
    return false;
  }
  if (!projectAiAgent || !projectAiAgent.trim()) {
    return true;
  }
  const allowedAgents = projectAiAgent
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
  return allowedAgents.includes("claude");
}

const BUILT_IN_HEALTH = [
  { id: "agy", displayName: "Antigravity", vendor: "Google", candidates: ["agy"] },
  { id: "claude", displayName: "Claude Code", vendor: "Anthropic", candidates: ["claude"] },
  { id: "codex", displayName: "Codex", vendor: "OpenAI", candidates: ["codex"] },
  { id: "kiro", displayName: "Kiro CLI", vendor: "AWS", candidates: ["kiro-cli", "kiro"] },
];

async function probeRunnerBinary(
  candidates: string[],
  env: Record<string, string>,
): Promise<{ status: "ok" | "unavailable" | "error"; message?: string }> {
  const cmd = candidates.map((name) => findExecutable(name, env)).find(Boolean);
  if (!cmd) return { status: "unavailable", message: `${candidates[0]} CLI not found` };
  const shell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cmd);
  let stderr = "";
  try {
    const exit = await runChild(shell ? quoteCmdShimArgument(cmd) : cmd, ["--help"], {
      shell, env, timeoutMs: 8000, onStderr: (text) => { stderr += text; },
    }, createExecutionStop());
    if (exit.code === 0 && exit.stopReason === "normal") return { status: "ok" };
    const message = exit.stopReason === "hard_timeout"
      ? "Health check timed out"
      : exit.error?.message || stderr.trim() || `Exited with code ${exit.code}`;
    return { status: "error", message };
  } catch (error) {
    return { status: "error", message: String(error) };
  }
}

export class WorkerRunner {
  private client: TaskDuoClient;
  private workerName: string;
  private pollIntervalMs: number;
  private readonly maxConcurrency: number;
  private nextPollDelayMs?: number;
  private shouldStop = false;
  private readonly pollDelay = new AbortController();
  private readonly postcheckRegistry?: PostcheckRegistry;
  private pendingClaimRequestId?: string;
  private inFlightPoll?: Promise<void>;
  private readonly activeExecutions = new Map<
    string,
    { requestStop: (reason: AttemptStopReason) => void; done: Promise<void> }
  >();
  private get isBusy(): boolean {
    return this.activeExecutions.size > 0;
  }
  private get availableSlots(): number {
    return Math.max(0, this.maxConcurrency - this.activeExecutions.size);
  }
  private isCheckingHealth = false;
  private creditCheckPromise: Promise<void> | null = null;
  private busyHeartbeatInterval?: ReturnType<typeof setInterval>;
  private quotaRetryDelaysMs: readonly number[] = QUOTA_RETRY_DELAYS_MS;
  private busyHeartbeatIntervalMs: number;
  private healthInterval?: any;
  private creditInterval?: any;
  private cachedHealth: Record<
    string,
    { status: "ok" | "unavailable" | "error"; message?: string }
  > = {
    agy: { status: "ok" },
    claude: { status: "ok" },
    codex: { status: "ok" },
    kiro: { status: "ok" },
  };
  private cachedRunners: Record<string, RunnerStatusInfo> = {};
  private cachedQuota?: Record<string, unknown>;
  private cachedSystemResources?: WorkerSystemResources;
  private lastCpuTimes = os.cpus().map((cpu) => cpu.times);
  private lastCpuUsage = 0;

  constructor(options: WorkerOptions = {}) {
    this.client = options.client || new TaskDuoClient();
    this.workerName =
      options.workerName ||
      process.env.TASKDUO_WORKER_NAME ||
      `Worker-${os.hostname().replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    this.pollIntervalMs = options.pollIntervalMs || 5000;
    const configuredMax = options.maxConcurrency ?? Number(process.env.TASKDUO_WORKER_MAX_CONCURRENCY || "1");
    this.maxConcurrency = Number.isInteger(configuredMax) && configuredMax >= 1 ? Math.min(8, configuredMax) : 1;
    this.busyHeartbeatIntervalMs = options.busyHeartbeatIntervalMs ?? 20000;
    const enablePostcheck = options.allowRemotePostcheck ?? process.env.TASKDUO_WORKER_ALLOW_REMOTE_POSTCHECK === "1";
    // With an empty registry the worker supports file checks only.
    if (enablePostcheck === true) {
      const registry = { ...options.postcheckRegistry };
      if (supportsRemotePostchecks(registry)) this.postcheckRegistry = registry;
    }
  }

  stop(): void {
    this.shouldStop = true;
    for (const active of this.activeExecutions.values()) {
      active.requestStop("worker_shutdown");
    }
    this.pollDelay.abort();
    if (this.healthInterval) clearInterval(this.healthInterval);
    if (this.creditInterval) clearInterval(this.creditInterval);
    if (this.busyHeartbeatInterval) clearInterval(this.busyHeartbeatInterval);
  }

  async stopAndDrain(): Promise<void> {
    this.stop();
    await this.inFlightPoll;
    await Promise.allSettled([...this.activeExecutions.values()].map((entry) => entry.done));
  }

  private async trackExecution(
    run: (execution: ExecutionStop) => Promise<void>,
    executionKey: string = randomUUID(),
  ): Promise<void> {
    const execution = createExecutionStop();
    if (this.shouldStop) execution.requestStop("worker_shutdown");
    const done = Promise.resolve().then(() => run(execution));
    this.activeExecutions.set(executionKey, { requestStop: execution.requestStop, done });
    try {
      await done;
    } finally {
      this.activeExecutions.delete(executionKey);
    }
  }

  private resolveScriptPath(): string | null {
    const candidates = [
      path.resolve(__dirname, "../scripts/credit_monitor.py"),
      path.resolve(__dirname, "../../scripts/credit_monitor.py"),
      path.resolve(process.cwd(), "scripts/credit_monitor.py"),
      path.resolve(process.cwd(), "packages/worker/scripts/credit_monitor.py"),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  private async updateAgentHealth(): Promise<void> {
    if (this.isCheckingHealth) return;
    this.isCheckingHealth = true;
    try {
      const env = getAgentSpawnEnv();
      const [builtInStatuses, skillStatuses, claudeAuth] = await Promise.all([
        Promise.all(BUILT_IN_HEALTH.map(({ candidates }) => probeRunnerBinary(candidates, env))),
        Promise.all(discoverSkillRunners().map((runner) => probeSkillRunner(runner, env, 8000))),
        probeClaudeAuthSummary(env),
      ]);
      const nextHealth: WorkerRunner["cachedHealth"] = {};
      const nextRunners: Record<string, RunnerStatusInfo> = {};
      BUILT_IN_HEALTH.forEach(({ id, displayName, vendor }, index) => {
        const status = builtInStatuses[index];
        const cloud = buildRunnerCloudCapability({
          runnerId: id,
          runnerStatus: status.status,
          quota: this.cachedQuota,
          claudeAuth: id === "claude" ? claudeAuth : null,
          env,
        });
        nextHealth[id] = status;
        nextRunners[id] = {
          id, displayName, vendor, ...status, isBuiltIn: true,
          capabilities: { supportsModelSelection: true, cloudExecution: cloud.supported },
          cloud,
        } as RunnerStatusInfo;
      });

      for (const info of skillStatuses) {
        nextRunners[info.id] = info;
        nextHealth[info.id] = {
          status: info.status === "offline" ? "unavailable" : info.status,
          ...(info.message ? { message: info.message } : {}),
        };
      }

      this.cachedHealth = nextHealth;
      this.cachedRunners = nextRunners;
    } catch (err: any) {
      console.warn(`[Worker] Health check warning: ${err.message}`);
    } finally {
      this.isCheckingHealth = false;
    }
  }

  private refreshRunnerCloudCapabilitiesFromQuota(): void {
    const env = getAgentSpawnEnv();
    for (const [id, info] of Object.entries(this.cachedRunners)) {
      if (!info.isBuiltIn) continue;
      const prevCloud = (info as RunnerStatusInfo & { cloud?: import("./cloudCapability.js").RunnerCloudCapability }).cloud;
      const existingClaudeAuth: ClaudeAuthSummary | null =
        id === "claude" && prevCloud?.authStatus && prevCloud.authStatus !== "unknown"
          ? {
              loggedIn: prevCloud.authStatus === "ok",
              orgType: prevCloud.orgType ?? "unknown",
              ...(prevCloud.orgName ? { orgName: prevCloud.orgName } : {}),
            }
          : null;
      const cloud = buildRunnerCloudCapability({
        runnerId: id,
        runnerStatus: info.status,
        quota: this.cachedQuota,
        claudeAuth: existingClaudeAuth,
        env,
      });
      this.cachedRunners[id] = {
        ...info,
        capabilities: { ...info.capabilities, cloudExecution: cloud.supported },
        cloud,
      } as RunnerStatusInfo;
    }
  }

  private async readWorkerQuota(agents?: readonly QuotaAgentKey[]): Promise<
    Record<string, unknown> | undefined
  > {
    const scriptPath = this.resolveScriptPath();
    if (!scriptPath) return;
    const env = getAgentSpawnEnv();
    const pythonBin =
      findExecutable("python3", env) ||
      findExecutable("python", env) ||
      (process.platform === "win32" ? "python" : "python3");
    const agentArgs = agents?.length ? ` --agents ${agents.join(",")}` : "";
    const { stdout } = await execAsync(`"${pythonBin}" "${scriptPath}"${agentArgs}`, {
      env,
      timeout: 180000,
    });
    return JSON.parse(stdout);
  }

  private async checkWorkerCredits(): Promise<void> {
    try {
      const fetched = await this.readWorkerQuota();
      if (!fetched) {
        if (this.cachedQuota) this.cachedQuota = markQuotaStale(this.cachedQuota, "monitor_unavailable");
        return;
      }
      const parsed = await this.retryFailedQuotaUnderLoad(fetched);
      this.cachedQuota = {
        ...mergeQuotaWithPrevious(this.cachedQuota, parsed),
        updatedAt: new Date().toISOString(),
      };
      this.refreshRunnerCloudCapabilitiesFromQuota();
      console.log(`[Worker] Quota updated: Local credits refreshed.`);
    } catch (err: any) {
      if (this.cachedQuota) this.cachedQuota = markQuotaStale(this.cachedQuota, "monitor_failed");
      console.warn(`[Worker] Credit fetch warning: ${err.message}`);
    }
  }

  /** Load figures used to decide whether a failed CLI probe was load-induced. */
  private readLoadSnapshot(): { loadAverage: number[]; cpuCount: number } {
    return { loadAverage: os.loadavg(), cpuCount: os.cpus().length };
  }

  /**
   * PTY probes time out when the machine is saturated. Retry only the CLIs that failed
   * transiently, and only while the load is high, with growing back-off.
   */
  private async retryFailedQuotaUnderLoad(
    snapshot: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let current = snapshot;
    for (const delayMs of this.quotaRetryDelaysMs) {
      const failed = transientFailedAgents(current);
      if (!failed.length || this.shouldStop) break;
      const { loadAverage, cpuCount } = this.readLoadSnapshot();
      if (!isHighLoad(loadAverage, cpuCount)) break;
      console.warn(
        `[Worker] Quota fetch failed under high load (${loadAverage[0].toFixed(1)}/${cpuCount} cores) for ${failed.join(", ")}; retrying in ${delayMs / 1000}s`,
      );
      await sleep(delayMs);
      try {
        current = applyRetryResults(current, await this.readWorkerQuota(failed), failed);
      } catch (err: any) {
        console.warn(`[Worker] Quota retry warning: ${err.message}`);
      }
    }
    return current;
  }

  private async updateWorkerCredits(pushImmediately = false): Promise<void> {
    const requestedAt = Date.now();
    if (this.creditCheckPromise) {
      await this.creditCheckPromise;
      if (!pushImmediately) return;
      const updatedAt = Date.parse(String(this.cachedQuota?.updatedAt ?? ""));
      if (updatedAt >= requestedAt) {
        await this.pushQuotaHeartbeat();
        return;
      }
    }
    if (!this.creditCheckPromise) {
      const check = this.checkWorkerCredits();
      this.creditCheckPromise = check;
      void check.finally(() => {
        if (this.creditCheckPromise === check) this.creditCheckPromise = null;
      });
    }
    await this.creditCheckPromise;
    if (pushImmediately) await this.pushQuotaHeartbeat();
  }

  private calculateCpuUsage(cpus = os.cpus()): number {
    const previousCpuTimes = this.lastCpuTimes;
    this.lastCpuTimes = cpus.map((cpu) => cpu.times);
    if (cpus.length !== previousCpuTimes.length) return this.lastCpuUsage;

    let idleDelta = 0;
    let activeDelta = 0;
    for (const [index, { times }] of cpus.entries()) {
      const previous = previousCpuTimes[index];
      idleDelta += times.idle - previous.idle;
      activeDelta +=
        times.user - previous.user +
        (times.nice - previous.nice) +
        (times.sys - previous.sys) +
        (times.irq - previous.irq);
    }
    const totalDelta = idleDelta + activeDelta;
    if (totalDelta > 0) {
      const usagePercent = Math.min(
        100,
        Math.max(0, (activeDelta / totalDelta) * 100),
      );
      this.lastCpuUsage = Math.round(usagePercent * 10) / 10;
    }
    return this.lastCpuUsage;
  }

  private async readAvailableMemory(): Promise<{
    totalBytes: number;
    freeBytes: number;
  }> {
    try {
      if (process.platform === "darwin") {
        const { stdout } = await execAsync("vm_stat", { timeout: 3000 });
        const pageSize =
          Number(stdout.match(/page size of (\d+) bytes/)?.[1]) || 16384;
        const pageCounts = [
          "Pages purgeable",
          "Pages wired down",
          "Anonymous pages",
          "Pages occupied by compressor",
        ].map((label) =>
          Number(stdout.match(new RegExp(`^${label}:[ \\t]+(\\d+)`, "m"))?.[1]),
        );
        if (pageCounts.every(Number.isFinite)) {
          const [purgeablePages, wiredPages, anonPages, compressedPages] =
            pageCounts;
          const totalBytes = os.totalmem();
          const usedBytes = Math.min(
            totalBytes,
            Math.max(0, (anonPages - purgeablePages) * pageSize) +
              wiredPages * pageSize +
              compressedPages * pageSize,
          );
          return { totalBytes, freeBytes: Math.max(0, totalBytes - usedBytes) };
        }
      } else if (process.platform === "linux") {
        const meminfo = await fs.promises.readFile("/proc/meminfo", "utf8");
        const totalKB = Number(
          meminfo.match(/^MemTotal:[ \t]+(\d+)[ \t]+kB$/m)?.[1],
        );
        const freeKB = Number(
          meminfo.match(/^MemAvailable:[ \t]+(\d+)[ \t]+kB$/m)?.[1],
        );
        if (totalKB > 0 && Number.isFinite(totalKB) && Number.isFinite(freeKB)) {
          return { totalBytes: totalKB * 1024, freeBytes: freeKB * 1024 };
        }
      }
    } catch {
      // Fall back to Node's memory counters when platform-specific metrics are unavailable.
    }
    return { totalBytes: os.totalmem(), freeBytes: os.freemem() };
  }

  private async readDiskUsage(): Promise<WorkerSystemResources["disk"]> {
    // Measure the volume that hosts the user's home directory (APFS data volume on macOS).
    const diskPath =
      process.platform === "win32"
        ? path.parse(process.cwd()).root
        : os.homedir() || "/";
    try {
      const stat = await fs.promises.statfs(diskPath);
      const blockSize = Number(stat.bsize) || 4096;
      const totalBytes = Number(stat.blocks) * blockSize;
      const freeBytes = Number(stat.bavail) * blockSize;
      if (!(totalBytes > 0)) return undefined;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        path: process.platform === "win32" ? diskPath : "/",
        totalBytes,
        freeBytes,
        usedBytes,
        usagePercent: Math.round((usedBytes / totalBytes) * 1000) / 10,
      };
    } catch {
      return undefined;
    }
  }

  async collectSystemResources(): Promise<WorkerSystemResources> {
    const memory = await this.readAvailableMemory();
    const disk = await this.readDiskUsage();
    const totalBytes = memory.totalBytes;
    const freeBytes = Math.min(totalBytes, Math.max(0, memory.freeBytes));
    const usedBytes = totalBytes - freeBytes;
    const cpus = os.cpus();
    this.cachedSystemResources = {
      cpu: {
        model: cpus[0]?.model?.trim() || "Unknown CPU",
        cores: cpus.length,
        usagePercent: this.calculateCpuUsage(cpus),
        loadAvg: os.loadavg().map((value) => Math.round(value * 100) / 100),
      },
      memory: {
        totalBytes,
        freeBytes,
        usedBytes,
        usagePercent:
          totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
      },
      ...(disk ? { disk } : {}),
      updatedAt: new Date().toISOString(),
    };
    return this.cachedSystemResources;
  }

  /**
   * Start CLI one-click logins requested by the server on this machine.
   */
  private handleCliLoginRequests(agents?: unknown): void {
    if (!Array.isArray(agents) || agents.length === 0 || this.shouldStop) return;
    const unique = [...new Set(agents.map((a) => String(a).toLowerCase()))];
    let launched = false;
    for (const agent of unique) {
      if (!CLI_LOGIN_AGENTS.has(agent)) {
        console.warn(`[Worker] Ignored unsupported CLI login agent: ${agent}`);
        continue;
      }
      console.log(`[Worker] CLI login requested by server: ${agent}`);
      launched = this.launchCliLogin(agent) || launched;
    }
    if (launched) {
      // Re-check quota after the user has had time to finish the browser OAuth flow.
      setTimeout(() => {
        if (!this.shouldStop) void this.updateWorkerCredits(true);
      }, CLI_LOGIN_QUOTA_RECHECK_MS).unref?.();
    }
  }

  /**
   * Spawn `credit_monitor.py --login-async <agent>` detached (it drives the CLI login in a PTY).
   */
  private launchCliLogin(agent: string): boolean {
    const scriptPath = this.resolveScriptPath();
    if (!scriptPath) {
      console.warn("[Worker] CLI login skipped: credit_monitor.py not found");
      return false;
    }
    const env = getAgentSpawnEnv();
    const pythonBin =
      findExecutable("python3", env) ||
      findExecutable("python", env) ||
      (process.platform === "win32" ? "python" : "python3");
    try {
      const child = spawn(pythonBin, [scriptPath, "--login-async", agent], {
        env,
        detached: true,
        stdio: "ignore",
      });
      child.on("error", (err) =>
        console.warn(`[Worker] CLI login spawn error (${agent}): ${err.message}`),
      );
      child.unref();
      return true;
    } catch (err: any) {
      console.warn(`[Worker] CLI login spawn failed (${agent}): ${err.message}`);
      return false;
    }
  }

  private async pushQuotaHeartbeat(honorRefresh = false): Promise<void> {
    try {
      await this.collectSystemResources();
      if (this.shouldStop) return;
      const response = await this.client.sendHeartbeat({
        name: this.workerName,
        status: this.availableSlots === 0 ? "busy" : "idle",
        healthStatus: this.cachedHealth,
        runners: this.cachedRunners,
        quota: this.cachedQuota,
        systemResources: this.cachedSystemResources,
        activeAttemptIds: [...this.activeExecutions.keys()],
        availableSlots: this.availableSlots,
        maxConcurrency: this.maxConcurrency,
      });
      if (honorRefresh && response.refreshQuota && !this.shouldStop) {
        void this.updateWorkerCredits(true);
      }
      this.handleCliLoginRequests(response.cliLogin);
    } catch (err: any) {
      console.warn(`[Worker] Heartbeat warning: ${err.message}`);
    }
  }

  async start(): Promise<void> {
    if (this.shouldStop) return;
    console.log("==================================================");
    console.log("🚀 TaskDuo Autonomous Worker Daemon");
    console.log(`💻 Worker Name  : ${this.workerName}`);
    console.log(`⏱️  Poll Interval: ${this.pollIntervalMs}ms`);
    console.log("==================================================");

    void this.updateAgentHealth();
    void this.updateWorkerCredits(true);
    this.busyHeartbeatInterval = setInterval(() => {
      if (this.isBusy) void this.pushQuotaHeartbeat(true);
    }, this.busyHeartbeatIntervalMs);
    this.healthInterval = setInterval(
      () => void this.updateAgentHealth(),
      60000,
    );
    this.creditInterval = setInterval(
      () => void this.updateWorkerCredits(),
      150000,
    );

    while (!this.shouldStop) {
      if (this.availableSlots > 0) await this.poll();
      if (this.shouldStop) break;
      const delayMs = this.nextPollDelayMs ?? this.pollIntervalMs;
      this.nextPollDelayMs = undefined;
      await sleep(delayMs, undefined, { signal: this.pollDelay.signal }).catch((error: Error) => {
        if (error.name !== "AbortError") throw error;
      });
    }
  }

  private poll(): Promise<void> {
    if (!this.inFlightPoll) {
      this.inFlightPoll = this.pollAndExecute().finally(() => { this.inFlightPoll = undefined; });
    }
    return this.inFlightPoll;
  }

  private async pollAndExecute(): Promise<void> {
    try {
      await this.collectSystemResources();
      if (this.shouldStop) return;
      const claimRequestId = this.pendingClaimRequestId ??= randomUUID();
      const response = await this.client.pollWorkerTasks({
        name: this.workerName,
        status: this.availableSlots > 0 ? "idle" : "busy",
        protocolVersion: WORKER_PROTOCOL_VERSION_V2,
        capabilities: {
          ...DEFAULT_V2_WORKER_CAPABILITIES,
          remotePostcheck: Boolean(this.postcheckRegistry),
          concurrentAttempts: this.maxConcurrency > 1,
        },
        claimRequestId,
        healthStatus: this.cachedHealth,
        runners: this.cachedRunners,
        quota: this.cachedQuota,
        systemResources: this.cachedSystemResources,
        activeAttemptIds: [...this.activeExecutions.keys()],
        availableSlots: this.availableSlots,
        maxConcurrency: this.maxConcurrency,
      });
      if (
        typeof response.recommendedPollIntervalMs === "number" &&
        Number.isFinite(response.recommendedPollIntervalMs) &&
        response.recommendedPollIntervalMs > 0
      ) {
        this.nextPollDelayMs = Math.min(60_000, Math.max(500, Math.round(response.recommendedPollIntervalMs)));
      }
      this.pendingClaimRequestId = undefined;
      const leases = Array.isArray(response.attempts) ? response.attempts : [];
      const isLeasedPoll = response.protocolVersion === WORKER_PROTOCOL_VERSION_V2 || leases.length > 0;
      const legacyTasks = isLeasedPoll ? [] : legacyPollTasks(response);
      if (this.shouldStop) {
        await Promise.all(leases.map((lease) => releaseUnstartedLease(this.client, lease, this.workerName)));
        await this.settleLegacyClaims(legacyTasks);
        return;
      }

      if (response.refreshQuota) void this.updateWorkerCredits(true);
      this.handleCliLoginRequests(response.cliLogin);
      if (leases.length) {
        if (this.maxConcurrency > 1 && leases.length === 1) {
          const lease = leases[0];
          const task = (response.tasks ?? []).find((t) => t.id === lease.taskId);
          void this.executeLeasedAttempt(task, lease);
        } else {
          await this.executeLeasedBatch(response.tasks ?? [], leases);
        }
      } else {
        await this.settleLegacyClaims(legacyTasks);
      }
    } catch (error) {
      if (isDefinitiveClaimError(error)) this.pendingClaimRequestId = undefined;
      console.warn("[Worker] Poll failed:", error);
    }
  }

  private async settleLegacyClaims(tasks: Task[]): Promise<void> {
    for (const task of tasks) {
      if (this.shouldStop) {
        await this.client.updateTask(task.id, { status: "ai_todo", worker: null }).catch((error) => {
          console.warn("[Worker] Could not release legacy task after shutdown:", error);
        });
      } else {
        await this.executeTask(task);
      }
    }
  }

  private async executeLeasedBatch(tasks: Task[], leases: ExecutionAttemptLease[]): Promise<void> {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    if (leases.length === 1) {
      await this.executeLeasedAttempt(byId.get(leases[0].taskId), leases[0]);
      return;
    }

    await this.trackExecution(async (batch) => {
      const queued = leases.map((lease) => ({ lease, execution: createExecutionStop() }));
      const unbind = batch.onChildStop((reason) => {
        for (const { execution } of queued) execution.requestStop(reason);
      });
      try {
        // Watch each queued lease while continuing to run only one child at a time.
        let ready = Promise.resolve();
        for (const { lease, execution } of queued) {
          ready = this.executeLeasedAttempt(byId.get(lease.taskId), lease, { execution, ready });
        }
        await ready;
      } finally {
        unbind();
      }
    });
  }

  private executeLeasedAttempt(
    task: Task | undefined,
    lease: ExecutionAttemptLease,
    queued?: { execution: ExecutionStop; ready: Promise<void> },
  ): Promise<void> {
    const run = (execution: ExecutionStop) => runLeasedAttempt(task, lease, {
      client: this.client,
      workerName: this.workerName,
      execution,
      postcheckRegistry: this.postcheckRegistry,
      systemResources: () => this.cachedSystemResources,
    }, queued?.ready);
    return queued ? run(queued.execution) : this.trackExecution(run, lease.attemptId);
  }

  private async executeTask(task: Task): Promise<void> {
    await this.trackExecution(async (execution) => {
      console.log(`\n🎯 Starting task: [${task.id}] ${task.title}`);
      let result: InvocationResult;
      try {
        await this.client.startTask(task.id, `Worker '${this.workerName}' started processing.`);
        result = await this.runLegacyTask(task, execution);
      } catch (error) {
        console.error(`[Worker] Error executing task ${task.id}:`, error);
        await retryTransientRequest(() => this.client.updateTask(task.id, {
          status: "ai_error",
          result: `[Worker Error] ${error instanceof Error ? error.message : String(error)}`,
        })).catch((reportError) => console.warn("[Worker] Could not report execution error:", reportError));
        return;
      }

      try {
        await this.reportLegacyCompletion(task, result);
      } catch (error) {
        console.warn(`[Worker] Could not report completion for ${task.id}:`, error);
      }
    });
  }

  private async runLegacyTask(task: Task, execution: ExecutionStop): Promise<InvocationResult> {
    const agent = task.aiAgent?.toLowerCase() || "antigravity";
    const cwd = await resolveTaskDirectory(task, this.client);
    const run = (runnerId: string, model: string | undefined) => runAgentInvocation(runnerId, {
      cwd, prompt: buildWorkerTaskPrompt(task, runnerId), model,
      timeoutMs: 30 * 60 * 1000, env: { TASKDUO_TASK_ID: task.id }, execution,
      shouldStopOnOutput: runnerId === "opencode-thirdai" ? isThirdAiIpOrProxyUnavailable : undefined,
    });
    const primary = await run(agent, task.aiModel);
    const project: unknown = task.project;
    const projectAgent = typeof project === "object" && project && "aiAgent" in project
      && typeof project.aiAgent === "string" ? project.aiAgent : undefined;
    if (execution.reason || !shouldFailoverThirdAiToClaude(agent, primary.code ?? 1, primary.outputLogs, projectAgent)) {
      return primary;
    }

    await retryTransientRequest(() => this.client.updateTask(task.id, { aiAgent: "claude", aiModel: "" }))
      .catch((error) => console.warn("[Worker] Could not record legacy Claude failover:", error));
    const fallback = await run("claude", undefined);
    return {
      ...fallback,
      outputLogs: `${primary.outputLogs}\n\n[Worker Failover] opencode-thirdai failed; retried with claude.\n\n${fallback.outputLogs}`,
    };
  }

  private async reportLegacyCompletion(task: Task, result: InvocationResult): Promise<void> {
    const { code, signal, stopReason, outputLogs } = result;
    if (code === 0) {
      const latest = await retryTransientRequest(() => this.client.getTask(task.id));
      if (["ai_confirming", "ai_done", "ai_pending"].includes(latest.status)) {
        await retryTransientRequest(() => this.client.updateTask(task.id, { result: latest.result || outputLogs }));
        return;
      }
      const failure = extractObservedFailureFacts({
        ...invocationDiagnostics(result), exitCode: code, signal, stopReason,
      });
      if (!failure.failed) {
        await retryTransientRequest(() => this.client.completeTask(task.id, outputLogs, undefined, {
          requiresHumanReview: shouldRequireHumanReviewForCompletedTask(latest),
        }));
        return;
      }
    }
    await retryTransientRequest(() => this.client.updateTask(task.id, {
      status: "ai_error",
      result: `${outputLogs}\n[System] 実行エラー (Exit Code: ${code ?? signal ?? stopReason})`,
    }));
  }
}
