export const BUILT_IN_RUNNERS = ["antigravity", "claude", "codex", "kiro"] as const;
export type BuiltInRunnerId = (typeof BUILT_IN_RUNNERS)[number];
export const CLOUD_CAPABLE_RUNNERS = ["antigravity", "claude", "kiro"] as const;
export type CloudCapableRunnerId = (typeof CLOUD_CAPABLE_RUNNERS)[number];
export type ExecutionEnvironment = "local" | "cloud";
export type RunnerPlatform = "darwin" | "linux" | "win32" | (string & {});
export type RunnerStreamFormat = "stream-json" | "codex-jsonl" | "plain-text";

export interface CloudExecutionOptions {
  repo?: string | null;
  project?: string | null;
  newProject?: boolean;
  session?: string | null;
  environment?: string | null;
  sessionName?: string | null;
}

export class UnsupportedRunnerError extends Error {
  readonly code = "UNSUPPORTED_RUNNER";

  constructor(readonly runnerId: string, reason?: string) {
    super("UNSUPPORTED_RUNNER: " + runnerId + (reason ? " (" + reason + ")" : ""));
    this.name = "UnsupportedRunnerError";
  }
}

export class WorkingDirectoryMissingError extends Error {
  readonly code = "WORKING_DIR_MISSING";

  constructor(readonly requestedPath: string) {
    super("WORKING_DIR_MISSING: " + requestedPath);
    this.name = "WorkingDirectoryMissingError";
  }
}

export function normalizeRunnerId(raw: string): string {
  const id = raw.trim().toLowerCase();
  switch (id) {
    case "agy": return "antigravity";
    case "claude-code": return "claude";
    case "kiro-cli": return "kiro";
    default: return id;
  }
}

export function isBuiltInRunner(id: string): id is BuiltInRunnerId {
  return BUILT_IN_RUNNERS.some((runner) => runner === id);
}

export function supportsCloudExecution(runnerId: string): boolean {
  const normalized = normalizeRunnerId(runnerId);
  return CLOUD_CAPABLE_RUNNERS.some((runner) => runner === normalized);
}

export function isDefaultModelAlias(model?: string | null): boolean {
  return /^(?:default|auto)?$/i.test(model?.trim() ?? "");
}

const MODEL_ID = /^[\w./-]+$/;
const MODEL_EFFORT = /^(?:high|medium|low|xhigh|max)$/i;

export function sanitizeModelSpec(agent: string, rawModel?: string | null): string | undefined {
  if (isDefaultModelAlias(rawModel)) return undefined;
  let model = rawModel?.trim() ?? "";

  const [first, ...rest] = model.split(/\t+|\s{2,}/);
  if (rest.length && MODEL_ID.test(first.trim())) model = first.trim();

  const parentheses = /\s*\(([^()]+)\)\s*$/.exec(model);
  if (parentheses) {
    const inside = parentheses[1].trim();
    if (MODEL_EFFORT.test(inside)) {
      const base = model.slice(0, parentheses.index).trim();
      if (normalizeRunnerId(agent) !== "antigravity") model = base;
      else if (/^(?:Gemini \d+(?:\.\d+)? (?:Argon|Carbon|Hydrogen)|Claude (?:Opus|Sonnet) \d+(?:\.\d+)?)$/i.test(base)) {
        model = `${base}-${inside}`.toLowerCase().replace(/[ .]+/g, "-");
      }
    } else if (MODEL_ID.test(inside)) {
      model = inside;
    }
  }

  return isDefaultModelAlias(model) ? undefined : model;
}

export function ensureAutonomousEnv(env: Record<string, string>): Record<string, string> {
  return { ...env, TASKDUO_AUTONOMOUS: "1" };
}

export interface BuiltInCommandSpecOptions {
  runnerId: string;
  prompt: string;
  model?: string | null;
  cwd?: string;
  homeDir?: string;
  logFile?: string;
  effort?: string | null;
  printTimeout?: string | number;
  platform?: RunnerPlatform;
  directExecutable?: boolean;
  preferStdin?: boolean;
  requireStdin?: boolean;
  executionEnvironment?: ExecutionEnvironment;
  cloud?: CloudExecutionOptions | null;
}

export interface BuiltInCommandSpec {
  runnerId: BuiltInRunnerId;
  binaryCandidates: string[];
  args: string[];
  stdinInput?: string;
  streamFormat: RunnerStreamFormat;
  useShell: boolean;
}

const BINARIES = {
  antigravity: ["agy"],
  claude: ["claude"],
  codex: ["codex"],
  kiro: ["kiro-cli", "kiro"],
} as const;

const STREAM_FORMATS = {
  antigravity: "stream-json",
  claude: "stream-json",
  codex: "codex-jsonl",
  kiro: "plain-text",
} as const;

