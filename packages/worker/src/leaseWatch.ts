import type { AttemptHeartbeatResponse, ExecutionAttemptLease } from "@taskduo/runner-core";
import { TaskDuoHttpError } from "@taskduo/sdk";
import type { ExecutionStop } from "./childExecution.js";

const MAX_TIMER_MS = 2_147_483_647;
const MAX_RENEWAL_MARGIN_MS = 5_000;

function leaseDeadline(lease: ExecutionAttemptLease, execution: ExecutionStop) {
  const epochOffset = Date.now() - performance.now();
  let expiresAt = Date.parse(lease.leaseExpiresAt);
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const remaining = () => expiresAt - epochOffset - performance.now();
  function valid(): boolean {
    if (!Number.isFinite(expiresAt) || remaining() <= 0) execution.requestStop("watchdog");
    return !execution.reason;
  }

  function armExpiry() {
    clearTimeout(expiryTimer);
    if (valid()) {
      expiryTimer = setTimeout(armExpiry, Math.min(MAX_TIMER_MS, Math.max(1, remaining())));
    }
  }
  armExpiry();
  return {
    remaining, valid,
    extend(expiry: number) {
      if (valid() && expiry > expiresAt) {
        expiresAt = expiry;
        armExpiry();
      }
    },
    close() { clearTimeout(expiryTimer); },
  };
}

export function watchLease(
  lease: ExecutionAttemptLease,
  execution: ExecutionStop,
  heartbeat: () => Promise<AttemptHeartbeatResponse>,
) {
  const deadline = leaseDeadline(lease, execution);
  let inFlight: Promise<boolean> | undefined;
  let active = true;
  const interval = Number.isFinite(lease.heartbeatIntervalMs) && lease.heartbeatIntervalMs > 0
    ? Math.min(MAX_TIMER_MS, lease.heartbeatIntervalMs)
    : 20_000;

  async function sendHeartbeat(): Promise<boolean> {
    try {
      const response = await heartbeat();
      if (!active) return false;
      if (response.stale) execution.requestStop("watchdog");
      else if (response.cancelRequested) execution.requestStop("user_abort");
      if (response.ok === false) return false;
      const extended = Date.parse(response.leaseExpiresAt);
      deadline.extend(extended);
      return !execution.reason && (response.ok === true || Number.isFinite(extended));
    } catch (error) {
      if (!active) return false;
      if (error instanceof TaskDuoHttpError && error.status === 409) execution.requestStop("watchdog");
      else console.warn("[Worker] Attempt heartbeat failed:", error);
      return false;
    }
  }

  function renew(): Promise<boolean> {
    if (!inFlight) {
      inFlight = sendHeartbeat().finally(() => { inFlight = undefined; });
    }
    return inFlight;
  }

  const heartbeatTimer = setInterval(() => { void renew(); }, interval);
  return {
    valid: deadline.valid,
    async confirmBeforeSpawn() {
      if (!deadline.valid()) return false;
      if (deadline.remaining() <= Math.min(MAX_RENEWAL_MARGIN_MS, interval * 2)) {
        const confirmed = await untilExecutionStops(execution, renew);
        if (!confirmed) execution.requestStop("watchdog");
      }
      return deadline.valid();
    },
    close() {
      active = false;
      clearInterval(heartbeatTimer);
      deadline.close();
    },
  };
}

/** Abort local pre-spawn work immediately if an in-flight request outlasts the lease. */
export async function untilExecutionStops<T>(
  execution: ExecutionStop, run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (execution.reason) return;
  const controller = new AbortController();
  let unbind: (() => void) | undefined;
  const stopped = new Promise<undefined>((resolve) => {
    unbind = execution.onChildStop(() => {
      controller.abort();
      resolve(undefined);
    });
  });
  try {
    return await Promise.race([stopped, run(controller.signal)]);
  } finally {
    unbind?.();
  }
}
