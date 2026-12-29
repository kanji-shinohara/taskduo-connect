/**
 * @taskduo/sdk - Core Type Definitions
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import type {
  ExecutionAttemptLease,
  WorkerCapabilities,
  WorkerCapability,
  WorkerProtocolVersion,
} from "@taskduo/runner-core/contracts";

export {
  WORKER_PROTOCOL_VERSION_V1,
  WORKER_PROTOCOL_VERSION_V2,
  DEFAULT_V2_WORKER_CAPABILITIES,
  normalizeWorkerCapabilities,
  workerCapabilitiesToList,
  hasWorkerCapability,
} from "@taskduo/runner-core/contracts";
export type {
  WorkerProtocolVersion,
  WorkerCapability,
  WorkerCapabilities,
  ExecutionAttemptLease,
  AttemptHeartbeatRequest,
  AttemptHeartbeatResponse,
  AttemptFinishRequest,
  AttemptFinishResponse,
  AttemptStopReason,
  ObservedFailureCategory,
  ObservedFailureFacts,
  RemotePostcheckSpec,
  RemotePostcheckResult,
  ArtifactManifestEntry,
  StructuredStreamEvent,
  QuotaFreshness,
  QuotaObservationMeta,
} from "@taskduo/runner-core/contracts";

export type TaskStatus =
  | "ai_todo"
  | "ai_in_progress"
  | "ai_pending"
  | "ai_confirming"
  | "ai_error"
  | "ai_interrupted"
  | "ai_done"
  | "ai_unnecessary"
  | "human_todo"
  | "human_pending"
  | "human_in_progress"
  | "human_confirming"
  | "human_done"
  | "human_unnecessary"
  | "cicd_running"
  | "cicd_failed"
  | "cicd_success";

export type TaskPriority = "low" | "medium" | "high" | "urgent";

export interface TaskDoD {
  id?: string;
  text: string;
  completed: boolean;
}

export interface TaskArtifact {
  title: string;
  type: string;
  content: string;
}

export interface HumanConfirmation {
  id?: string;
  question?: string;
  choices?: string[];
  selectedChoice?: string | null;
  requirement?: string;
  options?: string[];
  response?: string;
  confirmedAt?: string;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  content?: string;
  status: TaskStatus;
  priority: TaskPriority;
  category?: string;
  labels?: string[];
  projectId?: string;
  project?: string | Partial<Pick<Project, "id" | "name" | "localPath">> | null;
  stepId?: string;
  step?: {
    id: string;
    name: string;
    color?: string;
  };
  aiAgent?: string;
  aiModel?: string;
  worker?: string | null;
  dods?: TaskDoD[];
  artifacts?: TaskArtifact[];
  humanConfirmations?: HumanConfirmation[] | null;
  result?: string;
  dueDate?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  content?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  category?: string;
  labels?: string[];
  project?: string;
  projectId?: string;
  stepId?: string;
  aiAgent?: string;
  aiModel?: string;
  dods?: TaskDoD[];
  humanConfirmations?: HumanConfirmation[] | null;
  dueDate?: string;
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  content?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  category?: string;
  labels?: string[];
  project?: string;
  projectId?: string;
  stepId?: string;
  aiAgent?: string;
  aiModel?: string;
  worker?: string | null;
  dods?: TaskDoD[];
  artifacts?: TaskArtifact[];
  humanConfirmations?: HumanConfirmation[] | null;
  result?: string;
  dueDate?: string;
}

export interface TaskListParams {
  status?: string;
  project?: string;
  projectId?: string;
  label?: string;
  limit?: number;
}

export interface Project {
  id: string;
  name: string;
  localPath?: string | null;
  description?: string;
  color?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Category {
  id: string;
  name: string;
  color?: string;
  projectId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Step {
  id: string;
  name: string;
  description?: string;
  color?: string;
  projectId: string;
  dependsOnId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RunnerModelInfo {
  id: string;
  displayName: string;
  effort?: "low" | "medium" | "high";
}

export type CliAuthStatus =
  | "ok"
  | "needs_login"
  | "keychain_locked"
  | "unavailable"
  | "unknown";

export interface RunnerCloudCapability {
  supported: boolean;
  authStatus: CliAuthStatus;
  mode?: "pty" | "headless" | "native";
  orgType?: "personal" | "team" | "enterprise" | "unknown";
  orgName?: string;
  reason?: string;
}

export interface RunnerStatusInfo {
  id: string;
  displayName: string;
  vendor?: string;
  isBuiltIn?: boolean;
  status: "ok" | "unavailable" | "error" | "offline";
  version?: string;
  message?: string;
  defaultModel?: string;
  models?: RunnerModelInfo[];
  capabilities?: {
    supportsModelSelection?: boolean;
    supportsEffort?: boolean;
    supportsStdin?: boolean;
    cloudExecution?: boolean;
  };
  cloud?: RunnerCloudCapability;
}

export interface WorkerCpuResource {
  model: string;
  cores: number;
  usagePercent: number;
  loadAvg?: number[];
}

export interface WorkerMemoryResource {
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usagePercent: number;
}

export interface WorkerDiskResource {
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usagePercent: number;
}

export interface WorkerSystemResources {
  cpu: WorkerCpuResource;
  memory: WorkerMemoryResource;
  disk?: WorkerDiskResource;
  updatedAt?: string;
}

export interface WorkerPollPayload {
  name: string;
  status: "idle" | "busy";
  protocolVersion?: WorkerProtocolVersion;
  capabilities?: WorkerCapabilities | WorkerCapability[];
  claimRequestId?: string;
  healthStatus?: Record<
    string,
    { status: "ok" | "unavailable" | "error"; message?: string }
  >;
  runners?: Record<string, RunnerStatusInfo>;
  quota?: Record<string, unknown>;
  systemResources?: WorkerSystemResources;
  activeAttemptIds?: string[];
  availableSlots?: number;
  maxConcurrency?: number;
}

export type CliLoginAgent = "agy" | "claude" | "codex" | "kiro";

export interface WorkerHeartbeatResponse {
  worker?: unknown;
  protocolVersion?: WorkerProtocolVersion;
  refreshQuota?: boolean;
  /** CLI one-click login requests the server asks this worker to start locally */
  cliLogin?: CliLoginAgent[];
}