function antigravityArgs(
  options: BuiltInCommandSpecOptions,
  model: string | undefined,
  platform: RunnerPlatform,
): string[] {
  const args: string[] = [];
  const isCloud = options.executionEnvironment === "cloud";
  if (options.logFile) args.push("--log-file", options.logFile);
  if (isCloud) {
    args.push("--remote-agent");
    if (options.cloud?.newProject) {
      args.push("--new-project");
    } else if (options.cloud?.project?.trim()) {
      args.push("--project", options.cloud.project.trim());
    }
  } else {
    const normalize = (directory: string) => platform === "win32" ? directory.toLowerCase() : directory;
    if (options.cwd && normalize(options.cwd) !== normalize(options.homeDir ?? "")) {
      args.push("--add-dir", options.cwd);
    }
  }
  if (model) args.push("--model", model);
  if (options.effort && !/-(?:high|medium|low|xhigh|max)$/i.test(model ?? "")) {
    args.push("--effort", options.effort);
  }
  if (options.printTimeout !== undefined) args.push("--print-timeout", String(options.printTimeout));
  args.push("--dangerously-skip-permissions", "--output-format", "stream-json", "--print", options.prompt);
  return args;
}

function stdinCapableArgs(
  runnerId: Exclude<BuiltInRunnerId, "antigravity">,
  options: BuiltInCommandSpecOptions,
  model: string | undefined,
  useStdin: boolean,
): { args: string[]; useStdin: boolean; streamFormat: RunnerStreamFormat } {
  const isCloud = options.executionEnvironment === "cloud";
  const args: string[] = [];
  switch (runnerId) {
    case "claude": {
      if (isCloud) {
        const session = options.cloud?.session?.trim();
        if (session) {
          args.push("--cloud", session, "-p");
          if (!useStdin) args.push(options.prompt);
          args.push("--output-format", "stream-json", "--verbose");
          if (model) args.push("--model", model);
          if (options.effort) args.push("--effort", options.effort);
          return { args, useStdin, streamFormat: "stream-json" };
        }
        args.push("--cloud", options.prompt);
        if (options.cloud?.environment?.trim()) args.push("--environment", options.cloud.environment.trim());
        if (options.cloud?.sessionName?.trim()) args.push("--name", options.cloud.sessionName.trim());
        if (model) args.push("--model", model);
        if (options.effort) args.push("--effort", options.effort);
        return { args, useStdin: false, streamFormat: "plain-text" };
      }
      args.push("-p");
      if (!useStdin) args.push(options.prompt);
      args.push("--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions");
      if (model) args.push("--model", model);
      return { args, useStdin, streamFormat: "stream-json" };
    }
    case "codex":
      if (isCloud) {
        throw new UnsupportedRunnerError(runnerId, "Cloud execution is not supported");
      }
      args.push("exec", "--json", "--dangerously-bypass-approvals-and-sandbox");
      if (options.cwd) args.push("-C", options.cwd);
      if (model) args.push("-m", model);
      args.push(useStdin ? "-" : options.prompt);
      return { args, useStdin, streamFormat: "codex-jsonl" };
    case "kiro":
      if (isCloud) {
        args.push("chat", "--agent-engine", "v3", "--no-interactive", "--cloud");
        if (options.cloud?.repo?.trim()) args.push("--repo", options.cloud.repo.trim());
        if (model) args.push("--model", model);
        if (options.effort) args.push("--effort", options.effort);
        if (!useStdin) args.push(options.prompt);
        return { args, useStdin, streamFormat: "plain-text" };
      }
      args.push("chat", "--no-interactive", "--trust-all-tools");
      if (model) args.push("--model", model);
      if (!useStdin) args.push(options.prompt);
      return { args, useStdin, streamFormat: "plain-text" };
  }
}

export function buildBuiltInCommandSpec(options: BuiltInCommandSpecOptions): BuiltInCommandSpec {
  const runnerId = normalizeRunnerId(options.runnerId);
  if (!isBuiltInRunner(runnerId)) throw new UnsupportedRunnerError(runnerId);
  const platform = options.platform ?? "linux";
  const model = sanitizeModelSpec(runnerId, options.model);
  const defaultUseStdin = runnerId !== "antigravity" && Boolean(
    platform === "win32" || options.preferStdin || options.requireStdin
    || options.prompt.length > 32768 || options.prompt.startsWith("-"),
  );

  if (runnerId === "antigravity") {
    return {
      runnerId,
      binaryCandidates: platform === "win32"
        ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : [...BINARIES.antigravity],
      args: antigravityArgs(options, model, platform),
      streamFormat: STREAM_FORMATS.antigravity,
      useShell: platform === "win32" && !options.directExecutable,
    };
  }

  const built = stdinCapableArgs(runnerId, options, model, defaultUseStdin);
  return {
    runnerId,
    binaryCandidates: [...BINARIES[runnerId]],
    args: built.args,
    ...(built.useStdin ? { stdinInput: options.prompt } : {}),
    streamFormat: built.streamFormat,
    useShell: platform === "win32" && !options.directExecutable,
  };
}
