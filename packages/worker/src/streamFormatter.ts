/**
 * @taskduo/worker - AgentStreamFormatter
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

export type SupportedAgent =
  | "antigravity"
  | "claude"
  | "kiro"
  | "codex"
  | "cursor"
  | "generic"
  | (string & {});

export class AgentStreamFormatter {
  private agent: SupportedAgent;
  private buffer: string = "";

  constructor(agent: SupportedAgent) {
    this.agent = agent;
  }

  format(chunk: string): string {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";

    const formattedLines = lines
      .map((line) => this.formatLine(line))
      .filter((line) => line !== null) as string[];
    return formattedLines.length > 0 ? formattedLines.join("\n") + "\n" : "";
  }

  flush(): string {
    if (!this.buffer) return "";
    const res = this.formatLine(this.buffer);
    this.buffer = "";
    return res ?? "";
  }

  private sanitizeParamSummary(raw: string, maxLen = 240): string {
    const singleLine = String(raw || "")
      .replace(/\s*\r?\n\s*/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (singleLine.length > maxLen) {
      return singleLine.substring(0, maxLen) + "...";
    }
    return singleLine;
  }

  private formatLine(line: string): string | null {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // Filter or format structured JSON stream events (Antigravity stream-json & Codex JSONL)
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") {
          const now = new Date().toISOString().slice(11, 19);

          if (parsed.event === "step_update") {
            const su = parsed.step_update || {};
            if (su.step_type === "agent_response") {
              return su.text_delta ? String(su.text_delta) : null;
            }
            if (su.step_type === "tool") {
              const toolName = su.tool_name || "tool";
              if (su.state === "ACTIVE") {
                const params = su.tool_info?.parameters || {};
                const cmd = params.CommandLine ? `$ ${params.CommandLine}` : "";
                return `[${now}] 🛠️ [Tool] ${toolName} ${this.sanitizeParamSummary(cmd)}`.trim();
              }
              if (su.state === "DONE") {
                return `[${now}] ✅ [Done] ${toolName}`;
              }
            }
            return null;
          }

          if (parsed.type === "item.completed") {
            const item = parsed.item || {};
            if (item.type === "agent_message") {
              return item.text ? String(item.text) : null;
            }
            if (item.type === "command_execution") {
              const cmdText = this.sanitizeParamSummary(item.command || "");
              const exitCode =
                typeof item.exit_code === "number"
                  ? item.exit_code
                  : typeof item.exitCode === "number"
                    ? item.exitCode
                    : undefined;
              const exitSuffix = exitCode !== undefined ? ` (exit: ${exitCode})` : "";
              return `[${now}] 🛠️ [Command] $ ${cmdText}${exitSuffix}`;
            }
            return null;
          }

          if (parsed.type === "error" || parsed.type === "turn.failed") {
            const errMsg =
              (typeof parsed.message === "string" && parsed.message) ||
              (typeof parsed.error?.message === "string" && parsed.error.message) ||
              (typeof parsed.error === "string" && parsed.error) ||
              "Unknown stream error";
            return `[${now}] ❌ [Error] ${this.sanitizeParamSummary(errMsg)}`;
          }

          if (parsed.event || parsed.type) {
            return null;
          }
        }
      } catch {
        // not valid json, pass through
      }
    }

    return line;
  }
}
