/**
 * @taskduo/sdk - TaskDuoClient
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import type {
  AttemptFinishRequest,
  AttemptFinishResponse,
  AttemptHeartbeatRequest,
  AttemptHeartbeatResponse,
  ClientConfig,
  CreateTaskInput,
  Project,
  RoleMappingsResponse,
  RunSubagentInput,
  RunSubagentResponse,
  Task,
  TaskListParams,
  UpdateTaskInput,
  WorkerHeartbeatResponse,
  WorkerPollPayload,
  WorkerPollResponse,
} from "./types.js";

export class TaskDuoHttpError extends Error {
  constructor(
    errMessage: string,
    readonly status: number,
    readonly statusText: string,
    readonly url: string,
    readonly retryAfterMs?: number,
    readonly responseBody?: string,
  ) {
    super(`[TaskDuoClient] ${errMessage} (${url})`);
    this.name = "TaskDuoHttpError";
  }
}

export interface TaskDuoRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxTotalMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ERR_NETWORK",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function hasTransientNetworkCode(value: unknown): boolean {
  if (!value || typeof value !== "object" || !("code" in value)) return false;
  return typeof value.code === "string" && TRANSIENT_NETWORK_CODES.has(value.code);
}

function isTransientRequestError(error: unknown): boolean {
  if (error instanceof TaskDuoHttpError) {
    return error.status === 408 || error.status === 429 ||
      (error.status >= 500 && error.status < 600);
  }
  if (!(error instanceof Error)) return false;
  return (
    ["AbortError", "TimeoutError", "NetworkError"].includes(error.name) ||
    hasTransientNetworkCode(error) ||
    hasTransientNetworkCode(error.cause) ||
    /^(?:fetch failed|failed to fetch|load failed|network\s*(?:error|failure))\b/i.test(error.message)
  );
}

function scheduleTimeout(callback: () => void, ms: number): () => void {
  const maxTimerMs = 2_147_483_647;
  const deadline = performance.now() + ms;
  let timer = setTimeout(onTimer, Math.min(ms, maxTimerMs));
  function onTimer() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) callback();
    else timer = setTimeout(onTimer, Math.min(Math.ceil(remaining), maxTimerMs));
  }
  return () => clearTimeout(timer);
}

function createDeadline(ms: number, externalSignal?: AbortSignal, timeoutReason?: DOMException) {
  const controller = new AbortController();
  const deadline = performance.now() + ms;
  const expire = () => controller.abort(timeoutReason);
  const abort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) abort();
  else externalSignal?.addEventListener("abort", abort, { once: true });
  const clear = scheduleTimeout(expire, ms);
  return {
    signal: controller.signal,
    remaining() {
      const remaining = deadline - performance.now();
      if (remaining <= 0) expire();
      controller.signal.throwIfAborted();
      return remaining;
    },
    dispose() {
      clear();
      externalSignal?.removeEventListener("abort", abort);
    },
  };
}

function awaitAbortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    operation.then((result) => {
      signal.removeEventListener("abort", abort);
      resolve(result);
    }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

async function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  let clear: (() => void) | undefined;
  try {
    await awaitAbortable(new Promise<void>((resolve) => {
      clear = scheduleTimeout(resolve, ms);
    }), signal);
  } finally {
    clear?.();
  }
}

export async function retryTransientRequest<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  {
    maxAttempts = 3,
    baseDelayMs = 250,
    maxDelayMs = 5_000,
    maxTotalMs = 60_000,
    signal,
    sleep = sleepFor,
  }: TaskDuoRetryOptions = {},
): Promise<T> {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive integer");
  }
  if (![baseDelayMs, maxDelayMs, maxTotalMs].every((delay) => Number.isFinite(delay) && delay >= 0)) {
    throw new RangeError("Retry delays and total deadline must be finite and non-negative");
  }

  const timeout = new DOMException("TaskDuo retry deadline exceeded", "TimeoutError");
  const deadline = createDeadline(maxTotalMs, signal, timeout);
  let delayMs = Math.min(baseDelayMs, maxDelayMs);
  try {
    for (let attempt = 1; ; attempt++) {
      deadline.remaining();
      try {
        const result = await awaitAbortable(operation(deadline.signal), deadline.signal);
        deadline.remaining();
        return result;
      } catch (error) {
        const remaining = deadline.remaining();
        if (attempt >= maxAttempts || !isTransientRequestError(error)) throw error;
        const retryAfterMs = error instanceof TaskDuoHttpError ? error.retryAfterMs : undefined;
        const delay = Math.min(retryAfterMs ?? delayMs, maxDelayMs, remaining);
        await awaitAbortable(sleep(delay, deadline.signal), deadline.signal);
        delayMs = Math.min(delayMs * 2, maxDelayMs);
      }
    }
  } finally {
    deadline.dispose();
  }
}

function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const delayMs = Number(value) * 1_000;
    return Number.isSafeInteger(delayMs) ? delayMs : undefined;
  }
  if (!/^[a-z]{3}/i.test(value)) return undefined;
  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? undefined : Math.max(0, retryAt - Date.now());
}

async function readHttpError(response: Response, url: string): Promise<TaskDuoHttpError> {
  let errMessage = `HTTP ${response.status} ${response.statusText}`;
  const rawBody = await response.text().catch(() => undefined);
  if (rawBody) {
    try {
      const body = JSON.parse(rawBody) as { message?: string; error?: string };
      errMessage = body?.message || body?.error || errMessage;
    } catch {
      errMessage = `${errMessage}: ${rawBody.trim().slice(0, 200)}`;
    }
  }
  return new TaskDuoHttpError(
    errMessage,
    response.status,
    response.statusText,
    url,
    parseRetryAfterMs(response.headers?.get("Retry-After")),
    rawBody,
  );
}

export class TaskDuoClient {
  private baseUrl: string;
  private apiKey?: string;
  private token?: string;
  private attemptId?: string;
  private attemptToken?: string;
  private timeoutMs: number;

  constructor(config: ClientConfig = {}) {
    const rawUrl =
      config.baseUrl ||
      (typeof process !== "undefined" && process.env?.TASKDUO_API_URL) ||
      (typeof process !== "undefined" && process.env?.TODO_API_URL) ||
      "http://localhost:43000";

    this.baseUrl = rawUrl.replace(/\/mcp\/?$/, "").replace(/\/+$/, "");
    this.apiKey =
      config.apiKey ||
      (typeof process !== "undefined" && process.env?.TASKDUO_API_KEY) ||
      (typeof process !== "undefined" && process.env?.TODO_API_KEY) ||
      undefined;
    this.token = config.token;
    this.attemptId = config.attemptId ??
      (typeof process !== "undefined" ? process.env?.TASKDUO_ATTEMPT_ID : undefined);
    this.attemptToken = config.attemptToken ??
      (typeof process !== "undefined" ? process.env?.TASKDUO_ATTEMPT_TOKEN : undefined);
    this.timeoutMs = config.timeoutMs || 10000;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    if (this.attemptId) {
      headers["X-TaskDuo-Attempt-Id"] = this.attemptId;
    }
    if (this.attemptToken) {
      headers["X-TaskDuo-Attempt-Token"] = this.attemptToken;
    }

    return headers;
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
    timeoutOverrideMs?: number,
  ): Promise<T> {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith("//")) {
      throw new Error(`[TaskDuoClient] Invalid relative API path: ${path}`);
    }
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const effectiveTimeout = timeoutOverrideMs ?? this.timeoutMs;
    const deadline = createDeadline(effectiveTimeout, options.signal ?? undefined);

    try {
      deadline.remaining();
      const response = await awaitAbortable(fetch(url, {
        ...options,
        signal: deadline.signal,
        headers: {
          ...this.getHeaders(),
          ...(options.headers as Record<string, string>),
        },
      }), deadline.signal);

      if (!response.ok) {
        throw await awaitAbortable(readHttpError(response, url), deadline.signal);
      }

      if (response.status === 204) {
        return undefined as T;
      }

      return await awaitAbortable(response.json() as Promise<T>, deadline.signal);
    } finally {
      deadline.dispose();
    }
  }

  // ── Health ──────────────────────────────────────────────────────────────
  async checkHealth(): Promise<{ ok: boolean; status?: string }> {
    try {
      const res = await this.request<{ status?: string }>("/health");
      return { ok: true, status: res?.status };
    } catch {
      return { ok: false };
    }
  }

  // ── Tasks ───────────────────────────────────────────────────────────────
  async listTasks(params: TaskListParams = {}): Promise<Task[]> {
    const query = new URLSearchParams();
    if (params.status) query.set("status", params.status);
    if (params.project) query.set("project", params.project);
    if (params.projectId) query.set("projectId", params.projectId);
    if (params.label) query.set("label", params.label);
    if (params.limit) query.set("limit", String(params.limit));

    const qs = query.toString();
    const data = await this.request<{ tasks: Task[] } | Task[]>(
      `/api/tasks${qs ? `?${qs}` : ""}`,
    );
    return Array.isArray(data) ? data : data.tasks || [];
  }

  async getTask(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<Task> {
    return this.request<Task>(`/api/tasks/${id}`, { signal });
  }

  async createTask(input: CreateTaskInput): Promise<Task> {
    const normalizedPriority =
      input.priority === "urgent" ? "high" : input.priority;
    const payload = {
      ...input,
      project: input.project || input.projectId,
      priority: normalizedPriority,
    };
    return this.request<Task>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async updateTask(
    id: string,
    input: UpdateTaskInput,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<Task> {
    const normalizedPriority =
      input.priority === "urgent" ? "high" : input.priority;
    const payload = {
      ...input,
      ...(input.project || input.projectId
        ? { project: input.project || input.projectId }
        : {}),
      ...(normalizedPriority ? { priority: normalizedPriority } : {}),
    };
    return this.request<Task>(`/api/tasks/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
      signal,
    });
  }

  async deleteTask(id: string): Promise<void> {
    await this.request<void>(`/api/tasks/${id}`, {
      method: "DELETE",
    });
  }

  async startTask(id: string, planSummary?: string): Promise<Task> {
    return this.updateTask(id, {
      status: "ai_in_progress",
      result: planSummary ? `## [Started]\n${planSummary}\n` : undefined,
    });
  }

  async completeTask(
    id: string,
    resultSummary: string,
    dods?: { text: string; completed: boolean }[],
    options?: { requiresHumanReview?: boolean },
  ): Promise<Task> {
    const targetStatus = options?.requiresHumanReview
      ? "ai_confirming"
      : "ai_done";

    return this.updateTask(id, {
      status: targetStatus,
      result: resultSummary,
      ...(dods !== undefined ? { dods } : {}),
    });
  }

  // ── Projects ────────────────────────────────────────────────────────────
  async listProjects({ signal }: { signal?: AbortSignal } = {}): Promise<Project[]> {
    const data = await this.request<{ projects: Project[] } | Project[]>(
      "/api/projects",
      { signal },
    );
    return Array.isArray(data) ? data : data.projects || [];
  }

  // ── Worker Long-Polling ─────────────────────────────────────────────────
  async pollWorkerTasks(
    payload: WorkerPollPayload,
  ): Promise<WorkerPollResponse> {
    return this.request<WorkerPollResponse>("/api/workers/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async sendHeartbeat(
    payload: WorkerPollPayload,
  ): Promise<WorkerHeartbeatResponse> {
    return this.request<WorkerHeartbeatResponse>("/api/workers/heartbeat", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async heartbeatAttempt(
    attemptId: string,
    payload: AttemptHeartbeatRequest,
  ): Promise<AttemptHeartbeatResponse> {
    return this.request<AttemptHeartbeatResponse>(
      `/api/workers/attempts/${encodeURIComponent(attemptId)}/heartbeat`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  }

  async finishAttempt(
    attemptId: string,
    payload: AttemptFinishRequest,
    signal?: AbortSignal,
  ): Promise<AttemptFinishResponse> {
    return this.request<AttemptFinishResponse>(
      `/api/workers/attempts/${encodeURIComponent(attemptId)}/finish`,
      { method: "POST", body: JSON.stringify(payload), signal },
    );
  }

  async finishAttemptWithRetry(
    attemptId: string,
    payload: AttemptFinishRequest,
    options?: TaskDuoRetryOptions,
  ): Promise<AttemptFinishResponse> {
    return retryTransientRequest((signal) => this.finishAttempt(attemptId, payload, signal), options);
  }

  // ── Role-Based Subagents ────────────────────────────────────────────────
  async getRoleMappings(project?: string): Promise<RoleMappingsResponse> {
    const qs = project ? `?project=${encodeURIComponent(project)}` : "";
    return this.request<RoleMappingsResponse>(`/api/agents/roles${qs}`);
  }

  async runSubagent(input: RunSubagentInput): Promise<RunSubagentResponse> {
    const extendedTimeoutMs = Math.max(
      this.timeoutMs,
      (input.timeoutSec || 300) * 1000 + 5000,
    );
    return this.request<RunSubagentResponse>(
      "/api/agents/subagent",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      extendedTimeoutMs,
    );
  }
}
