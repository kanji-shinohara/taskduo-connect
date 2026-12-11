import { TaskDuoHttpError, type ExecutionAttemptLease, type TaskDuoClient } from "@taskduo/sdk";
import type { AttemptHeartbeatRequest, AttemptStopReason } from "@taskduo/runner-core/browser";
import type { TauriInvoke } from "./agentDaemon";

type HeartbeatClient = Partial<Pick<TaskDuoClient, "heartbeatAttempt">>;
const MAX_TIMER_MS = 2_147_483_647;

export class LeasedAttemptLifetime {
  private readonly client: HeartbeatClient;
  private readonly lease: ExecutionAttemptLease;
  private readonly identity: AttemptHeartbeatRequest;
  private readonly invoke: TauriInvoke;
  private readonly shutdown: AbortSignal;
  private epochMs: number;
  private deadline: number;
  private readonly intervalMs: number;
  private readonly stopped = new AbortController();
  private reason?: AttemptStopReason;
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private hardTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeat?: Promise<boolean>;
  private cancellation?: Promise<unknown>;
  private running = false;
  private disposed = false;

  constructor(
    client: HeartbeatClient,
    lease: ExecutionAttemptLease,
    identity: AttemptHeartbeatRequest,
    invoke: TauriInvoke,
    shutdown: AbortSignal,
  ) {
    this.client = client;
    this.lease = lease;
    this.identity = identity;
    this.invoke = invoke;
    this.shutdown = shutdown;
    this.intervalMs = Math.max(1, lease.heartbeatIntervalMs || 20_000);
    this.epochMs = Date.parse(lease.leaseExpiresAt);
    this.deadline = performance.now() + (this.epochMs - Date.now());
    if (shutdown.aborted) {
      this.onShutdown();
      return;
    }
    shutdown.addEventListener("abort", this.onShutdown, { once: true });
    this.armLeaseTimer();
    if (!this.reason && client.heartbeatAttempt) {
      this.heartbeatTimer = setInterval(() => void this.renew(), this.intervalMs);
    }
  }

  get signal(): AbortSignal { return this.stopped.signal; }
  get stopReason(): AttemptStopReason | undefined { return this.reason; }
  get leaseExpiresAtMs(): number { return this.epochMs; }

  private readonly onShutdown = () => this.stop("worker_shutdown");

  private stop(reason: AttemptStopReason): void {
    if (this.disposed || this.reason) return;
    this.reason = reason;
    this.stopped.abort();
    if (this.running) {
      this.cancellation = Promise.resolve().then(() => this.invoke("cancel_leased_agent_attempt", {
        attemptId: this.lease.attemptId, leaseToken: this.lease.leaseToken, leaseExpiresAtMs: this.epochMs, reason,
      })).catch(() => console.warn("[AgentDaemon] Could not dispatch native attempt cancellation"));
    }
  }

  private armLeaseTimer(): void {
    clearTimeout(this.leaseTimer);
    const remaining = this.deadline - performance.now();
    if (!(remaining > 0)) {
      this.stop("watchdog");
      return;
    }
    this.leaseTimer = setTimeout(() => this.armLeaseTimer(), Math.min(Math.ceil(remaining), MAX_TIMER_MS));
  }

  private extend(leaseExpiresAt: string): void {
    const next = Date.parse(leaseExpiresAt);
    if (!(next > this.epochMs)) return;
    if (this.deadline <= performance.now()) {
      this.stop("watchdog");
      return;
    }
    this.deadline += next - this.epochMs;
    this.epochMs = next;
    this.armLeaseTimer();
    if (this.running && !this.reason) {
      void this.invoke("extend_leased_agent_attempt", {
        attemptId: this.lease.attemptId, leaseToken: this.lease.leaseToken, leaseExpiresAtMs: next,
      }).catch(() => this.stop("watchdog"));
    }
  }

  private async heartbeatOnce(): Promise<boolean> {
    if (!this.client.heartbeatAttempt || this.reason || this.disposed) return false;
    try {
      const result = await this.client.heartbeatAttempt(this.lease.attemptId, this.identity);
      if (this.reason || this.disposed) return false;
      if (result.stale) this.stop("watchdog");
      else if (result.cancelRequested) this.stop("user_abort");
      else if (result.ok === false) return false;
      else this.extend(result.leaseExpiresAt);
      return !this.reason;
    } catch (error) {
      if (this.reason || this.disposed) return false;
      if (error instanceof TaskDuoHttpError && error.status === 409) this.stop("watchdog");
      else console.warn("[AgentDaemon] Attempt heartbeat failed");
      return false;
    }
  }

  private renew(): Promise<boolean> {
    this.heartbeat ??= this.heartbeatOnce().finally(() => { this.heartbeat = undefined; });
    return this.heartbeat;
  }

  async canSpawn(): Promise<boolean> {
    const remaining = this.deadline - performance.now();
    if (!(remaining > 0)) this.stop("watchdog");
    if (this.reason) return false;
    if (remaining <= Math.min(this.intervalMs, 1000)) {
      const confirmed = await untilStopped(this.renew(), this.signal);
      if (!confirmed || this.deadline <= performance.now()) this.stop("watchdog");
    }
    return !this.reason;
  }

  markRunning(): void {
    this.running = true;
    const timeoutSec = this.lease.timeoutSec;
    if (timeoutSec != null && timeoutSec >= 0) {
      const deadline = performance.now() + timeoutSec * 1000;
      const arm = () => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) this.stop("hard_timeout");
        else this.hardTimer = setTimeout(arm, Math.min(Math.ceil(remaining), MAX_TIMER_MS));
      };
      this.hardTimer = setTimeout(arm, Math.min(timeoutSec * 1000, MAX_TIMER_MS));
    }
  }

  async dispose(): Promise<void> {
    this.running = false;
    this.disposed = true;
    clearTimeout(this.leaseTimer);
    clearTimeout(this.hardTimer);
    clearInterval(this.heartbeatTimer);
    this.shutdown.removeEventListener("abort", this.onShutdown);
    await this.cancellation;
  }
}

export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).then(() => signal.removeEventListener("abort", abort));
  });
}
