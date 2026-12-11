import { truncateText, utf8ByteLength } from "./boundedText.js";
import type { AttemptFinishRequest, StructuredStreamEvent } from "./contracts.js";

export const MAX_FINISH_PAYLOAD_BYTES = 1_500_000;

export function isTerminalStreamEvent(event: StructuredStreamEvent): boolean {
  return event.kind === "error" || event.kind === "result";
}

function serializedBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

function eventPriority(event: StructuredStreamEvent): number {
  switch (event.kind) {
    case "tool_call": case "tool_result": case "command_execution":
    case "internal": case "text_delta": return 0;
    default: return 1;
  }
}

function trimOrdinaryEvents(events: StructuredStreamEvent[], excess: number): StructuredStreamEvent[] {
  const remove = new Set<number>();
  for (const priority of [0, 1]) {
    for (let index = 0; index < events.length && excess > 0; index++) {
      const event = events[index];
      if (isTerminalStreamEvent(event) || eventPriority(event) !== priority) continue;
      remove.add(index);
      excess -= serializedBytes(event) + 1;
    }
  }
  return events.filter((_, index) => !remove.has(index));
}

export function truncateEventFields(event: StructuredStreamEvent, maxBytes: number): StructuredStreamEvent {
  const bounded = { ...event };
  for (const key of ["rawType", "text", "toolName", "toolCallId", "command", "status", "errorCode", "errorMessage"] as const) {
    const value = bounded[key];
    if (value !== undefined) bounded[key] = truncateText(value, maxBytes);
  }
  return bounded;
}

function fitLog(text: string, serializedBudget: number): string {
  if (text.length <= serializedBudget && serializedBytes(text) - 2 <= serializedBudget) return text;
  let low = 0;
  let high = serializedBudget;
  let best = "";
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const candidate = truncateText(text, size);
    if (serializedBytes(candidate) - 2 <= serializedBudget) {
      best = candidate;
      low = size + 1;
    } else {
      high = size - 1;
    }
  }
  return best;
}

/** Bounds the JSON body, including escaping overhead. Impossible limits throw. */
export function boundAttemptFinishRequest(
  req: AttemptFinishRequest,
  maxBytes = MAX_FINISH_PAYLOAD_BYTES,
): AttemptFinishRequest {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid finish payload byte budget");
  const bounded = { ...req, streamEvents: [...req.streamEvents] };
  const excess = serializedBytes(bounded) - maxBytes;
  if (excess <= 0) return bounded;

  bounded.streamEvents = trimOrdinaryEvents(bounded.streamEvents, excess);
  if (serializedBytes(bounded) <= maxBytes) return bounded;

  const eventFieldLimit = Math.min(4096, Math.floor(maxBytes / (16 * Math.max(1, bounded.streamEvents.length))));
  bounded.streamEvents = bounded.streamEvents.map((event) => truncateEventFields(event, eventFieldLimit));
  if (bounded.finalText !== undefined) bounded.finalText = truncateText(bounded.finalText, Math.floor(maxBytes / 12));
  bounded.outputLog = "";

  if (serializedBytes(bounded) > maxBytes) delete bounded.artifactManifest;
  if (serializedBytes(bounded) > maxBytes && bounded.remotePostcheckResult) {
    bounded.remotePostcheckResult = { passed: bounded.remotePostcheckResult.passed };
  }
  if (serializedBytes(bounded) > maxBytes) delete bounded.finalText;
  if (serializedBytes(bounded) > maxBytes) {
    bounded.streamEvents = bounded.streamEvents.map(({ kind, isError }) => ({ kind, isError }));
  }

  const remaining = maxBytes - serializedBytes(bounded);
  if (remaining < 0) throw new RangeError("Finish payload byte budget cannot fit required fields and terminal events");
  bounded.outputLog = fitLog(req.outputLog, remaining);
  return bounded;
}
