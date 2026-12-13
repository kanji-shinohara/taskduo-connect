const MAX_TIMEOUT_MS = 2_147_483_647;

/** Resolve task settings defensively for older or unvalidated API responses. */
export function taskTimeoutSeconds(minutes?: number | null): number {
  return typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 240
    ? minutes * 60
    : 1800;
}

export function leasedInvocationTimeout(
  leaseSeconds?: number | null,
  taskMinutes?: number | null,
): { timeoutMs: number; timeout?: string; } {
  const effectiveSec = leaseSeconds ?? taskTimeoutSeconds(taskMinutes);
  const timeoutMs = effectiveSec * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("Invalid leased attempt timeout");
  }
  // Short leases retain their exact deadline. Longer invocations let the CLI
  // finish safely before the hard deadline, with up to five seconds of grace.
  return effectiveSec < 10
    ? { timeoutMs }
    : { timeout: `${Math.floor(effectiveSec)}s`, timeoutMs: Math.min(timeoutMs + 5000, MAX_TIMEOUT_MS) };
}
