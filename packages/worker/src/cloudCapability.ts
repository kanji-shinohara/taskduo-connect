/**
 * @taskduo/worker - CLI Auth & Cloud Execution Capability Detection
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 *
 * Strictly reports non-sensitive status metadata only (no emails, tokens, orgIds, or local paths).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  supportsAgyPtyCloudRunner,
  supportsClaudePtyCloudRunner,
} from "./cloudPtyBridge.js";
import { findExecutable } from "./commandBuilder.js";

const execFileAsync = promisify(execFile);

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

export interface ClaudeAuthSummary {
  loggedIn: boolean;
  orgType: "personal" | "team" | "enterprise" | "unknown";
  orgName?: string;
}

function normalizeOrgType(raw?: unknown): "personal" | "team" | "enterprise" | "unknown" {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return "unknown";
  if (value.includes("enterprise")) return "enterprise";
  if (value.includes("team")) return "team";
  if (value.includes("pro") || value.includes("max") || value.includes("personal") || value.includes("free")) {
    return "personal";
  }
  return "unknown";
}

function sanitizeOrgName(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("@")) return undefined;
  return trimmed.slice(0, 64);
}

/**
 * Parse `claude auth status` JSON keeping only non-sensitive metadata.
 * Explicitly drops email, orgId, tokens, and directory paths.
 */
export function parseClaudeAuthStatusJson(raw: string): ClaudeAuthSummary | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.loggedIn !== "boolean") return null;
    const orgName = sanitizeOrgName(parsed.orgName);
    return {
      loggedIn: parsed.loggedIn,
      orgType: normalizeOrgType(parsed.subscriptionType),
      ...(orgName ? { orgName } : {}),
    };
  } catch {
    return null;
  }
}

export async function probeClaudeAuthSummary(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5000,
): Promise<ClaudeAuthSummary | null> {
  const stringEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") stringEnv[k] = v;
  }
  const claudeBin = findExecutable("claude", stringEnv);
  if (!claudeBin) return null;
  try {
    const { stdout } = await execFileAsync(claudeBin, ["auth", "status"], {
      env: stringEnv,
      timeout: timeoutMs,
      maxBuffer: 128 * 1024,
    });
    return parseClaudeAuthStatusJson(stdout);
  } catch {
    return null;
  }
}

const LOGIN_REQUIRED_PATTERN = /not\s+(?:signed|logged)\s+in|please\s+(?:sign|log)\s+in|login\s+required|unauthorized|unauthenticated|authentication\s+required/i;
const KEYCHAIN_LOCKED_PATTERN = /keychain|keyring|exit\s+status\s+36|errSecInteractionNotAllowed/i;

export function deriveAuthStatusFromQuota(
  runnerId: string,
  quota?: Record<string, unknown> | null,
): CliAuthStatus {
  if (!quota || typeof quota !== "object") return "unknown";
  const key = runnerId === "agy" ? "antigravity" : runnerId;
  const entry = quota[key] ?? quota[runnerId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "unknown";
  const record = entry as Record<string, unknown>;
  const status = String(record.status ?? "").trim().toLowerCase();
  const errorText = String(record.error ?? record.message ?? "");

  if (status === "ok" || status === "available") return "ok";
  if (KEYCHAIN_LOCKED_PATTERN.test(errorText)) return "keychain_locked";
  if (LOGIN_REQUIRED_PATTERN.test(errorText) || status === "auth_required" || status === "needs_login") {
    return "needs_login";
  }
  if (status === "unavailable" || status === "not_found") return "unavailable";
  return "unknown";
}

export function buildRunnerCloudCapability(input: {
  runnerId: string;
  runnerStatus: "ok" | "unavailable" | "error" | "offline";
  quota?: Record<string, unknown> | null;
  claudeAuth?: ClaudeAuthSummary | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): RunnerCloudCapability {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const id = input.runnerId.trim().toLowerCase();

  if (input.runnerStatus !== "ok") {
    return {
      supported: false,
      authStatus: "unavailable",
      reason: "CLI unavailable on worker",
    };
  }

  if (id === "antigravity" || id === "agy") {
    const ptySupported = supportsAgyPtyCloudRunner(env, platform);
    const headlessSupported = env.TASKDUO_AGY_CLOUD_HEADLESS === "1";
    const supported = ptySupported || headlessSupported;
    const authStatus = deriveAuthStatusFromQuota("antigravity", input.quota);
    return {
      supported,
      authStatus,
      ...(supported ? { mode: headlessSupported ? "headless" : "pty" } : {}),
      ...(!supported ? { reason: "PTY cloud runner disabled or unsupported platform" } : {}),
    };
  }

  if (id === "claude" || id === "claude-code") {
    const ptySupported = supportsClaudePtyCloudRunner(env, platform);
    const headlessSupported = env.TASKDUO_CLAUDE_CLOUD_HEADLESS === "1";
    const supported = ptySupported || headlessSupported;
    const authStatus: CliAuthStatus = input.claudeAuth
      ? input.claudeAuth.loggedIn
        ? "ok"
        : "needs_login"
      : deriveAuthStatusFromQuota("claude", input.quota);
    return {
      supported,
      authStatus,
      ...(supported ? { mode: headlessSupported ? "headless" : "pty" } : {}),
      ...(input.claudeAuth?.orgType ? { orgType: input.claudeAuth.orgType } : {}),
      ...(input.claudeAuth?.orgName ? { orgName: input.claudeAuth.orgName } : {}),
      ...(!supported ? { reason: "PTY cloud runner disabled or unsupported platform" } : {}),
    };
  }

  if (id === "kiro" || id === "kiro-cli") {
    return {
      supported: true,
      mode: "native",
      authStatus: deriveAuthStatusFromQuota("kiro", input.quota),
    };
  }

  return {
    supported: false,
    authStatus: deriveAuthStatusFromQuota(id, input.quota),
    reason: "Cloud execution not supported for this runner",
  };
}
