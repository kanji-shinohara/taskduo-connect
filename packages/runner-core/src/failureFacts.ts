import { stripVTControlCharacters } from "./terminalControls.js";
import type {
  AttemptStopReason,
  ObservedFailureCategory,
  ObservedFailureFacts,
  StructuredStreamEvent,
} from "./contracts.js";
import { CONTEXT_END, CONTEXT_START, INLINE_CONTEXT_END } from "./logBoundaries.js";

const QUOTED_LINE = /^\s*[│|>]/;
const SOURCE_FAILURE = /^[^\S\r\n]*(?:\[SOURCE FAILED\]|status[^\S\r\n]*=[^\S\r\n]*error\b)/im;
const THIRDAI_UNAVAILABLE =
  /IP制限により推論リクエストが拒否されました|ThirdAI Proxy failed to start/i;
const RUNTIME_ERROR_MARKER =
  /^[^\S\r\n]*(?:\[(?:AGY_ERROR|EXECUTION_ERROR|Process Error|PROMPT_FILE_ERROR)\]|AGY_ERROR:|(?:Error: *)?\[?(?:UNSUPPORTED_RUNNER|WORKING_DIR_MISSING)\b|\[System\] +Worker execution timed out\b|\[agy\] +print timeout after\b)/im;

const FAILURE_PATTERNS: readonly [ObservedFailureCategory, RegExp][] = [
  ["unsupported_runner", /\bUNSUPPORTED_RUNNER\b/i],
  ["working_dir_missing", /\bWORKING_DIR_MISSING\b/i],
  ["model_invalid", /\b(?:invalid model selection|model ["']?[\w./:-]+["']? is not recognized|unknown model|unsupported model)\b/i],
  ["agent_blocked", /\b(?:AGENT_BLOCKED|agent (?:(?:is|was) )?(?:blocked|disabled|suspended|not allowed))\b/i],
  ["prompt_file_missing", /\[PROMPT_FILE_ERROR\]/i],
  ["auth_expired", /\b(?:AUTH_EXPIRED|(?:token|authentication|session) (?:has |is )?expired|expired (?:access |refresh )?token|not logged in|login required|log in again|authentication (?:failed|required)|HTTP(?: status)?[ :]+401|401 Unauthorized)\b/i],
  ["permission_denied", /\b(?:EACCES|EPERM|permission denied|access denied|HTTP(?: status)?[ :]+403|403 Forbidden)\b/i],
  ["env_missing", /\b(?:ENV_MISSING|missing (?:required )?(?:environment variables?|env vars?)|(?:environment variable|env var)[^\r\n]*?\b(?:not set|missing))\b/i],
  ["port_conflict", /\b(?:EADDRINUSE|address already in use|port (?:\d+ )?(?:(?:is )?already in use|conflict))\b/i],
  ["quota_exhausted", /\b(?:insufficient[_ ]quota|quota[_ -](?:has been |is )?(?:exhausted|exceeded|depleted|reached)|(?:exhausted|exceeded) (?:your )?(?:current )?quota|no remaining quota|quota limit reached|billing hard limit reached)\b/i],
  ["rate_limited", /\b(?:rate[ _-]limit(?:ed|s|ing|_error)?|too many requests|(?:HTTP(?: status)?|status(?:[ _]code)?)[ :=]+429|429 Too Many Requests)\b/i],
  ["capacity_unavailable", /\b(?:capacity[ _-]unavailable|(?:insufficient|unavailable) capacity|at capacity|no capacity available|temporarily unavailable due to capacity|model (?:is )?overloaded|overloaded_error|HTTP(?: status)?[ :]+(?:503|529)|503 Service Unavailable)\b/i],
  ["timeout", /\b(?:ETIMEDOUT|timed out|timeout)\b/i],
];

export function stripNonTopLevelLogLines(output: string): string {
  let inContext = false;
  return output
    .split("\n")
    .filter((rawLine) => {
      const line = stripVTControlCharacters(rawLine);
      if (inContext) {
        if (CONTEXT_END.test(line)) inContext = false;
        return false;
      }
      if (CONTEXT_START.test(line)) {
        inContext = !INLINE_CONTEXT_END.test(line);
        return false;
      }
      return !QUOTED_LINE.test(line);
    })
    .join("\n");
}

function topLevelDiagnostic(output: string): string {
  return stripVTControlCharacters(stripNonTopLevelLogLines(output));
}

export function hasExternalSourceFailureReport(topLevelOutput: string): boolean {
  return SOURCE_FAILURE.test(topLevelDiagnostic(topLevelOutput));
}

export function isThirdAiIpOrProxyUnavailable(topLevelOutput: string): boolean {
  return THIRDAI_UNAVAILABLE.test(topLevelDiagnostic(topLevelOutput));
}

export interface ExtractObservedFailureFactsParams {
  output: string;
  exitCode: number | null;
  signal?: string | null;
  stopReason?: AttemptStopReason | null;
  streamEvents?: readonly StructuredStreamEvent[];
  streamErrorDetected?: boolean;
  startupErrorMessage?: string | null;
  stderr?: string;
}

function stopCategory(stopReason: AttemptStopReason | null | undefined): ObservedFailureCategory | null {
  switch (stopReason) {
    case "user_abort":
    case "worker_shutdown":
      return "cancelled";
    case "inactivity_timeout":
    case "hard_timeout":
    case "watchdog":
      return "timeout";
    default:
      return null;
  }
}

export function extractObservedFailureFacts(
  params: ExtractObservedFailureFactsParams,
): ObservedFailureFacts {
  const stopped = stopCategory(params.stopReason);
  if (stopped) return { failed: true, category: stopped };

  const output = topLevelDiagnostic(params.output);
  const stderr = topLevelDiagnostic(params.stderr ?? "");
  const errorEvents = params.streamEvents?.filter((event) => (
    event.kind === "error" || (event.kind === "result" && event.isError === true)
  )) ?? [];
  const failed = params.exitCode !== 0 || params.signal != null ||
    params.streamErrorDetected || Boolean(params.startupErrorMessage) ||
    errorEvents.length > 0 || RUNTIME_ERROR_MARKER.test(params.stderr === undefined ? output : stderr);
  if (!failed) return { failed: false, category: null };

  const diagnostics = [
    errorEvents.map((event) => topLevelDiagnostic(
      (event.errorCode ? "status code " + event.errorCode + "\n" : "") + (event.errorMessage || event.text || ""),
    )).join("\n"),
    topLevelDiagnostic(params.startupErrorMessage ?? ""),
    stderr,
    output,
  ];
  for (const diagnostic of diagnostics) {
    const match = FAILURE_PATTERNS.find(([, pattern]) => pattern.test(diagnostic));
    if (match) return { failed: true, category: match[0] };
  }
  return { failed: true, category: "execution_error" };
}
