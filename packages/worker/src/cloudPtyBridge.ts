/**
 * @taskduo/worker - Cloud PTY Bridge
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 *
 * Lightweight Python3 stdlib `pty` wrappers for interactive-only cloud CLI modes:
 * - Antigravity CLI (`agy --remote-agent --prompt-interactive <prompt>`)
 * - Claude Code CLI (`claude --cloud <prompt>`)
 *
 * Zero native npm dependencies so workers stay portable across macOS/Linux.
 */

export function supportsAgyPtyCloudRunner(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return false;
  const flag = String(env.TASKDUO_AGY_CLOUD_PTY ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(flag);
}

export function supportsClaudePtyCloudRunner(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return false;
  const flag = String(env.TASKDUO_CLAUDE_CLOUD_PTY ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(flag);
}

export const AGY_CLOUD_PTY_BRIDGE_PYTHON = String.raw`
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
SPINNER_ONLY_RE = re.compile(r"^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+$")
BORDER_ONLY_RE = re.compile(r"^[\s─━═\-]+$")
LOGO_ONLY_RE = re.compile(r"^[\s▄▀█▌▐]+$")
ACTIVE_RE = re.compile(
    r"esc to cancel|Setting up environment|Generating\.\.\.|Working\.\.\.",
    re.IGNORECASE,
)
IDLE_RE = re.compile(r"\?\s*for shortcuts", re.IGNORECASE)
LOGIN_PROMPT_RE = re.compile(r"Select login method:", re.IGNORECASE)
SIGNED_IN_RE = re.compile(r"remote workspace|remote\s*·", re.IGNORECASE)
STATUS_BAR_RE = re.compile(
    r"^(?:\?\s*for shortcuts|esc to cancel)\s+remote\s*·|^└\s*Tip:|^\(Google AI ",
    re.IGNORECASE,
)


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def terminate_group(proc: subprocess.Popen, grace_sec: float = 2.0) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            return
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("[CloudPTY] Missing agy binary argument\n")
        return 2

    agy_bin = sys.argv[1]
    base_args = sys.argv[2:]
    prompt = sys.stdin.read()
    if not prompt.strip():
        sys.stderr.write("[CloudPTY] Empty prompt received on stdin\n")
        return 2

    idle_settle_sec = float(os.environ.get("TASKDUO_AGY_PTY_IDLE_SETTLE_SEC", "2.0"))
    login_timeout_sec = float(os.environ.get("TASKDUO_AGY_PTY_LOGIN_TIMEOUT_SEC", "15.0"))

    cmd = [agy_bin, *base_args, "--prompt-interactive", prompt]
    master_fd, slave_fd = pty.openpty()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
    except Exception:
        pass

    env = dict(os.environ)
    env.setdefault("TERM", "xterm-256color")
    env.setdefault("COLORTERM", "truecolor")

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            close_fds=True,
            start_new_session=True,
            env=env,
        )
    except Exception as exc:
        os.close(master_fd)
        os.close(slave_fd)
        sys.stderr.write(f"[CloudPTY] Failed to spawn agy: {exc}\n")
        return 2
    finally:
        try:
            os.close(slave_fd)
        except OSError:
            pass

    stop_requested = False

    def handle_signal(signum, _frame):
        nonlocal stop_requested
        stop_requested = True
        terminate_group(proc, grace_sec=1.5)

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    saw_active = False
    saw_signed_in = False
    idle_since = None
    login_prompt_since = None
    completed_cleanly = False
    last_printed = ""
    pending_line = ""

    def emit_clean_lines(raw_text: str) -> None:
        nonlocal last_printed, pending_line
        cleaned = strip_ansi(raw_text).replace("\r", "\n")
        combined = pending_line + cleaned
        parts = combined.split("\n")
        pending_line = parts.pop() if parts else ""
        for raw_line in parts:
            line = raw_line.strip()
            if not line:
                continue
            if (
                SPINNER_ONLY_RE.match(line)
                or BORDER_ONLY_RE.match(line)
                or LOGO_ONLY_RE.match(line)
                or STATUS_BAR_RE.match(line)
                or line in (">", "⣷", "⣯", "⣟", "⡿", "⢿", "⣻", "⣽", "⣾")
            ):
                continue
            if re.match(r"^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*(?:Generating|Working|Setting up|Signing in)", line):
                continue
            if line == last_printed:
                continue
            last_printed = line
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    try:
        while not stop_requested:
            now = time.monotonic()

            if idle_since is not None and (now - idle_since) >= idle_settle_sec:
                completed_cleanly = True
                try:
                    os.write(master_fd, b"/exit\r")
                except OSError:
                    pass
                time.sleep(0.8)
                terminate_group(proc, grace_sec=1.5)
                break

            if (
                login_prompt_since is not None
                and not saw_signed_in
                and (now - login_prompt_since) >= login_timeout_sec
            ):
                sys.stderr.write("[CloudPTY] Antigravity CLI is not signed in (login prompt timeout)\n")
                sys.stderr.flush()
                terminate_group(proc, grace_sec=1.0)
                return 2

            if proc.poll() is not None:
                while True:
                    r, _, _ = select.select([master_fd], [], [], 0.05)
                    if not r:
                        break
                    try:
                        data = os.read(master_fd, 4096)
                        if not data:
                            break
                        emit_clean_lines(data.decode("utf-8", errors="replace"))
                    except OSError:
                        break
                break

            r, _, _ = select.select([master_fd], [], [], 0.2)
            if not r:
                continue
            try:
                data = os.read(master_fd, 4096)
            except OSError:
                break
            if not data:
                break

            text = data.decode("utf-8", errors="replace")
            plain = strip_ansi(text)
            emit_clean_lines(text)

            if SIGNED_IN_RE.search(plain):
                saw_signed_in = True
                login_prompt_since = None
            elif LOGIN_PROMPT_RE.search(plain) and not saw_signed_in:
                if login_prompt_since is None:
                    login_prompt_since = time.monotonic()

            has_active = bool(ACTIVE_RE.search(plain))
            has_idle = bool(IDLE_RE.search(plain))

            if has_active:
                saw_active = True
                saw_signed_in = True
                idle_since = None
            elif saw_active and has_idle:
                if idle_since is None:
                    idle_since = time.monotonic()

        if pending_line.strip():
            emit_clean_lines("\n")
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        terminate_group(proc, grace_sec=1.0)

    if stop_requested:
        return 143
    if completed_cleanly:
        return 0
    rc = proc.poll()
    return rc if rc is not None else 0


if __name__ == "__main__":
    sys.exit(main())
`.trim();

export const CLAUDE_CLOUD_PTY_BRIDGE_PYTHON = String.raw`
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
SPINNER_ONLY_RE = re.compile(r"^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✶✳✢✻✽·]+$")
BORDER_ONLY_RE = re.compile(r"^[\s─━═\-╭╮╰╯│]+$")
UPLOAD_PROMPT_RE = re.compile(
    r"Upload\s*this\s*repository\s*to\s*Anthropic\??|This\s*cloud\s*session\s*isn't\s*starting\s*from\s*GitHub",
    re.IGNORECASE,
)
TRUST_PROMPT_RE = re.compile(
    r"Do\s*you\s*trust\s*the\s*files\s*in\s*this\s*folder\??|Yes,\s*proceed",
    re.IGNORECASE,
)
LOGIN_PROMPT_RE = re.compile(
    r"Select\s*login\s*method|Not\s*logged\s*in|Please\s*run\s*/login|Claude\s*Code\s*login",
    re.IGNORECASE,
)
ACTIVE_RE = re.compile(
    r"esc\s*to\s*interrupt|esc\s*to\s*cancel|claude\.ai/code/session_|Creating\s+cloud\s+session|Starting\s+cloud\s+session|Thinking|Working|Running|Brewing|Crunching",
    re.IGNORECASE,
)
IDLE_RE = re.compile(
    r"\?\s*for\s*shortcuts|Try\s+\"|^[❯>]\s*$",
    re.IGNORECASE | re.MULTILINE,
)


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def terminate_group(proc: subprocess.Popen, grace_sec: float = 2.0) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            return
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("[CloudPTY] Missing claude binary argument\n")
        return 2

    claude_bin = sys.argv[1]
    extra_args = sys.argv[2:]
    prompt = sys.stdin.read()
    if not prompt.strip():
        sys.stderr.write("[CloudPTY] Empty prompt received on stdin\n")
        return 2

    idle_settle_sec = float(os.environ.get("TASKDUO_CLAUDE_PTY_IDLE_SETTLE_SEC", "2.5"))
    login_timeout_sec = float(os.environ.get("TASKDUO_CLAUDE_PTY_LOGIN_TIMEOUT_SEC", "15.0"))

    cmd = [claude_bin, "--cloud", prompt, *extra_args]
    master_fd, slave_fd = pty.openpty()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
    except Exception:
        pass

    env = dict(os.environ)
    env.setdefault("TERM", "xterm-256color")
    env.setdefault("COLORTERM", "truecolor")

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            close_fds=True,
            start_new_session=True,
            env=env,
        )
    except Exception as exc:
        os.close(master_fd)
        os.close(slave_fd)
        sys.stderr.write(f"[CloudPTY] Failed to spawn claude: {exc}\n")
        return 2
    finally:
        try:
            os.close(slave_fd)
        except OSError:
            pass

    stop_requested = False

    def handle_signal(signum, _frame):
        nonlocal stop_requested
        stop_requested = True
        terminate_group(proc, grace_sec=1.5)

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    saw_active = False
    idle_since = None
    login_prompt_since = None
    completed_cleanly = False
    last_printed = ""
    pending_line = ""
    recent_plain = ""

    def emit_clean_lines(raw_text: str) -> None:
        nonlocal last_printed, pending_line
        cleaned = strip_ansi(raw_text).replace("\r", "\n")
        combined = pending_line + cleaned
        parts = combined.split("\n")
        pending_line = parts.pop() if parts else ""
        for raw_line in parts:
            line = raw_line.strip()
            if not line:
                continue
            if SPINNER_ONLY_RE.match(line) or BORDER_ONLY_RE.match(line):
                continue
            if line == last_printed:
                continue
            last_printed = line
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    try:
        while not stop_requested:
            now = time.monotonic()

            if idle_since is not None and (now - idle_since) >= idle_settle_sec:
                completed_cleanly = True
                try:
                    os.write(master_fd, b"/exit\r")
                except OSError:
                    pass
                time.sleep(0.8)
                terminate_group(proc, grace_sec=1.5)
                break

            if (
                login_prompt_since is not None
                and not saw_active
                and (now - login_prompt_since) >= login_timeout_sec
            ):
                sys.stderr.write("[CloudPTY] Claude CLI is not signed in (login prompt timeout)\n")
                sys.stderr.flush()
                terminate_group(proc, grace_sec=1.0)
                return 2

            if proc.poll() is not None:
                while True:
                    r, _, _ = select.select([master_fd], [], [], 0.05)
                    if not r:
                        break
                    try:
                        data = os.read(master_fd, 4096)
                        if not data:
                            break
                        emit_clean_lines(data.decode("utf-8", errors="replace"))
                    except OSError:
                        break
                break

            r, _, _ = select.select([master_fd], [], [], 0.2)
            if not r:
                continue
            try:
                data = os.read(master_fd, 4096)
            except OSError:
                break
            if not data:
                break

            text = data.decode("utf-8", errors="replace")
            plain = strip_ansi(text)
            recent_plain = (recent_plain + plain)[-4096:]
            emit_clean_lines(text)

            if UPLOAD_PROMPT_RE.search(recent_plain):
                sys.stderr.write(
                    "[CloudPTY] Claude CLI requires GitHub App connection (/web-setup) or manual repository upload confirmation\n"
                )
                sys.stderr.flush()
                try:
                    os.write(master_fd, b"\x1b")
                except OSError:
                    pass
                terminate_group(proc, grace_sec=1.0)
                return 2

            if TRUST_PROMPT_RE.search(recent_plain) and not saw_active:
                sys.stderr.write("[CloudPTY] Claude CLI requires workspace trust confirmation\n")
                sys.stderr.flush()
                terminate_group(proc, grace_sec=1.0)
                return 2

            if LOGIN_PROMPT_RE.search(plain) and not saw_active:
                if login_prompt_since is None:
                    login_prompt_since = time.monotonic()

            has_active = bool(ACTIVE_RE.search(plain))
            has_idle = bool(IDLE_RE.search(plain))

            if has_active:
                saw_active = True
                login_prompt_since = None
                idle_since = None
            elif saw_active and has_idle:
                if idle_since is None:
                    idle_since = time.monotonic()

        if pending_line.strip():
            emit_clean_lines("\n")
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        terminate_group(proc, grace_sec=1.0)

    if stop_requested:
        return 143
    if completed_cleanly:
        return 0
    rc = proc.poll()
    return rc if rc is not None else 0


if __name__ == "__main__":
    sys.exit(main())
`.trim();

export interface CloudPtyCommandSpec {
  cmd: string;
  args: string[];
  stdinInput: string;
  useShell: false;
  streamFormat: "plain-text";
}

export function buildAgyCloudPtyCommand(
  agyBinary: string,
  agyCloudArgs: readonly string[],
  prompt: string,
  env: Record<string, string | undefined> = process.env,
): CloudPtyCommandSpec {
  const pythonBin = env.TASKDUO_PYTHON_BIN?.trim() || "python3";
  return {
    cmd: pythonBin,
    args: ["-u", "-c", AGY_CLOUD_PTY_BRIDGE_PYTHON, agyBinary, ...agyCloudArgs],
    stdinInput: prompt,
    useShell: false,
    streamFormat: "plain-text",
  };
}

export function buildClaudeCloudPtyCommand(
  claudeBinary: string,
  claudeExtraArgs: readonly string[],
  prompt: string,
  env: Record<string, string | undefined> = process.env,
): CloudPtyCommandSpec {
  const pythonBin = env.TASKDUO_PYTHON_BIN?.trim() || "python3";
  return {
    cmd: pythonBin,
    args: ["-u", "-c", CLAUDE_CLOUD_PTY_BRIDGE_PYTHON, claudeBinary, ...claudeExtraArgs],
    stdinInput: prompt,
    useShell: false,
    streamFormat: "plain-text",
  };
}