export interface WorkerPollResponse {
  protocolVersion?: WorkerProtocolVersion;
  attempts?: ExecutionAttemptLease[];
  refreshQuota?: boolean;
  /** CLI one-click login requests the server asks this worker to start locally */
  cliLogin?: CliLoginAgent[];
  tasks: Task[];
  admission?: Record<string, unknown>;
  recommendedPollIntervalMs?: number;
  command?: "stop" | "restart" | "noop";
}

export type SubagentRoleKey =
  | "implementation"
  | "bugfix_debug"
  | "test_tdd"
  | "refactoring"
  | "planning_design"
  | "exploration"
  | "code_review"
  | "security_audit"
  | "research_docs";

export interface ResolvedRoleMapping {
  role: SubagentRoleKey;
  label: string;
  aiAgent: string;
  agentDisplayName: string;
  aiModel: string;
  modelDisplayName: string;
  score: number;
  fallbackFromDisallowed?: string;
}

export interface RoleMappingsResponse {
  status: "ok";
  projectId: string | null;
  projectName: string | null;
  allowedAgents: string[];
  mode: "auto" | "custom";
  roles: Record<SubagentRoleKey, ResolvedRoleMapping>;
}

export interface RunSubagentInput {
  role: string;
  prompt: string;
  project?: string;
  projectId?: string;
  taskId?: string;
  cwd?: string;
  agentOverride?: string;
  modelOverride?: string;
  timeoutSec?: number;
}

export interface RunSubagentResponse {
  status: "ok";
  role: SubagentRoleKey;
  roleLabel: string;
  project: string | null;
  allowedAgents: string[];
  resolvedAgent: string;
  resolvedModel: string;
  benchmarkScore: number;
  fallbackFromDisallowed?: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
}

export interface ClientConfig {
  baseUrl?: string;
  apiKey?: string;
  token?: string;
  /** Execution attempt scope. Defaults to TASKDUO_ATTEMPT_ID when available. */
  attemptId?: string;
  /** Short-lived attempt token. Defaults to TASKDUO_ATTEMPT_TOKEN when available. */
  attemptToken?: string;
  timeoutMs?: number;
}
