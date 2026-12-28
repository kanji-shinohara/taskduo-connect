export const WORKER_PROTOCOL_VERSION_V1 = 1 as const;
export const WORKER_PROTOCOL_VERSION_V2 = 2 as const;
export type WorkerProtocolVersion = 1 | 2;

const CAPABILITY_KEYS = {
  attempt_lease: "attemptLease",
  structured_finish: "structuredFinish",
  process_tree_kill: "processTreeKill",
  remote_postcheck: "remotePostcheck",
  concurrent_attempts: "concurrentAttempts",
} as const;

export type WorkerCapability = keyof typeof CAPABILITY_KEYS;

export interface WorkerCapabilities {
  attemptLease: boolean;
  structuredFinish: boolean;
  processTreeKill: boolean;
  remotePostcheck: boolean;
  concurrentAttempts?: boolean;
}

export const DEFAULT_V2_WORKER_CAPABILITIES: Readonly<WorkerCapabilities> = Object.freeze({
  attemptLease: true,
  structuredFinish: true,
  processTreeKill: true,
  remotePostcheck: false,
  concurrentAttempts: false,
});

type CapabilityInput = Partial<WorkerCapabilities> | readonly string[] | null | undefined;

export function normalizeWorkerCapabilities(input?: CapabilityInput): WorkerCapabilities {
  return {
    attemptLease: hasWorkerCapability(input, "attempt_lease"),
    structuredFinish: hasWorkerCapability(input, "structured_finish"),
    processTreeKill: hasWorkerCapability(input, "process_tree_kill"),
    remotePostcheck: hasWorkerCapability(input, "remote_postcheck"),
    concurrentAttempts: hasWorkerCapability(input, "concurrent_attempts"),
  };
}

export function workerCapabilitiesToList(caps: WorkerCapabilities): WorkerCapability[] {
  const capabilities = Object.keys(CAPABILITY_KEYS) as WorkerCapability[];
  return capabilities.filter((capability) => caps[CAPABILITY_KEYS[capability]]);
}

function isCapabilityList(input: CapabilityInput): input is readonly string[] {
  return Array.isArray(input);
}

export function hasWorkerCapability(caps: CapabilityInput, capability: WorkerCapability): boolean {
  return isCapabilityList(caps) ? caps.includes(capability) : caps?.[CAPABILITY_KEYS[capability]] === true;
}

export type AttemptStopReason =
  | "normal"
  | "inactivity_timeout"
  | "hard_timeout"
  | "user_abort"
  | "watchdog"
  | "startup_error"
  | "worker_shutdown";

export type ObservedFailureCategory =
  | "model_invalid"
  | "agent_blocked"
  | "prompt_file_missing"
  | "auth_expired"
  | "env_missing"
  | "permission_denied"
  | "port_conflict"
  | "quota_exhausted"
  | "rate_limited"
  | "capacity_unavailable"
  | "cancelled"
  | "timeout"
  | "unsupported_runner"
  | "working_dir_missing"
  | "execution_error";

export interface ObservedFailureFacts {
  failed: boolean;
  category: ObservedFailureCategory | null;
}

export interface RemotePostcheckCheckSpec {
  id: string;
  args?: string[];
}

export interface RemotePostcheckSpec {
  commands?: string[];
  checks?: RemotePostcheckCheckSpec[];
  requiredFiles?: string[];
  timeoutSec?: number;
}

export interface RemotePostcheckCommandResult {
  command: string;
  exitCode: number | null;
  signal?: string | null;
  stdoutTail?: string;
  stderrTail?: string;
  durationMs: number;
  passed: boolean;
}

export interface RemotePostcheckResult {
  passed: boolean;
  summary?: string;
  artifactHashes?: Record<string, string>;
  missingFiles?: string[];
  commandResults?: RemotePostcheckCommandResult[];
}

export interface ArtifactManifestEntry {
  path: string;
  sizeBytes: number;
  sha256?: string;
  contentType?: string;
}

export interface LeaseRetryContext {
  kind: "dod" | "infrastructure";
  attempt: number;
  maxAttempts: number;
  previousFailureCategory?: string | null;
  incompleteDods?: string[];
}

export type ExecutionEnvironment = "local" | "cloud";

export interface CloudExecutionConfig {
  repo?: string;
  project?: string;
  newProject?: boolean;
  session?: string;
  environment?: string;
  sessionName?: string;
}

export interface ExecutionAttemptLease {
  attemptId: string;
  attemptScopeToken?: string | null;
  taskId: string;
  runId?: string | null;
  stepRunId?: string | null;
  attemptNo: number;
  leaseToken: string;
  fenceVersion: number;
  leaseExpiresAt: string;
  heartbeatIntervalMs: number;
  aiAgent: string;
  aiModel?: string | null;
  effort?: "low" | "medium" | "high" | null;
  timeoutSec?: number | null;
  workingDirectory?: string | null;
  projectId?: string | null;
  executionEnvironment?: ExecutionEnvironment | null;
  cloud?: CloudExecutionConfig | null;
  postcheckSpec?: RemotePostcheckSpec | null;
  retryContext?: LeaseRetryContext | null;
}

export interface AttemptHeartbeatRequest {
  workerName: string;
  leaseToken: string;
  fenceVersion: number;
  progressSummary?: string;
  lastOutputAt?: string;
  outputBytes?: number;
  systemResources?: Record<string, unknown>;
}

export interface AttemptHeartbeatResponse {
  ok: boolean;
  attemptId: string;
  fenceVersion: number;
  leaseExpiresAt: string;
  cancelRequested: boolean;
  cancelReason?: string | null;
  stale?: boolean;
}

export interface AttemptFinishRequest {
  workerName: string;
  leaseToken: string;
  fenceVersion: number;
  finishRequestId: string;
  exitCode: number | null;
  signal: string | null;
  stopReason: AttemptStopReason;
  startedAt?: string;
  finishedAt: string;
  durationMs?: number;
  outputLog: string;
  finalText?: string;
  streamEvents: StructuredStreamEvent[];
  observedFailure: ObservedFailureFacts;
  artifactManifest?: ArtifactManifestEntry[];
  remotePostcheckResult?: RemotePostcheckResult | null;
}

export interface AttemptFinishResponse {
  ok: boolean;
  idempotentReplay?: boolean;
  attemptId: string;
  attemptStatus: "succeeded" | "failed" | "timed_out" | "cancelled";
  taskStatus?: string | null;
  infraStatus?: string | null;
  businessOutcome?: string | null;
  failureCategory?: string | null;
  retryScheduled?: boolean;
  nextRetryAt?: string | null;
  message?: string;
}

export type QuotaFreshness = "live" | "cached" | "estimated" | "stale";

export interface QuotaObservationMeta {
  observedAt: string | null;
  freshness: QuotaFreshness;
  source?: string;
  staleReason?: string;
  cacheFallbackFields?: Record<string, QuotaObservationMeta>;
}

export type StructuredStreamEventKind =
  | "internal"
  | "text"
  | "text_delta"
  | "plain_text"
  | "tool_call"
  | "tool_result"
  | "command_execution"
  | "rate_limit"
  | "result"
  | "error"
  | "oversized_omitted";

export interface StructuredStreamEvent {
  kind: StructuredStreamEventKind;
  rawType?: string;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  command?: string;
  exitCode?: number | null;
  status?: string;
  isError?: boolean;
  errorCode?: string;
  errorMessage?: string;
}
