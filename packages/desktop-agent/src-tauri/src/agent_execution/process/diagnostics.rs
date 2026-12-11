use serde_json::Value;
use std::collections::VecDeque;

const DIAGNOSTIC_BYTES: usize = 32 * 1024;
const DETAIL_BYTES: usize = 256;
const TOKEN_BYTES: usize = DETAIL_BYTES * 6 + 2;

#[derive(Default)]
pub(super) struct DroppedDiagnostics {
    partial: Vec<u8>,
    oversized: Option<DiagnosticProjection>,
    lines: VecDeque<DiagnosticLine>,
    retained_bytes: usize,
}

struct DiagnosticLine {
    text: String,
    error: bool,
}

impl DroppedDiagnostics {
    pub(super) fn scan(&mut self, bytes: &[u8]) {
        for line in bytes.split_inclusive(|byte| *byte == b'\n') {
            if let Some(content) = line.strip_suffix(b"\n") {
                self.append_partial(content);
                self.finish_line();
            } else {
                self.append_partial(line);
            }
        }
    }

    pub(super) fn has_partial_line(&self) -> bool {
        self.oversized.is_some() || !self.partial.is_empty()
    }

    pub(super) fn append_partial(&mut self, bytes: &[u8]) {
        if self.partial.len() + bytes.len() >= DIAGNOSTIC_BYTES && self.oversized.is_none() {
            let mut projection = DiagnosticProjection::default();
            projection.feed(&self.partial);
            self.oversized = Some(projection);
            self.partial.truncate(DETAIL_BYTES);
            let remaining = DETAIL_BYTES - self.partial.len();
            self.partial
                .extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        }
        if let Some(projection) = &mut self.oversized {
            projection.feed(bytes);
        } else {
            self.partial.extend_from_slice(bytes);
        }
    }

    pub(super) fn finish_line(&mut self) {
        let text = String::from_utf8_lossy(&self.partial);
        let line = if let Some(projection) = self.oversized.take() {
            projection.finish().or_else(|| {
                runtime_error(&text).then(|| DiagnosticLine {
                    text: text.into_owned(),
                    error: true,
                })
            })
        } else {
            diagnostic_priority(&text).map(|error| DiagnosticLine {
                text: text.into_owned(),
                error,
            })
        };
        self.partial.clear();
        if let Some(line) = line {
            self.retain(line);
        }
    }

    pub(super) fn append_to(self, output: &mut String) {
        for line in self.lines {
            output.push_str(&line.text);
            output.push('\n');
        }
    }

    fn retain(&mut self, line: DiagnosticLine) {
        let line_bytes = line.text.len() + 1;
        if line_bytes > DIAGNOSTIC_BYTES {
            return;
        }
        while self.retained_bytes + line_bytes > DIAGNOSTIC_BYTES {
            let index = self
                .lines
                .iter()
                .position(|line| !line.error)
                .or(line.error.then_some(0));
            let Some(index) = index else { return };
            let dropped = self
                .lines
                .remove(index)
                .expect("retained diagnostic exists");
            self.retained_bytes -= dropped.text.len() + 1;
        }
        self.retained_bytes += line_bytes;
        self.lines.push_back(line);
    }
}

fn runtime_error(text: &str) -> bool {
    let text = text.trim_start();
    ["[AGY_ERROR]", "AGY_ERROR:", "[EXECUTION_ERROR]"]
        .iter()
        .any(|marker| text.starts_with(marker))
}

fn diagnostic_priority(text: &str) -> Option<bool> {
    if runtime_error(text) {
        return Some(true);
    }
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        if structured_error(&value) {
            return Some(true);
        }
        if kind(&value) == Some("result") || value.get("is_error").is_some() {
            return Some(false);
        }
    }
    [
        "AGY_ERROR",
        "EXECUTION_ERROR",
        "RESOURCE_EXHAUSTED",
        "429",
        "turn.failed",
        "\"is_error\"",
        "\"type\":\"error\"",
        "\"event\":\"error\"",
        "\"event\":\"result\"",
    ]
    .iter()
    .any(|marker| text.contains(marker))
    .then_some(false)
}

