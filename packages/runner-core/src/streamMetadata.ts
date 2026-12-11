export interface StreamMetadata {
  type?: string;
  event?: string;
  subtype?: string;
  isError?: boolean;
  hasError?: boolean;
  resultStatus?: string;
  errorCode?: string;
  message?: string;
}

export const INTERNAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "system", "system_message", "init", "session", "thread.started", "turn.started", "runStarted",
]);

export function isExecutionError(metadata: StreamMetadata): boolean {
  return metadata.type === "error" || metadata.event === "error"
    || metadata.type === "turn.failed" || metadata.event === "turn.failed"
    || metadata.type === "runError" || metadata.event === "runError"
    || metadata.isError === true || Boolean(metadata.hasError)
    || /^error(?:_|$)/.test(metadata.subtype ?? "")
    || ((metadata.event ?? metadata.type) === "result" && metadata.resultStatus !== undefined
      && metadata.resultStatus.toUpperCase() !== "SUCCESS");
}

const DETAIL_LIMIT = 256;
const TOKEN_LIMIT = DETAIL_LIMIT * 6;
const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t",
};

function unescapeToken(token: string): string {
  return token.replace(/\\(?:u([\da-f]{4})|(["\\/bfnrt]))/gi, (_, hex?: string, key?: string) => {
    return hex ? String.fromCharCode(Number.parseInt(hex, 16)) : JSON_ESCAPES[key ?? ""] ?? "";
  });
}

type Field = "type" | "event" | "subtype" | "is_error" | "error" | "result" | "status"
  | "code" | "error_code" | "message";

type DiagnosticFields = Pick<StreamMetadata, "hasError" | "message"> & {
  code?: string;
  error_code?: string;
};

// Scan incoming text with fixed-size token buffers and a nesting counter. Values in nested
// messages, arrays, and tool payloads cannot be mistaken for envelope metadata.
export class OversizedMetadataScanner {
  private readonly envelope: StreamMetadata = {};
  private readonly rootDiagnostic: DiagnosticFields = {};
  private error: DiagnosticFields = {};
  private result: DiagnosticFields = {};
  private resultError: DiagnosticFields = {};
  private root: "pending" | "object" | "other" = "pending";
  private depth = 0;
  private diagnosticObject?: "error" | "result";
  private resultErrorObject = false;
  private expectingKey = false;
  private field?: Field;
  private mode: "idle" | "string" | "primitive" = "idle";
  private escaped = false;
  private token = "";
  private truncated = false;

  get metadata(): StreamMetadata {
    const rawType = this.envelope.event ?? this.envelope.type;
    return {
      ...this.envelope,
      hasError: this.error.hasError || (rawType === "result" && this.resultError.hasError),
      message: this.error.message ?? this.result.message ?? this.resultError.message ?? this.rootDiagnostic.message,
      errorCode: [this.error, this.resultError, this.result, this.rootDiagnostic]
        .map(({ code, error_code }) => code ?? error_code).find((code) => code !== undefined),
    };
  }

  feed(chunk: string): void {
    if (this.root === "other") return;
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index];
      if (this.root === "pending") {
        if (/\s/.test(char)) continue;
        this.root = char === "{" ? "object" : "other";
        if (this.root === "other") return;
      }
      if (this.mode === "string") {
        this.readStringChar(char);
        continue;
      }
      if (this.mode === "primitive") {
        if (char !== "," && char !== "}" && char !== "]" && !/\s/.test(char)) {
          this.append(char);
          continue;
        }
        this.finishToken(false);
      }
      if (char === '"') {
        this.mode = "string";
      } else if (char === "{" || char === "[") {
        this.openContainer(char);
      } else if (char === "}" || char === "]") {
        if (this.depth === 2) this.diagnosticObject = undefined;
        if (this.depth === 3) this.resultErrorObject = false;
        this.depth--;
        this.expectingKey = false;
        this.field = undefined;
      } else if (char === ",") {
        this.expectingKey = this.inScope();
        this.field = undefined;
      } else if (char !== ":" && !/\s/.test(char)) {
        this.mode = "primitive";
        this.append(char);
      }
    }
  }

  private inScope(): boolean {
    return this.depth === 1 || (this.depth === 2 && this.diagnosticObject !== undefined)
      || (this.depth === 3 && this.resultErrorObject);
  }

  private openContainer(char: string): void {
    if (this.depth === 1 && (this.field === "result" || this.field === "error")) {
      if (this.field === "result") this.resetResult();
      if (char === "{") this.diagnosticObject = this.field;
    }
    if (this.field === "error") {
      if (this.depth === 1) this.error = { hasError: true };
      else {
        this.resultError = { hasError: true };
        this.resultErrorObject = char === "{";
      }
    }
    this.field = undefined;
    this.depth++;
    this.expectingKey = char === "{" && this.inScope();
  }

  private readStringChar(char: string): void {
    if (char === '"' && !this.escaped) {
      this.finishToken(true);
      return;
    }
    this.append(char);
    this.escaped = char === "\\" && !this.escaped;
  }

  private append(char: string): void {
    if (!this.expectingKey && this.field === undefined) return;
    const detailed = this.field === "message" || this.field === "error"
      || this.field === "code" || this.field === "error_code";
    const limit = detailed ? TOKEN_LIMIT : DETAIL_LIMIT;
    if (this.token.length < limit) this.token += char;
    else this.truncated = true;
  }

  private finishToken(isString: boolean): void {
    const token = isString ? unescapeToken(this.token) : this.token;
    if (this.expectingKey && isString) {
      this.field = this.truncated ? undefined : this.findField(token);
      this.expectingKey = false;
    } else {
      this.recordValue(isString, token);
      this.field = undefined;
    }
    this.token = "";
    this.mode = "idle";
    this.truncated = false;
  }

  private findField(token: string): Field | undefined {
    if (token === "code" || token === "error_code" || token === "message") return token;
    if (this.depth === 2 && this.diagnosticObject === "result" && (token === "status" || token === "error")) {
      return token;
    }
    if (this.depth !== 1) return undefined;
    switch (token) {
      case "type":
      case "event":
      case "subtype":
      case "is_error":
      case "error":
      case "result":
        return token;
      default:
        return undefined;
    }
  }

  private resetResult(): void {
    this.envelope.resultStatus = undefined;
    this.result = {};
    this.resultError = {};
  }

  private diagnosticFields(): DiagnosticFields {
    if (this.depth === 3) return this.resultError;
    if (this.depth === 2) return this.diagnosticObject === "error" ? this.error : this.result;
    return this.rootDiagnostic;
  }

  private recordValue(isString: boolean, token: string): void {
    const value = isString && !this.truncated ? token : undefined;
    switch (this.field) {
      case "type": this.envelope.type = value; break;
      case "event": this.envelope.event = value; break;
      case "subtype": this.envelope.subtype = isString ? token : undefined; break;
      case "is_error": this.envelope.isError = !isString && !this.truncated && token === "true"; break;
      case "result": this.resetResult(); break;
      case "status": this.envelope.resultStatus = isString ? token || undefined : undefined; break;
      case "code":
      case "error_code":
        if ((isString && token) || /^\d+$/.test(token)) {
          this.diagnosticFields()[this.field] = token.slice(0, DETAIL_LIMIT);
        }
        break;
      case "message":
        if (isString && token) this.diagnosticFields().message = token.slice(0, DETAIL_LIMIT);
        break;
      case "error": {
        const diagnostic = {
          hasError: isString ? Boolean(token) : token === "true" || Boolean(Number(token)),
          message: isString && token ? token.slice(0, DETAIL_LIMIT) : undefined,
        };
        if (this.depth === 1) this.error = diagnostic;
        else this.resultError = diagnostic;
        break;
      }
    }
  }
}
