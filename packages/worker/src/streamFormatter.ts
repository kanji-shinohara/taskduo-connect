/**
 * @taskduo/worker - AgentStreamFormatter
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import { formatStructuredStreamEvent, StructuredStreamParser, type BuiltInCommandSpec } from "@taskduo/runner-core";

export type SupportedAgent = string;

const DISPLAY_MARKERS: Record<string, string> = {
  tool_call: "🛠️",
  tool_result: "🛠️",
  command_execution: "🛠️",
  rate_limit: "⚠️",
  error: "❌",
};

export class AgentStreamFormatter extends StructuredStreamParser {
  constructor(agent: SupportedAgent, streamFormat?: BuiltInCommandSpec["streamFormat"], diagnosticOnly = false) {
    super(agent, {
      streaming: true,
      streamFormat,
      diagnosticOnly,
      formatEvent(event) {
        const marker = DISPLAY_MARKERS[event.isError && event.kind === "result" ? "error" : event.kind];
        const showToolName = event.kind === "tool_call" && event.toolName;
        const text = formatStructuredStreamEvent(showToolName ? { ...event, command: undefined } : event);
        return marker && text ? `[${new Date().toTimeString().slice(0, 8)}] ${marker} ${text}` : text;
      },
    });
  }

  format(chunk: string): string {
    return this.push(chunk);
  }
}