fn structured_error(value: &Value) -> bool {
    let result = &value["result"];
    [value["event"].as_str(), value["type"].as_str()]
        .iter()
        .any(|kind| matches!(kind, Some("turn.failed" | "runError" | "error")))
        || value["is_error"] == true
        || truthy(&value["error"])
        || value["subtype"]
            .as_str()
            .is_some_and(|subtype| subtype == "error" || subtype.starts_with("error_"))
        || (kind(value) == Some("result")
            && (truthy(&result["error"])
                || result["status"].as_str().is_some_and(|status| {
                    !status.is_empty() && !status.eq_ignore_ascii_case("success")
                })))
}

fn kind(value: &Value) -> Option<&str> {
    value["event"]
        .as_str()
        .filter(|event| !event.is_empty())
        .or(value["type"].as_str())
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        _ => true,
    }
}

// Keep only envelope fields for a dropped JSON line that cannot fit in the diagnostic buffer.
// Consume string and container boundaries even in ignored payloads so embedded text cannot
// be interpreted as an execution error.
#[derive(Default)]
struct DiagnosticProjection {
    started: bool,
    invalid: bool,
    depth: usize,
    scopes: [Option<Scope>; 3],
    expecting_key: bool,
    field: Option<&'static str>,
    mode: TokenMode,
    token: Vec<u8>,
    token_truncated: bool,
    projected: Value,
}

#[derive(Clone, Copy)]
enum Scope {
    Root,
    Error,
    Result,
    ResultError,
}

#[derive(Clone, Copy, Default)]
enum TokenMode {
    #[default]
    Idle,
    String {
        escaped: bool,
    },
    Primitive,
}

