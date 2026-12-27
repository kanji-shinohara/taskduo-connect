/**
 * Per-CLI quota resilience helpers.
 *
 * `credit_monitor.py` scrapes each CLI (`claude`, `agy`, `kiro`, `codex`) through a PTY.
 * Under heavy machine load a probe can time out and come back as `{ error: ... }` even
 * though the CLI is healthy. These helpers keep the last good value per CLI (marked stale)
 * and decide when a transient failure is worth retrying.
 */

export const QUOTA_AGENT_KEYS = ["claude", "agy", "kiro", "codex"] as const;
export type QuotaAgentKey = (typeof QUOTA_AGENT_KEYS)[number];
export type QuotaSnapshot = Record<string, unknown>;
type QuotaEntry = Record<string, unknown>;

/** Errors that will not recover by retrying (not installed, disabled, unsupported OS). */
const PERMANENT_ERROR_PATTERN =
  /インストールされていません|無効化されています|not installed|disabled|POSIX environment/i;

/** Load per CPU core above which a failed probe is considered load-induced. */
export const HIGH_LOAD_PER_CORE = 0.8;

function asEntry(value: unknown): QuotaEntry | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as QuotaEntry) : null;
}

function errorOf(entry: QuotaEntry | null): string | null {
  const error = entry?.error;
  return typeof error === "string" && error.trim() ? error : null;
}

function hasQuotaData(entry: QuotaEntry | null): boolean {
  if (!entry || errorOf(entry) || entry.session_expired) return false;
  return Object.values(entry).some((value) => asEntry(value) !== null);
}

/** True when the entry failed for a reason that may succeed on a later attempt. */
export function isTransientQuotaError(value: unknown): boolean {
  const entry = asEntry(value);
  const error = errorOf(entry);
  if (!entry || !error || entry.session_expired) return false;
  return !PERMANENT_ERROR_PATTERN.test(error);
}

export function transientFailedAgents(snapshot: QuotaSnapshot | undefined): QuotaAgentKey[] {
  if (!snapshot) return [];
  return QUOTA_AGENT_KEYS.filter((key) => isTransientQuotaError(snapshot[key]));
}

export function isHighLoad(
  loadAverage: readonly number[],
  cpuCount: number,
  threshold = HIGH_LOAD_PER_CORE,
): boolean {
  const oneMinute = loadAverage[0];
  if (!Number.isFinite(oneMinute) || cpuCount <= 0) return false;
  return oneMinute / cpuCount >= threshold;
}

/** Replace failed agents in `base` with successful results from a retry snapshot. */
export function applyRetryResults(
  base: QuotaSnapshot,
  retry: QuotaSnapshot | undefined,
  agents: readonly QuotaAgentKey[],
): QuotaSnapshot {
  if (!retry) return base;
  const next: QuotaSnapshot = { ...base };
  for (const key of agents) {
    const entry = asEntry(retry[key]);
    if (entry && !isTransientQuotaError(entry)) next[key] = entry;
  }
  return next;
}

/**
 * Keep the previous good value for each CLI whose latest probe failed transiently.
 * The kept entry is marked `freshness: "stale"` with the failure reason attached so
 * the UI can show "stale value" instead of an error card.
 */
export function mergeQuotaWithPrevious(
  previous: QuotaSnapshot | null | undefined,
  next: QuotaSnapshot,
): QuotaSnapshot {
  if (!previous) return next;
  const merged: QuotaSnapshot = { ...next };
  for (const key of QUOTA_AGENT_KEYS) {
    const latest = asEntry(next[key]);
    const last = asEntry(previous[key]);
    if (!isTransientQuotaError(latest) || !hasQuotaData(last)) continue;
    merged[key] = {
      ...last,
      freshness: "stale",
      staleReason: "fetch_failed",
      lastError: errorOf(latest),
    };
  }
  return merged;
}
