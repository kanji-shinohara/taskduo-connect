import type { StructuredStreamEvent } from "./contracts.js";
import { INTERNAL_EVENT_TYPES, isExecutionError } from "./streamMetadata.js";

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

function string(...candidates: unknown[]): string | undefined {
  return candidates.find((candidate): candidate is string => typeof candidate === "string" && candidate !== "");
}

function exitCode(input: JsonRecord): number | null | undefined {
  const value = input.exit_code ?? input.exitCode;
  if (typeof value === "number") return value;
  return input.exit_code === null || input.exitCode === null ? null : undefined;
}

function errorMessage(entry: JsonRecord): string {
  const error = record(entry.error);
  const result = record(entry.result);
  const data = record(entry.data);
  const errors = Array.isArray(entry.errors) ? entry.errors.filter((part) => typeof part === "string") : [];
  return string(error?.message, record(error?.data)?.message, entry.error, result?.message,
    result?.errorMessage, record(result?.error)?.message, result?.error, entry.errorMessage, data?.message,
    record(data?.error)?.message, entry.message, errors.join("\n"), entry.result) ?? "Execution failed";
}

function errorCode(entry: JsonRecord): string | undefined {
  const error = record(entry.error);
  const result = record(entry.result);
  const resultError = record(result?.error);
  const code = error?.code ?? error?.error_code ?? resultError?.code ?? resultError?.error_code
    ?? result?.code ?? result?.error_code ?? entry.code ?? entry.error_code;
  return typeof code === "number" ? String(code) : string(code);
}

function fromResult(entry: JsonRecord, rawType: string, isError: boolean): StructuredStreamEvent {
  const result = record(entry.result);
  return {
    kind: "result", rawType, isError, status: string(result?.status, entry.status, entry.subtype),
    ...(isError
      ? { errorCode: errorCode(entry), errorMessage: errorMessage(entry) }
      : { text: string(entry.result, result?.text, result?.finalText, entry.finalText, entry.text) }),
  };
}

function textEvent(rawType: string, text: string | undefined, delta = false): StructuredStreamEvent[] {
  return text ? [{ kind: delta ? "text_delta" : "text", rawType, text }] : [];
}

function toolEvent(rawType: string, tool: JsonRecord, kind: "tool_call" | "tool_result"): StructuredStreamEvent {
  const parameters = record(record(tool.tool_info)?.parameters) ?? record(tool.input);
  return {
    kind, rawType, toolName: string(tool.tool_name, tool.toolName, tool.name, tool.tool),
    toolCallId: string(tool.tool_use_id, tool.toolCallId, tool.callID, tool.id),
    command: string(tool.command, parameters?.CommandLine, parameters?.command),
    text: string(tool.content, tool.output, tool.text, tool.result),
    isError: tool.is_error === true || tool.isError === true,
    exitCode: exitCode(tool),
  };
}

function contentEvents(rawType: string, content: unknown): StructuredStreamEvent[] {
  if (!Array.isArray(content)) return textEvent(rawType, string(content));
  return content.flatMap((value: unknown) => {
    const item = record(value);
    if (item?.type === "text") return textEvent(rawType, string(item.text));
    if (item?.type === "tool_use") return [toolEvent(rawType, item, "tool_call")];
    if (item?.type === "tool_result") return [toolEvent(rawType, item, "tool_result")];
    return [];
  });
}

function agentResponseEvents(rawType: string, entry: JsonRecord): StructuredStreamEvent[] {
  const delta = string(entry.text_delta, entry.textDelta, entry.delta, record(entry.delta)?.text);
  return delta ? textEvent(rawType, delta, true) : textEvent(rawType, string(entry.text, entry.content));
}

function codexItem(rawType: string, item: JsonRecord | undefined): StructuredStreamEvent[] {
  if (item?.type === "agent_message") return textEvent(rawType, string(item.text));
  if (item?.type === "command_execution") {
    return [{ kind: "command_execution", rawType, command: string(item.command), exitCode: exitCode(item) }];
  }
  return [{ kind: "internal", rawType }];
}

function structuredContent(entry: JsonRecord, rawType: string): StructuredStreamEvent[] {
  const step = record(entry.step_update) ?? record(entry.step) ?? entry;
  const part = record(entry.part) ?? entry;
  const toolCall = record(step.toolCall);
  const toolResult = record(step.toolResult);

  if (toolCall || rawType === "toolCall") return [toolEvent(rawType, toolCall ?? step, "tool_call")];
  if (toolResult || rawType === "toolResult") return [toolEvent(rawType, toolResult ?? step, "tool_result")];
  if (step.step_type === "tool" || rawType === "tool") {
    return [toolEvent(rawType, step, /^(?:DONE|COMPLETED|FAILED)$/i.test(string(step.state) ?? "")
      ? "tool_result" : "tool_call")];
  }

  switch (rawType) {
    case "assistant":
      return contentEvents(rawType, record(entry.message)?.content ?? entry.content ?? entry.text);
    case "user":
      return contentEvents(rawType, record(entry.message)?.content ?? entry.content)
        .filter((event) => event.kind === "tool_result");
    case "item.completed":
      return codexItem(rawType, record(entry.item));
    case "tool_use": {
      const state = record(part.state);
      const kind = state?.status === "completed" || state?.status === "error" ? "tool_result" : "tool_call";
      return [toolEvent(rawType, { ...part, ...state, isError: state?.status === "error" }, kind)];
    }
    case "tool_result":
      return [toolEvent(rawType, entry, "tool_result")];
    case "rate_limit_event": {
      const rateLimit = record(entry.rate_limit_info);
      return [{ kind: "rate_limit", rawType, status: string(rateLimit?.status, entry.status) }];
    }
    case "step_update":
    case "agent_response":
      return agentResponseEvents(rawType, record(step.agent_response) ?? step);
    case "text":
      return agentResponseEvents(rawType, part);
    case "textDelta":
    case "delta":
      return textEvent(rawType, string(part.text_delta, part.textDelta, part.delta, part.text,
        record(part.delta)?.text), true);
    default:
      return agentResponseEvents(rawType, record(entry.data) ?? entry);
  }
}

export function extractStructuredEvents(value: unknown): StructuredStreamEvent[] | undefined {
  const entry = record(value);
  if (!entry) return undefined;
  const result = record(entry.result);
  const type = string(entry.type);
  const event = string(entry.event);
  const rawType = event ?? type;
  const metadata = {
    type,
    event,
    subtype: string(entry.subtype),
    isError: entry.is_error === true,
    hasError: Boolean(entry.error || (rawType === "result" && result?.error)),
    resultStatus: string(result?.status),
  };
  const failed = isExecutionError(metadata);
  if (rawType === "result") return [fromResult(entry, rawType, failed)];
  if (failed) return [{ kind: "error", rawType, isError: true,
    errorCode: errorCode(entry), errorMessage: errorMessage(entry) }];
  if (rawType && INTERNAL_EVENT_TYPES.has(rawType)) return [{ kind: "internal", rawType }];

  const events = structuredContent(entry, rawType ?? "structured");
  if (events.length > 0) return events;
  return rawType ? [{ kind: "internal", rawType }] : undefined;
}
