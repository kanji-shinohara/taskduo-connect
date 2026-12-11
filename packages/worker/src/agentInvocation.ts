import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BoundedText, stripAnsi, WorkingDirectoryMissingError,
  type AttemptStopReason, type ChildProcessExitResult, type ExecutionAttemptLease,
} from "@taskduo/runner-core";
import { retryTransientRequest, type Task, type TaskDuoClient } from "@taskduo/sdk";
import { quoteCmdShimArgument, runChild, type ExecutionStop } from "./childExecution.js";
import { buildAgentCommand, type AgentExecutionOptions } from "./commandBuilder.js";
import { AgentStreamFormatter } from "./streamFormatter.js";

export function buildWorkerTaskPrompt(task: Task, agentType: string, leased = false): string {
  let prompt = task.content || task.description || task.title;
  const rawDods =
    typeof task.dods === "string" ? JSON.parse(task.dods) : task.dods;
  if (Array.isArray(rawDods) && rawDods.length > 0) {
    const dodList = rawDods
      .map(
        (d: any, i: number) =>
          `${i + 1}. [${d?.completed ? "x" : " "}] ${d?.text || d}`,
      )
      .join("\n");
    const normalizedAgent = String(agentType || "").trim().toLowerCase();
    const supportsMcp =
      normalizedAgent === "antigravity" ||
      normalizedAgent === "claude" ||
      normalizedAgent === "claude-code";
    const completionInstruction = supportsMcp && !leased
      ? `Please complete all DoD items and call task_complete(id: "${task.id}") when finished.`
      : `Please verify all DoD items and return the execution results in stdout (the Worker daemon will handle task completion in TaskDuo).`;
    prompt += `\n\n## Definition of Done (DoD)\n${dodList}\n\n${completionInstruction}`;
  }
  return prompt;
}

function existingDirectory(localPath?: string | null): string | undefined {
  if (!localPath?.trim()) return;
  const cwd = localPath === "~" ? os.homedir() : /^~[/\\]/.test(localPath)
    ? path.join(os.homedir(), localPath.slice(2))
    : path.resolve(localPath);
  try {
    const canonical = fs.realpathSync(cwd);
    if (fs.statSync(canonical).isDirectory()) return canonical;
  } catch {
    return undefined;
  }
}

export async function resolveTaskDirectory(
  task: Task, client: Pick<TaskDuoClient, "listProjects">,
  lease?: ExecutionAttemptLease, signal?: AbortSignal,
): Promise<string> {
  const project = task.project;
  const embeddedProject = typeof project === "object" ? project : undefined;
  const embeddedId = embeddedProject?.id?.trim();
  const projectIds = [lease?.projectId?.trim(), task.projectId?.trim(), embeddedId].filter(Boolean);
  if (lease && new Set(projectIds).size > 1) {
    throw new WorkingDirectoryMissingError("Lease project mismatch with task project");
  }
  const projectId = projectIds[0];
  const embeddedPath = !lease || !projectId || embeddedId === projectId ? embeddedProject?.localPath : undefined;
  const directory = existingDirectory(lease?.workingDirectory) ?? existingDirectory(embeddedPath);
  if (directory) return directory;

  const projectName = (typeof project === "string" ? project : embeddedProject?.name)?.trim();
  if ((projectIds.length || projectName) && typeof client.listProjects === "function") {
    const request = lease
      ? retryTransientRequest((retrySignal) => client.listProjects({ signal: retrySignal }), { signal })
      : client.listProjects();
    const projects = await request.catch(() => {
      signal?.throwIfAborted();
      return [];
    });
    const matches = projectIds.flatMap((id) => projects.filter((candidate) => candidate.id === id));
    if (!lease || !projectId) {
      const named = projects.filter((candidate) => candidate.name.trim() === projectName);
      if (named.length === 1 && !matches.includes(named[0])) matches.push(named[0]);
    }
    for (const candidate of matches) {
      const found = existingDirectory(candidate.localPath);
      if (found) return found;
    }
  }
  if (lease || embeddedProject || projectName || projectIds.length) {
    throw new WorkingDirectoryMissingError("No valid project directory configured");
  }
  return os.homedir();
}

