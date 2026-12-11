import { stripVTControlCharacters } from "./terminalControls.js";
import { BoundedText, truncateText, utf8ByteLength } from "./boundedText.js";
import type { RunnerStreamFormat } from "./builtInCommandSpec.js";
import type { StructuredStreamEvent } from "./contracts.js";
import { isTerminalStreamEvent, truncateEventFields } from "./finishPayload.js";
import { CONTEXT_END, CONTEXT_START, INLINE_CONTEXT_END } from "./logBoundaries.js";
import { extractStructuredEvents } from "./streamEvents.js";
import { INTERNAL_EVENT_TYPES, isExecutionError, OversizedMetadataScanner } from "./streamMetadata.js";

export const MAX_STREAM_LINE_BYTES = 1_048_576;
/** @deprecated Use the UTF-8 byte limit. */
export const MAX_STREAM_LINE_CHARS = MAX_STREAM_LINE_BYTES;
const MAX_EVENTS = 500;
const MAX_ERROR_MESSAGES = 50;
const MAX_RETAINED_EVENT_BYTES = 768_000;
const MAX_EVENT_FIELD_BYTES = 16_384;
const MAX_FINAL_TEXT_BYTES = 384_000;
const OVERSIZED_PREFIX_CHARS = 256;
const RUNTIME_ERROR = /^(?:\[(?:AGY_ERROR|EXECUTION_ERROR|Process Error|PROMPT_FILE_ERROR)\]|AGY_ERROR:|(?:Error: *)?\[?(?:UNSUPPORTED_RUNNER|WORKING_DIR_MISSING)\b|\[System\] +Worker execution timed out\b|\[agy\] +print timeout after\b)/i;

export interface StructuredStreamParserOptions {
  collectEvents?: boolean;
  streamFormat?: RunnerStreamFormat;
  diagnosticOnly?: boolean;
  streaming?: boolean;
  formatEvent?: (event: StructuredStreamEvent) => string | null;
  onFormattedText?: (text: string) => void;
}

export interface ParsedStreamText {
  events: StructuredStreamEvent[];
  formattedOutput: string;
  finalText: string;
  hasExecutionError: boolean;
  errorMessages: string[];
}

export function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

export { stripVTControlCharacters as stripTerminalControls };

function summarize(text: string): string {
  const compact = stripAnsi(text).replace(/\s+/g, " ").trim();
  return compact.length > 240 ? compact.slice(0, 237) + "..." : compact;
}

export function formatStructuredStreamEvent(
  event: StructuredStreamEvent,
  options?: { timestamp?: string },
): string | null {
  const prefix = options?.timestamp ? "[" + options.timestamp + "] " : "";
  const target = summarize(event.command ? "$ " + event.command : event.toolName ?? "tool");
  const exit = typeof event.exitCode === "number" ? " (exit: " + event.exitCode + ")" : "";

  switch (event.kind) {
    case "internal": return null;
    case "error": return prefix + "[Error] " + summarize(event.errorMessage ?? "Execution failed");
    case "result":
      return event.isError
        ? formatStructuredStreamEvent({ ...event, kind: "error" }, options)
        : event.text ?? null;
    case "tool_call": return prefix + "[Tool] " + target;
    case "tool_result": return prefix + "[Tool result] " + target + exit;
    case "command_execution": return prefix + "[Command] " + target + exit;
    case "rate_limit": return prefix + "[Rate limit]" + (event.status ? " " + summarize(event.status) : "");
    case "oversized_omitted": return prefix + "[Oversized stream line omitted]";
    default: return event.text ?? null;
  }
}

function sanitizeEvent(event: StructuredStreamEvent): StructuredStreamEvent {
  const sanitized = { ...event };
  for (const key of ["rawType", "text", "toolName", "toolCallId", "command", "status", "errorCode", "errorMessage"] as const) {
    const value = sanitized[key];
    if (value !== undefined) sanitized[key] = stripAnsi(value);
  }
  return sanitized;
}

export class StructuredStreamParser {
  private buffer = "";
  private bufferBytes = 0;
  private oversized?: OversizedMetadataScanner | StructuredStreamEvent;
  private insideContext = false;
  private executionError = false;
  private readonly errorMessages: string[] = [];
  private retainedBytes = 0;
  private readonly events: { event: StructuredStreamEvent; bytes: number }[] = [];
  private readonly finalText = new BoundedText(MAX_FINAL_TEXT_BYTES);
  private readonly plainText = new BoundedText(MAX_FINAL_TEXT_BYTES);
  private hasFinalText = false;

  constructor(_agent: string, private readonly options: StructuredStreamParserOptions = {}) {}

  push(chunk: string): string {
    const display: string[] = [];
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      this.append(chunk.slice(start, end));
      display.push(this.finishLine(true));
      start = end + 1;
    }
    this.append(chunk.slice(start));
    return display.join("");
  }

  flush(): string {
    return this.buffer || this.oversized ? this.finishLine(false) : "";
  }

  getEvents(): StructuredStreamEvent[] {
    return this.events.map(({ event }) => ({ ...event }));
  }

  getErrorMessages(): string[] {
    return [...this.errorMessages];
  }

  hasExecutionError(): boolean {
    return this.executionError;
  }

  getFinalText(): string {
    return this.hasFinalText ? this.finalText.toString() : this.plainText.toString().trim();
  }

  private append(chunk: string): void {
    if (this.oversized instanceof OversizedMetadataScanner) {
      this.oversized.feed(chunk);
      return;
    }
    if (this.oversized || !chunk) return;
    const last = this.buffer.charCodeAt(this.buffer.length - 1);
    const first = chunk.charCodeAt(0);
    const joinedSurrogates = last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
    this.bufferBytes += utf8ByteLength(chunk) - (joinedSurrogates ? 2 : 0);
    if (this.bufferBytes > MAX_STREAM_LINE_BYTES) {
      this.oversized = this.startOversizedLine(chunk);
      this.buffer = "";
    } else {
      this.buffer += chunk;
    }
  }

  private get parseStructured(): boolean {
    return this.options.diagnosticOnly === true || this.options.streamFormat !== "plain-text";
  }

  private get detectRuntimeMarkers(): boolean {
    return this.options.diagnosticOnly === true || this.options.streamFormat === undefined;
  }

  private startOversizedLine(chunk: string): OversizedMetadataScanner | StructuredStreamEvent {
    const chunkHeadLength = Math.max(0, OVERSIZED_PREFIX_CHARS - this.buffer.length);
    const prefix = stripAnsi(this.buffer.slice(0, OVERSIZED_PREFIX_CHARS) + chunk.slice(0, chunkHeadLength));
    if (this.isContextLine(prefix)) return { kind: "oversized_omitted" };
    if (this.detectRuntimeMarkers && RUNTIME_ERROR.test(prefix.trimStart())) {
      return { kind: "error", isError: true, errorMessage: summarize(prefix) };
    }
    if (!this.parseStructured) return { kind: "oversized_omitted" };
    const scanner = new OversizedMetadataScanner();
    scanner.feed(prefix);
    scanner.feed(this.buffer.slice(OVERSIZED_PREFIX_CHARS));
    scanner.feed(chunk.slice(chunkHeadLength));
    return scanner;
  }

  private finishLine(newline: boolean): string {
    const events = this.oversized instanceof OversizedMetadataScanner
      ? [this.oversizedEvent(this.oversized)]
      : this.oversized ? [this.oversized] : this.parseLine(this.buffer);
    this.oversized = undefined;
    this.buffer = "";
    this.bufferBytes = 0;
    const display = events.map((event, index) => this.accept(sanitizeEvent(event),
      newline || index < events.length - 1)).join("");
    if (display) this.options.onFormattedText?.(display);
    return display;
  }

  private oversizedEvent(scanner: OversizedMetadataScanner): StructuredStreamEvent {
    const { metadata } = scanner;
    const rawType = metadata.event ?? metadata.type;
    if (isExecutionError(metadata)) {
      const message = metadata.message ? ": " + metadata.message : "";
      return { kind: "error", rawType, isError: true,
        errorCode: metadata.errorCode, errorMessage: "Oversized error stream event omitted" + message };
    }
    if (rawType && INTERNAL_EVENT_TYPES.has(rawType)) return { kind: "internal", rawType };
    return { kind: "oversized_omitted", rawType };
  }

  private parseLine(raw: string): StructuredStreamEvent[] {
    const text = stripAnsi(raw.replace(/\r$/, ""));
    const top = text.trim();
    if (this.isContextLine(top)) return [{ kind: "plain_text", text }];
    if (this.parseStructured && top.startsWith("{")) {
      let entry: unknown;
      try {
        entry = JSON.parse(top);
      } catch {
        return [{ kind: "plain_text", text }];
      }
      const events = extractStructuredEvents(entry);
      if (events && !this.options.diagnosticOnly) return events;
      const errors = events?.filter((event) => event.kind === "error" || (event.kind === "result" && event.isError));
      if (errors?.length) return errors;
    }
    if (this.detectRuntimeMarkers && RUNTIME_ERROR.test(top)) return [{ kind: "error", isError: true, errorMessage: top }];
    return [{ kind: "plain_text", text }];
  }

  private isContextLine(text: string): boolean {
    if (this.insideContext) {
      if (CONTEXT_END.test(text)) this.insideContext = false;
      return true;
    }
    if (!CONTEXT_START.test(text)) return false;
    this.insideContext = !INLINE_CONTEXT_END.test(text);
    return true;
  }

  private retain(event: StructuredStreamEvent): void {
    if (this.options.collectEvents === false
      || (this.options.diagnosticOnly && !isTerminalStreamEvent(event))) return;
    const copy = truncateEventFields(event, isTerminalStreamEvent(event) ? 1024 : MAX_EVENT_FIELD_BYTES);
    const bytes = utf8ByteLength(JSON.stringify(copy));
    while (this.events.length >= MAX_EVENTS || this.retainedBytes + bytes > MAX_RETAINED_EVENT_BYTES) {
      const ordinary = this.events.findIndex((item) => !isTerminalStreamEvent(item.event));
      const index = ordinary >= 0 ? ordinary : isTerminalStreamEvent(event) ? 0 : -1;
      if (index < 0) return;
      this.retainedBytes -= this.events.splice(index, 1)[0].bytes;
    }
    this.retainedBytes += bytes;
    this.events.push({ event: copy, bytes });
  }

  private accept(event: StructuredStreamEvent, newline: boolean): string {
    this.retain(event);
    if (event.kind === "error" || (event.kind === "result" && event.isError)) {
      this.executionError = true;
      if (event.errorMessage && this.errorMessages.length < MAX_ERROR_MESSAGES) {
        this.errorMessages.push(truncateText(event.errorMessage, 4096));
      }
    }

    if (!this.options.diagnosticOnly && !this.retainText(event)) return "";

    const display = (this.options.formatEvent ?? formatStructuredStreamEvent)(event);
    if (display === null) return "";
    return display + (newline && !(this.options.streaming && event.kind === "text_delta") ? "\n" : "");
  }

  private retainText(event: StructuredStreamEvent): boolean {
    if (event.kind === "plain_text") this.plainText.append((event.text ?? "") + "\n");
    if (event.kind !== "text" && event.kind !== "text_delta"
      && (event.kind !== "result" || event.isError || !event.text)) return true;
    if (event.kind === "result" && this.hasFinalText) return false;
    if (this.hasFinalText && event.kind !== "text_delta") this.finalText.append("\n");
    this.finalText.append(event.text ?? "");
    this.hasFinalText = true;
    return true;
  }
}

export function parseStreamText(agent: string, rawText: string, options?: StructuredStreamParserOptions): ParsedStreamText {
  const parser = new StructuredStreamParser(agent, options);
  const formattedOutput = parser.push(rawText) + parser.flush();
  return {
    events: parser.getEvents(),
    formattedOutput,
    finalText: parser.getFinalText(),
    hasExecutionError: parser.hasExecutionError(),
    errorMessages: parser.getErrorMessages(),
  };
}