impl DiagnosticProjection {
    fn feed(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if self.invalid {
                return;
            }
            if self.depth == 0 {
                if byte.is_ascii_whitespace() {
                    continue;
                }
                if self.started || byte != b'{' {
                    self.invalid = true;
                    return;
                }
                self.started = true;
                self.scopes[0] = Some(Scope::Root);
                self.depth = 1;
                self.expecting_key = true;
                self.projected = Value::Object(Default::default());
                continue;
            }
            if self.consume_token(byte) {
                continue;
            }
            self.consume_delimiter(byte);
        }
    }

    fn finish(self) -> Option<DiagnosticLine> {
        (self.started && self.depth == 0 && !self.invalid && structured_error(&self.projected))
            .then(|| DiagnosticLine {
                text: self.projected.to_string(),
                error: true,
            })
    }

    fn scope(&self) -> Option<Scope> {
        self.depth
            .checked_sub(1)
            .and_then(|index| self.scopes.get(index).copied().flatten())
    }

    fn consume_delimiter(&mut self, byte: u8) {
        match byte {
            b'"' => {
                self.mode = TokenMode::String { escaped: false };
                self.append_token(byte);
            }
            b'{' | b'[' => self.open_container(byte == b'{'),
            b'}' | b']' => {
                if let Some(scope) = self.scopes.get_mut(self.depth - 1) {
                    *scope = None;
                }
                self.depth -= 1;
                self.expecting_key = false;
                self.field = None;
            }
            b',' => {
                self.expecting_key = self.scope().is_some();
                self.field = None;
            }
            b':' => {}
            byte if byte.is_ascii_whitespace() => {}
            _ => {
                self.mode = TokenMode::Primitive;
                self.append_token(byte);
            }
        }
    }

    fn open_container(&mut self, object: bool) {
        let scope = self.scope();
        let next = match (scope, self.field, object) {
            (Some(Scope::Root), Some("error"), true) => Some(Scope::Error),
            (Some(Scope::Root), Some("result"), true) => Some(Scope::Result),
            (Some(Scope::Result), Some("error"), true) => Some(Scope::ResultError),
            _ => None,
        };
        if self.field.is_some() {
            self.record(if object {
                Value::Object(Default::default())
            } else {
                Value::Array(Vec::new())
            });
        }
        if let Some(scope) = self.scopes.get_mut(self.depth) {
            *scope = next;
        }
        self.depth += 1;
        self.expecting_key = next.is_some();
        self.field = None;
    }

    fn consume_token(&mut self, byte: u8) -> bool {
        match self.mode {
            TokenMode::Idle => false,
            TokenMode::String { escaped } => {
                self.append_token(byte);
                if byte == b'"' && !escaped {
                    self.finish_token();
                } else {
                    self.mode = TokenMode::String {
                        escaped: !escaped && byte == b'\\',
                    };
                }
                true
            }
            TokenMode::Primitive => {
                if matches!(byte, b',' | b'}' | b']') || byte.is_ascii_whitespace() {
                    self.finish_token();
                    false
                } else {
                    self.append_token(byte);
                    true
                }
            }
        }
    }

    fn append_token(&mut self, byte: u8) {
        if self.expecting_key || self.field.is_some() {
            if self.token.len() == TOKEN_BYTES {
                self.token_truncated = true;
            } else {
                self.token.push(byte);
            }
        }
    }

    fn finish_token(&mut self) {
        if self.expecting_key {
            self.field = if self.token_truncated {
                None
            } else {
                self.read_key()
            };
            self.expecting_key = false;
        } else if let Some(field) = self.field {
            let value = if self.token_truncated {
                match self.mode {
                    TokenMode::String { .. }
                        if matches!(
                            field,
                            "error"
                                | "message"
                                | "errorMessage"
                                | "subtype"
                                | "status"
                                | "code"
                                | "error_code"
                        ) =>
                    {
                        self.read_string_prefix().map(Value::String)
                    }
                    _ => None,
                }
            } else {
                serde_json::from_slice::<Value>(&self.token).ok()
            };
            if let Some(value) = value {
                self.record(bounded_value(value));
            }
            self.field = None;
        }
        self.mode = TokenMode::Idle;
        self.token.clear();
        self.token_truncated = false;
    }

    fn read_key(&self) -> Option<&'static str> {
        let key = serde_json::from_slice::<String>(&self.token).ok()?;
        let fields: &[_] = match self.scope()? {
            Scope::Root => &[
                "type",
                "event",
                "subtype",
                "is_error",
                "error",
                "result",
                "message",
                "errorMessage",
                "code",
                "error_code",
            ],
            Scope::Result => &[
                "status",
                "error",
                "message",
                "errorMessage",
                "code",
                "error_code",
            ],
            Scope::Error | Scope::ResultError => &["message", "code", "error_code"],
        };
        fields.iter().copied().find(|field| *field == key)
    }

    fn read_string_prefix(&self) -> Option<String> {
        // At the boundary, back up over an incomplete escaped character or UTF-8 sequence.
        for count in 0..=6 {
            let mut prefix = self.token[..self.token.len() - count].to_vec();
            prefix.push(b'"');
            if let Ok(value) = serde_json::from_slice::<String>(&prefix) {
                return Some(value);
            }
        }
        None
    }

    fn record(&mut self, value: Value) {
        let (Some(scope), Some(field)) = (self.scope(), self.field) else {
            return;
        };
        let object = match scope {
            Scope::Root => &mut self.projected,
            Scope::Error => &mut self.projected["error"],
            Scope::Result => &mut self.projected["result"],
            Scope::ResultError => &mut self.projected["result"]["error"],
        };
        object[field] = value;
    }
}

fn bounded_value(value: Value) -> Value {
    match value {
        Value::String(value) => Value::String(value.chars().take(DETAIL_BYTES).collect()),
        _ => value,
    }
}