interface InvocationOptions extends AgentExecutionOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  execution: ExecutionStop;
  onOutput?: (bytes: number) => void;
  shouldStopOnOutput?: (logs: string) => boolean;
  canSpawn?: () => boolean;
}

export interface InvocationResult extends ChildProcessExitResult {
  outputLogs: string;
  formatter: AgentStreamFormatter;
  stdoutLogs?: string;
  stderrLogs?: string;
  stderrFormatter?: AgentStreamFormatter;
}

export function invocationDiagnostics(invocation: InvocationResult) {
  return {
    output: invocation.stdoutLogs ?? invocation.outputLogs,
    stderr: invocation.stderrLogs,
    startupErrorMessage: invocation.error?.message,
    streamEvents: [...invocation.formatter.getEvents(), ...(invocation.stderrFormatter?.getEvents() ?? [])],
    streamErrorDetected: invocation.formatter.hasExecutionError() ||
      invocation.stderrFormatter?.hasExecutionError() === true || Boolean(invocation.error),
  };
}

export async function runAgentInvocation(agent: string, options: InvocationOptions): Promise<InvocationResult> {
  const { cwd, env, timeoutMs, execution, onOutput } = options;
  const config = buildAgentCommand(agent, options, env);
  const formatter = new AgentStreamFormatter(agent, config.streamFormat);
  const stderrFormatter = new AgentStreamFormatter(agent, undefined, true);
  const command = config.useShell ? quoteCmdShimArgument(config.cmd) : config.cmd;
  const args = config.useShell ? config.args.map(quoteCmdShimArgument) : config.args;
  const output = new BoundedText(384 * 1024);
  const stdout = new BoundedText(96 * 1024);
  const diagnostics = new BoundedText(96 * 1024);
  function capture(text: string, bytes = 0, stderr = false): void {
    if (text) {
      const sanitized = stripAnsi(text);
      const terminal = stderr ? process.stderr : process.stdout;
      if (terminal.writableLength < 128 * 1024) terminal.write(sanitized);
      (stderr ? diagnostics : stdout).append(sanitized);
      output.append(sanitized);
    }
    if (bytes) onOutput?.(bytes);
  }

  if (options.canSpawn && !options.canSpawn()) return stoppedInvocation(agent, execution.reason ?? "watchdog");
  const exit = await runChild(command, args, {
    cwd, timeoutMs, shell: config.useShell, env: config.env, stdinInput: config.stdinInput,
    onStdout: (text, bytes) => capture(formatter.format(text), bytes),
    onStderr: (text, bytes) => capture(stderrFormatter.format(text), bytes, true),
    shouldStopOnOutput: options.shouldStopOnOutput && (() => options.shouldStopOnOutput!(output.toString())),
    onTimeout: () => capture("\n[System] Worker execution timed out.\n"),
  }, execution);
  capture(formatter.flush());
  capture(stderrFormatter.flush(), 0, true);
  if (exit.error) capture("\n[Process Error] " + exit.error.message + "\n", 0, true);
  return {
    ...exit, formatter, stderrFormatter, outputLogs: output.toString(),
    stdoutLogs: stdout.toString(), stderrLogs: diagnostics.toString(),
  };
}

export function invocationStartupError(agent: string, error: unknown): InvocationResult {
  const startupError = error instanceof Error ? error : new Error(String(error));
  return {
    code: null,
    signal: null,
    stopReason: "startup_error",
    error: startupError,
    outputLogs: "[Process Error] " + startupError.message,
    formatter: new AgentStreamFormatter(agent),
  };
}

export function stoppedInvocation(agent: string, stopReason: AttemptStopReason): InvocationResult {
  return {
    code: null, signal: null, stopReason, outputLogs: "",
    formatter: new AgentStreamFormatter(agent),
  };
}
