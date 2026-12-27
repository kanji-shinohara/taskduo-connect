from __future__ import annotations
import base64
import getpass
import importlib
import os
import shutil
import subprocess
import time
import sys
import struct
import re
import json
import select
import tempfile
import unicodedata
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

try:
    pty = importlib.import_module("pty")
    fcntl = importlib.import_module("fcntl")
    termios = importlib.import_module("termios")
    HAS_POSIX_PTY = True
except ImportError:
    pty = None
    fcntl = None
    termios = None
    HAS_POSIX_PTY = False


def clean_ansi(text: str) -> str:
    # Convert cursor forward (CUF) sequences (e.g. \x1b[1C or \x1b[C) into spaces so words aren't glued together
    text = re.sub(
        r"\x1B\[(\d*)C",
        lambda m: " " * (int(m.group(1)) if m.group(1) else 1),
        text,
    )
    ansi_escape = re.compile(r"(?:\x1B[@-_][0-?]*[ -/]*[@-~])")
    text = ansi_escape.sub("", text)
    text = re.sub(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]", "", text)
    return text


def clean_reset_string(text: str) -> str:
    text = text.strip()
    text = re.sub(r"^[:\s]+", "", text)
    # Remove terminal/PTY escape garbage like (B or [B at the end
    text = re.sub(r"\([a-zA-Z]$", "", text)
    text = re.sub(r"\[[a-zA-Z]$", "", text)
    return text.strip()


def send_input_slowly(master, text: str, deadline=None):
    for char in text:
        if deadline is not None and time.monotonic() >= deadline:
            break
        os.write(master, char.encode("utf-8"))
        delay = (
            0.05
            if deadline is None
            else min(0.05, max(0.0, deadline - time.monotonic()))
        )
        time.sleep(delay)


AGY_LIMIT_KEYS = (
    "gemini_weekly_limit",
    "gemini_five_hour_limit",
    "claude_gpt_weekly_limit",
    "claude_gpt_five_hour_limit",
)
AGY_PARSE_ERROR = "Antigravity CLI の /usage 情報のパースに失敗しました"
# Two probes plus backoff must fit the worker's 90-second timeout.
AGY_PROBE_SECONDS = 35.0
AGY_DEFINITE_LOGIN_PATTERN = re.compile(
    r"select login method|1\. google oauth|2\. use a google cloud project|"
    r"select google cloud sign-in method|paste the authorization code|"
    r"not logged into antigravity|not authenticated|"
    r"silent auth failed|accounts\.google\.com|local chrome mode|"
    r"choose an account|sign in with google",
    re.I,
)
AGY_LOGIN_PATTERN = re.compile(
    r"select login method|1\. google oauth|2\. use a google cloud project|"
    r"select google cloud sign-in method|paste the authorization code|"
    r"not logged into antigravity|you are not logged in|not authenticated|"
    r"not signed in|silent auth failed|accounts\.google\.com|local chrome mode|"
    r"choose an account|sign in with google",
    re.I,
)
AGY_PROMPT_PATTERN = re.compile(
    r"(?:^|[\r\n])[^\S\r\n]*[>›❯](?![^\S\r\n]*\d+[.)])|\? for shortcuts", re.I
)


def _normalize_agy_text(text: str) -> str:
    text = unicodedata.normalize("NFKC", clean_ansi(text))
    text = re.sub(r"[‐‑‒–—―]", "-", text)
    return re.sub(r"[│┃║]", " ", text)


def latest_agy_screen(text: str) -> str:
    """Discard old frames when the TUI explicitly clears or homes the screen."""
    return _normalize_agy_text(re.split(r"\x1b\[(?:2J|3J|H|1;1H)", text)[-1])


def _agy_last_position(pattern, text):
    return max((match.start() for match in pattern.finditer(text)), default=-1)


def is_agy_unauthenticated_screen(cleaned_text: str, elapsed: float = 0.0) -> bool:
    text = latest_agy_screen(cleaned_text)
    login_pos = _agy_last_position(AGY_LOGIN_PATTERN, text)
    ready_pos = _agy_last_position(
        re.compile(
            r"\? for shortcuts|gemini\s+models|claude\s*(?:and|&|\+)\s*gpt\s+models|"
            r"[\w.+-]+@[\w.-]+\.[a-z]{2,}|"
            r"(?:^|[\r\n])[^\S\r\n]*[>›❯][^\S\r\n]*(?=[\r\n]|$)",
            re.I,
        ),
        text,
    )
    if login_pos < 0 or ready_pos > login_pos:
        return False
    definite_pos = _agy_last_position(AGY_DEFINITE_LOGIN_PATTERN, text)
    if definite_pos >= 0 and definite_pos > ready_pos:
        return True
    signing_pos = text.lower().rfind("signing in")
    if signing_pos >= 0:
        # "You are currently not signed in." + "Signing in..." is the normal startup banner.
        # Do not treat it as session_expired even if silent auth takes longer than 8s.
        return False
    if elapsed < 8.0:
        return False
    return True


def is_agy_prompt_ready(cleaned_text: str, elapsed: float = 0.0) -> bool:
    text = latest_agy_screen(cleaned_text)
    if not text or is_agy_unauthenticated_screen(text, max(8.0, elapsed)):
        return False
    lower = text.lower()
    if any(
        marker in lower
        for marker in (
            "esc to dismiss",
            "terms of service",
            "choose your color scheme",
        )
    ):
        return False
    prompt_pos = _agy_last_position(AGY_PROMPT_PATTERN, text)
    blocker_pos = _agy_last_position(
        re.compile(r"signing in|initializing|type to queue|select login method", re.I),
        text,
    )
    return prompt_pos >= 0 and prompt_pos > blocker_pos


class AgyProbe:
    """Bounded Antigravity interaction; startup actions require fresh output."""

    def __init__(self, master, deadline, pause):
        self.master, self.deadline, self.pause = master, deadline, pause
        self.screen_start = 0
        self.sent_at = None
        self.usage_attempts = 0
        self.last_scroll = 0.0
        self.scroll_count = 0
        self.complete_seen_at = None

    def send_usage(self):
        if time.monotonic() >= self.deadline:
            return
        os.write(self.master, b"\x15")  # Clear any unsubmitted slash command.
        os.write(self.master, b"/usage")
        self.pause(0.3)  # Let autocomplete initialize before submitting.
        if time.monotonic() < self.deadline:
            os.write(self.master, b"\r")
        self.sent_at = time.monotonic()
        self.usage_attempts += 1

    def dismiss_startup(self, screen, output_length):
        lower = screen.lower()
        if "esc to dismiss" in lower:
            keys = (b"\x1b",)
        elif "[next]" in lower and (
            "choose your color scheme" in lower or "enter confirm" in lower
        ):
            keys = (b"\r",)
        elif "terms of service" in lower and "[done]" in lower:
            keys = (b"\x1b[B", b"\x1b[C", b"\r")
        else:
            return False
        self.screen_start = output_length
        for key in keys:
            if time.monotonic() >= self.deadline:
                break
            os.write(self.master, key)
            self.pause(0.3)
        return True

    def step(self, raw_text, elapsed):
        screen = latest_agy_screen(raw_text[self.screen_start :])
        if is_agy_unauthenticated_screen(screen, elapsed):
            os.write(self.master, b"\x03")
            return True
        if self.dismiss_startup(screen, len(raw_text)):
            self.sent_at = None
            return False
        if self.sent_at is None:
            if is_agy_prompt_ready(screen, elapsed):
                self.send_usage()
            return False
        parsed = parse_agy(raw_text)
        now = time.monotonic()
        if should_exit_agy_early(raw_text, now - self.sent_at):
            if self.complete_seen_at is None:
                self.complete_seen_at = now
            if now - self.complete_seen_at >= 1.0:
                return True
        else:
            self.complete_seen_at = None
        usage_visible = parsed or re.search(
            r"models\s*&\s*quota|gemini\s+models|claude\s*(?:and|&|\+)\s*gpt\s+models",
            screen,
            re.I,
        )
        if (
            usage_visible
            and now - self.sent_at >= 3
            and now - self.last_scroll >= 2
            and self.scroll_count < 8
        ):
            if self.scroll_count == 0:
                os.write(self.master, b"\x1b[1;5F")
                self.pause(0.3)
            if time.monotonic() >= self.deadline:
                return False
            os.write(self.master, b"\x1b[6~")
            self.last_scroll = now
            self.scroll_count += 1
        if not parsed and self.usage_attempts < 2 and now - self.sent_at >= 8:
            if is_agy_prompt_ready(screen, elapsed):
                self.send_usage()
        return False


def _create_noop_browser_bin_dir() -> str:
    """Create a temporary directory containing no-op browser launchers (open / xdg-open) so background probes never pop up OS browser tabs."""
    tmp_bin = tempfile.mkdtemp(prefix="credit_monitor_nobrowser_")
    for cmd_name in ("open", "xdg-open", "sensible-browser", "x-www-browser"):
        p = os.path.join(tmp_bin, cmd_name)
        try:
            with open(p, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\nexit 0\n")
            os.chmod(p, 0o755)
        except Exception:
            pass
    return tmp_bin


def is_kiro_prompt_ready(cleaned_text: str) -> bool:
    """Only use prompt output rendered after the most recent startup warning."""
    tail = cleaned_text.lower().rsplit("any key to dismiss", 1)[-1]
    if "›" in tail:
        after_prompt = tail.rsplit("›", 1)[-1]
        return (
            "initializing" not in after_prompt and "type to queue" not in after_prompt
        )
    if "initializing" in tail or "type to queue" in tail:
        return False
    return "ask a question" in tail


def send_kiro_usage(master, deadline=None):
    """Let slash autocomplete settle within the remaining probe budget."""
    if deadline is not None and time.monotonic() >= deadline:
        return
    os.write(master, b"/usage")
    delay = 0.3 if deadline is None else min(0.3, max(0.0, deadline - time.monotonic()))
    time.sleep(delay)
    if deadline is None or time.monotonic() < deadline:
        os.write(master, b"\r")


def run_cli_command(cmd, target, max_wait_seconds=None):
    start_time = time.monotonic()
    if max_wait_seconds is None:
        max_wait_seconds = 60 if target == "kiro" else 45
    deadline = start_time + max(0.0, max_wait_seconds)

    def remaining():
        return max(0.0, deadline - time.monotonic())

    def pause(seconds):
        time.sleep(min(seconds, remaining()))

    if not HAS_POSIX_PTY or pty is None or fcntl is None or termios is None:
        return ""
    master, slave = pty.openpty()
    winsize = struct.pack(
        "HHHH", 100, 120, 0, 0
    )  # 100 rows x 120 cols (ensure layout fits without wrapping)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)
    fcntl.ioctl(master, termios.TIOCSWINSZ, winsize)

    # Dynamic repository root resolution (or fallback to home)
    script_dir = os.path.dirname(os.path.abspath(__file__))
    current = script_dir
    found_root = None
    for _ in range(5):
        if os.path.exists(os.path.join(current, ".git")):
            found_root = current
            break
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent

    temp_dir = None
    noop_browser_dir = None
    if target == "claude":
        # Execute in isolated temporary directory to prevent polluting repository or home with session logs
        try:
            temp_dir = tempfile.mkdtemp(prefix="claude_credit_probe_")
            cwd = temp_dir
        except Exception:
            cwd = found_root or os.path.expanduser("~")
    else:
        cwd = found_root or os.path.expanduser("~")

    # Inject OAuth Token from Keychain for non-interactive execution of claude CLI
    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env["BROWSER"] = "/usr/bin/true"
    try:
        noop_browser_dir = _create_noop_browser_bin_dir()
        env["PATH"] = noop_browser_dir + os.pathsep + env.get("PATH", "")
    except Exception:
        noop_browser_dir = None
    if target == "claude":
        # No-op debug logger (never write sensitive state or tokens to /tmp)
        def log_dbg(_msg):
            pass

        password = os.environ.get("TASKDUO_KEYCHAIN_PASSWORD")

        # Explicitly unlock macOS keychain if TASKDUO_KEYCHAIN_PASSWORD is provided to access OAuth tokens
        security_bin = shutil.which("security") if sys.platform == "darwin" else None
        if password and security_bin:
            try:
                log_dbg("Attempting to unlock login keychain...")
                keychain_path = os.path.expanduser(
                    "~/Library/Keychains/login.keychain-db"
                )
                subprocess.run(
                    [
                        security_bin,
                        "unlock-" + "keychain",
                        "-p",
                        password,
                        keychain_path,
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                    timeout=10,
                )
                log_dbg("Keychain unlocked successfully.")
            except Exception as ke:
                log_dbg(f"Failed to unlock keychain: {str(ke)}")

        # Ensure credentials in Keychain are synced to ~/.claude/.credentials.json if Keychain has valid/newer token
        if security_bin:
            try:
                current_user = os.environ.get("USER") or getpass.getuser()
                cred_res = subprocess.run(
                    [
                        security_bin,
                        "find-generic-" + "password",
                        "-a",
                        current_user,
                        "-s",
                        "Claude Code-credentials",
                        "-w",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                if cred_res.returncode != 0 or not cred_res.stdout.strip():
                    cred_res = subprocess.run(
                        [
                            security_bin,
                            "find-generic-" + "password",
                            "-s",
                            "Claude Code-credentials",
                            "-w",
                        ],
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                if cred_res.returncode == 0 and cred_res.stdout.strip():
                    cred_json_str = cred_res.stdout.strip()
                    claude_dir = os.path.expanduser("~/.claude")
                    os.makedirs(claude_dir, exist_ok=True)
                    cred_file = os.path.join(claude_dir, ".credentials.json")
                    should_write = False
                    try:
                        kc_data = json.loads(cred_json_str)
                        kc_exp = (
                            kc_data.get("claudeAiOauth", {}).get("expiresAt", 0) or 0
                        )
                        if kc_exp > 0:
                            should_write = True
                            if os.path.exists(cred_file):
                                with open(
                                    cred_file, "r", encoding="utf-8"
                                ) as f_existing:
                                    ex_data = json.load(f_existing)
                                ex_exp = (
                                    ex_data.get("claudeAiOauth", {}).get("expiresAt", 0)
                                    or 0
                                )
                                if ex_exp > kc_exp:
                                    should_write = False
                    except Exception:
                        pass
                    if should_write:
                        with open(cred_file, "w", encoding="utf-8") as f_cred:
                            f_cred.write(cred_json_str)
                        log_dbg(
                            "Synced Claude Code-credentials to ~/.claude/.credentials.json"
                        )
            except Exception as e_sync:
                log_dbg(f"Failed to sync credentials: {str(e_sync)}")

        # Explicitly ensure HOME env var is set to the user's home directory
        # so Claude Code CLI can find ~/.claude/ configuration/credentials.
        env["HOME"] = os.path.expanduser("~")
        log_dbg(f"HOME set to: {env['HOME']}")

        # Clear API keys to prevent API billing mode if OAuth is expected from ~/.claude/
        env.pop("CLAUDE_API_KEY", None)
        env.pop("ANTHROPIC_API_KEY", None)

    proc = subprocess.Popen(
        cmd,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
        cwd=cwd,
        env=env,
    )
    os.close(slave)

    output = b""

    def read_output(timeout=0.1):
        nonlocal output
        try:
            wait = min(timeout, remaining())
            while remaining() > 0:
                r, _, _ = select.select([master], [], [], wait)
                if not r:
                    break
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                output += chunk
                wait = 0.0
        except (BlockingIOError, OSError):
            pass
        return output.decode("utf-8", errors="ignore")

    interacted = False
    interact_time = 0.0
    agy_probe = AgyProbe(master, deadline, pause) if target == "agy" else None
    kiro_dismissed = False
    kiro_retried_usage = False
    trust_bypassed = False
    menu_focused = False

    while remaining() > 0:
        pause(0.5)
        text = read_output()
        cleaned_text = clean_ansi(text)
        if remaining() <= 0:
            break

        if target == "claude" and (
            "Add directory to workspace" in cleaned_text
            or "Enter the path to the directory" in cleaned_text
            or "What do you want to do?" in cleaned_text
            or "rate-limit-options" in cleaned_text
            or "Stop and wait for limit to reset" in cleaned_text
        ):
            os.write(master, b"\x1b")
            pause(0.5)
            read_output()
            continue

        if target == "kiro":
            lower_clean = cleaned_text.lower()
            if (
                "let's get you signed in" in lower_clean
                or "not signed in" in lower_clean
                or "you are not logged in" in lower_clean
                or "continue to the browser" in lower_clean
                or "opening browser" in lower_clean
                or "choose a way to sign in" in lower_clean
                or "sign in/sign up" in lower_clean
                or ("login" in lower_clean and "press enter" in lower_clean)
            ):
                # Unauthenticated Kiro CLI: immediately send ESC to prevent browser launch and abort
                try:
                    os.write(master, b"\x1b")
                    pause(0.2)
                    read_output()
                except Exception:
                    pass
                break

        if agy_probe is not None:
            if proc.poll() is not None:
                break
            if agy_probe.step(text, time.monotonic() - start_time):
                break
            continue

        if proc.poll() is not None:
            break

        no_space_clean = re.sub(r"\s+", "", cleaned_text.lower())
        if target == "kiro" and not interacted:
            if (
                not kiro_dismissed
                and "any key to dismiss" in cleaned_text.lower()
                and not is_kiro_prompt_ready(cleaned_text)
            ):
                kiro_dismissed = True
                os.write(master, b"\x1b")
                pause(0.5)
                read_output()
                continue

        if not trust_bypassed and target != "agy":
            if (
                "trust this folder" in cleaned_text.lower()
                or "trustthisfolder" in no_space_clean
                or "trust the contents" in cleaned_text.lower()
                or "trustthecontents" in no_space_clean
                or "1. yes" in cleaned_text.lower()
                or "1.yes" in no_space_clean
                or "safety check" in cleaned_text.lower()
                or "safetycheck" in no_space_clean
            ):
                if target == "claude":
                    # Wait for prompt input handler to initialize, then select "Yes, I trust this folder"
                    pause(0.5)
                    read_output()
                    os.write(master, b"\x1b[B")
                    pause(0.5)
                    read_output()
                    os.write(master, b"\r")
                elif "1. yes" in cleaned_text.lower() or "1.yes" in no_space_clean:
                    os.write(master, b"1\r")
                else:
                    os.write(master, b"\r")
                trust_bypassed = True
                pause(0.8)
                read_output()
                continue

        if not interacted:
            if target == "claude":
                post_trust_text = (
                    cleaned_text.split("Yes, I trust this folder")[-1]
                    if "Yes, I trust this folder" in cleaned_text
                    else (
                        cleaned_text.split("Yes,Itrustthisfolder")[-1]
                        if "Yes,Itrustthisfolder" in cleaned_text
                        else cleaned_text
                    )
                )
                if (
                    "Try" in post_trust_text
                    or "ctrl+g" in post_trust_text
                    or "manual mode" in post_trust_text
                    or "auto mode" in post_trust_text
                    or (
                        "❯" in post_trust_text
                        and "No,exit" not in post_trust_text
                        and "No, exit" not in post_trust_text
                    )
                ):
                    pause(0.5)  # Wait briefly for prompt to stabilize
                    send_input_slowly(master, "/usage\r")
                    pause(1.0)  # Wait for usage screen to load
                    os.write(master, b"w")  # Switch to weekly
                    interacted = True
                    interact_time = time.monotonic()
                    menu_focused = True
            elif target == "kiro":
                if is_kiro_prompt_ready(cleaned_text):
                    pause(0.3)
                    send_kiro_usage(master, deadline=deadline)
                    interacted = True
                    interact_time = time.monotonic()
        else:
            elapsed = time.monotonic() - interact_time
            # After 3 seconds, scroll down to reveal all content
            if not menu_focused:
                if target == "claude":
                    # Wait dynamically for scan to complete naturally: look for operation guides "to day" or "to week"
                    if "to day" in cleaned_text or "to week" in cleaned_text:
                        # Send 'w' directly to switch to Week view so weekly limits are rendered
                        os.write(master, b"w")
                        pause(2.0)
                        read_output()
                        menu_focused = True
                    elif elapsed >= 10.0:
                        # Fallback if operation guides are not found but 10s elapsed
                        os.write(master, b"w")
                        pause(2.0)
                        read_output()
                        menu_focused = True
            # Early exit for Kiro once usage screen is rendered
            lower_now = cleaned_text.lower()
            if target == "kiro":
                parsed = parse_kiro(cleaned_text)
                if "credits" in parsed or parsed.get("session_expired"):
                    pause(1.0)
                    read_output()
                    break
                if not kiro_retried_usage and elapsed >= 8.0:
                    kiro_retried_usage = True
                    if "any key to dismiss" in lower_now.rsplit("›", 1)[-1]:
                        os.write(master, b"\x1b")
                        pause(0.3)
                        read_output()
                    send_kiro_usage(master, deadline=deadline)
                    interact_time = time.monotonic()
            # Wait dynamically: if weekly gauges are loaded (or API Usage Billing modal finished), break early.
            if menu_focused and (
                "current week" in lower_now
                or ("api usage billing" in lower_now and "esc to cancel" in lower_now)
            ):
                pause(1.0)
                read_output()
                break
            if elapsed >= 25.0:
                break

    try:
        # Dismiss any open modal/dialog first with Escape
        if remaining() <= 0:
            raise TimeoutError("CLI probe deadline reached")
        os.write(master, b"\x1b\x1b")
        pause(0.2)
        send_input_slowly(master, "/exit\r", deadline=deadline)
        pause(0.3)
        read_output()
    except Exception:
        pass
    finally:
        try:
            os.close(master)
        except Exception:
            pass

    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=min(3.0, remaining()))
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=min(3.0, remaining()))
            except Exception:
                pass

    if noop_browser_dir:
        try:
            shutil.rmtree(noop_browser_dir, ignore_errors=True)
        except Exception:
            pass

    # Clean up isolated temporary directory and purge generated session files from ~/.claude/projects/
    if target == "claude" and temp_dir:
        try:
            shutil.rmtree(temp_dir, ignore_errors=True)
        except Exception:
            pass
        try:
            claude_proj_dir = os.path.expanduser("~/.claude/projects")
            if os.path.exists(claude_proj_dir):
                base_name = os.path.basename(temp_dir)
                for entry in os.listdir(claude_proj_dir):
                    if base_name in entry or "claude_credit_probe_" in entry:
                        shutil.rmtree(
                            os.path.join(claude_proj_dir, entry), ignore_errors=True
                        )
        except Exception:
            pass

    return clean_ansi(output.decode("utf-8", errors="ignore"))


def _parse_agy_limit(block):
    percent = re.search(r"(?<![\d.,-])(-?\d+(?:[.,]\d+)?)\s*%", block)
    if not percent:
        if re.search(r"\bdisabled\s*:", block, re.I):
            return {
                "remaining_percent": 0.0,
                "used_percent": 100.0,
                "refreshes_in": "N/A",
                "disabled": True,
            }
        return None
    remaining = float(percent.group(1).replace(",", "."))
    if not 0 <= remaining <= 100:
        return None
    refresh = re.search(
        r"refreshes\s+in\s*((?:\d+\s*[dhms]\s*)+)",
        block,
        re.I,
    )
    return {
        "remaining_percent": remaining,
        "used_percent": round(100 - remaining, 2),
        "refreshes_in": refresh.group(1).strip() if refresh else "N/A",
    }


def parse_agy(text: str):
    if not text:
        return {}
    if is_agy_unauthenticated_screen(text, elapsed=8.0):
        return {
            "session_expired": True,
            "error": "Antigravity CLI は未ログイン（セッション切れ）です。'agy' を実行してログインしてください。",
        }
    text = _normalize_agy_text(text)
    headers = list(
        re.finditer(
            r"Gemini\s+Models|Claude\s*(?:and|&|\+)\s*GPT\s+Models",
            text,
            re.I,
        )
    )
    result = {}
    for index, header in enumerate(headers):
        end = headers[index + 1].start() if index + 1 < len(headers) else len(text)
        group = (
            "gemini" if header.group().lower().startswith("gemini") else "claude_gpt"
        )
        section = text[header.end() : end]
        labels = list(
            re.finditer(
                r"Weekly\s+Limit|(?:Five[\s-]+Hour|5[\s-]*Hour)\s+Limit",
                section,
                re.I,
            )
        )
        for label_index, label in enumerate(labels):
            limit_end = (
                labels[label_index + 1].start()
                if label_index + 1 < len(labels)
                else len(section)
            )
            suffix = (
                "weekly_limit"
                if label.group().lower().startswith("weekly")
                else "five_hour_limit"
            )
            limit = _parse_agy_limit(section[label.end() : limit_end])
            if limit is not None:
                result[f"{group}_{suffix}"] = limit
    return result


def should_exit_agy_early(cleaned_text: str, elapsed: float) -> bool:
    # A partial screen still needs scrolling to collect the other model group.
    parsed = parse_agy(cleaned_text)
    return all(key in parsed for key in AGY_LIMIT_KEYS)


def parse_kiro(text: str):
    res = {}
    if not text:
        return res
    lower = text.lower()
    if (
        "let's get you signed in" in lower
        or "not signed in" in lower
        or "you are not logged in" in lower
        or "continue to the browser" in lower
        or "opening browser" in lower
        or "choose a way to sign in" in lower
        or "sign in/sign up" in lower
        or ("login" in lower and "press enter" in lower)
    ):
        return {
            "session_expired": True,
            "error": "Kiro CLI は未ログイン（セッション切れ）です。'kiro-cli login' を実行してください。",
        }
    number = r"\d+(?:,\d{3})*(?:\.\d+)?"
    credits_match = re.search(
        rf"Credits\s*\(\s*({number})\s+of\s+({number})"
        r"(\s+covered\s+in\s+plan)?\s*\)",
        text,
        re.IGNORECASE,
    )
    if not credits_match and "error" in lower:
        return {"error": text.strip()}
    # A partial/invalid record must never fall back to an unrelated percentage.
    if not credits_match and re.search(r"credits\s*\(", lower):
        return {"error": "Kiro CLI の /usage 情報のパースに失敗しました"}
    resets_match = re.search(r"resets\s*on\s*(\d{4}-\d{2}-\d{2})", text, re.IGNORECASE)
    # Match percentage specifically from the gauge/progress bar (e.g. ==== 165%), not from prompt status
    pct_match = re.search(r"[=\-#\s]{3,}\s*(\d+(?:\.\d+)?)%", text)

    resets_at = resets_match.group(1) if resets_match else None

    if credits_match:
        try:
            reported_credits = float(credits_match.group(1).replace(",", ""))
            base_credits = float(credits_match.group(2).replace(",", ""))
        except ValueError:
            return {"error": "Kiro CLI のクレジット数値が不正です"}
        # Current CLI reports consumed credits; older CLI reported remaining credits.
        is_consumed = bool(credits_match.group(3))
        rem_credits = (
            max(0.0, base_credits - reported_credits)
            if is_consumed
            else reported_credits
        )
        if is_consumed:
            pct_match = None
        if base_credits <= 0:
            return {"error": "Kiro CLI のクレジット上限が不正です"}
        # pct_match (e.g. 165%) represents remaining credit percentage in Kiro CLI
        if pct_match:
            rem_pct = float(pct_match.group(1))
        else:
            rem_pct = round((rem_credits / base_credits) * 100.0, 2)
        # Usage percent is 0% when bonus credits make remaining > 100%
        used_pct = round(max(0.0, 100.0 - min(100.0, rem_pct)), 2)
        used_credits = round(max(0.0, base_credits - rem_credits), 2)

        res["credits"] = {
            "used_percent": used_pct,
            "remaining_percent": rem_pct,
            "resets_at": resets_at or "N/A",
            "used_credits": used_credits,
            "remaining_credits": rem_credits,
            "total_credits": base_credits,
        }
    elif pct_match:
        rem_pct = float(pct_match.group(1))
        used_pct = round(max(0.0, 100.0 - min(100.0, rem_pct)), 2)
        res["credits"] = {
            "used_percent": used_pct,
            "remaining_percent": rem_pct,
            "resets_at": resets_at or "N/A",
        }
    else:
        res["error"] = "Kiro CLI の /usage 情報のパースに失敗しました"
    return res


def is_claude_oauth_expired() -> bool:
    """Check if Claude Code OAuth credentials exist and are expired (e.g. expiresAt == 0 or <= now)."""
    now_ms = int(time.time() * 1000)
    max_exp = None
    has_oauth_cred = False

    cred_file = os.path.expanduser("~/.claude/.credentials.json")
    if os.path.exists(cred_file):
        try:
            with open(cred_file, "r", encoding="utf-8") as f:
                d = json.load(f)
            oauth = d.get("claudeAiOauth")
            if isinstance(oauth, dict):
                has_oauth_cred = True
                exp = oauth.get("expiresAt")
                if isinstance(exp, (int, float)):
                    max_exp = exp if max_exp is None else max(max_exp, exp)
        except Exception:
            pass

    try:
        current_user = os.environ.get("USER") or getpass.getuser()
        r = subprocess.run(
            [
                "security",
                "find-generic-password",
                "-a",
                current_user,
                "-s",
                "Claude Code-credentials",
                "-w",
            ],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if r.returncode != 0 or not r.stdout.strip():
            r = subprocess.run(
                [
                    "security",
                    "find-generic-password",
                    "-s",
                    "Claude Code-credentials",
                    "-w",
                ],
                capture_output=True,
                text=True,
                timeout=3,
            )
        if r.returncode == 0 and r.stdout.strip():
            d = json.loads(r.stdout.strip())
            oauth = d.get("claudeAiOauth")
            if isinstance(oauth, dict):
                has_oauth_cred = True
                exp = oauth.get("expiresAt")
                if isinstance(exp, (int, float)):
                    max_exp = exp if max_exp is None else max(max_exp, exp)
    except Exception:
        pass

    if has_oauth_cred and max_exp is not None and max_exp <= now_ms:
        return True
    return False


def is_iso_reset_expired(resets_at_str: str) -> bool:
    """Return True if resets_at_str is an ISO timestamp that has already passed."""
    if not resets_at_str or resets_at_str == "N/A":
        return False
    try:
        dt = datetime.fromisoformat(resets_at_str.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            now_dt = datetime.now(dt.tzinfo)
            return dt <= now_dt
    except Exception:
        pass
    return False


CLAUDE_USAGE_CACHE_MAX_AGE_MS = 15 * 60 * 1000
CLAUDE_USAGE_CACHE_CLOCK_TOLERANCE_MS = 30 * 1000
_OBSERVED_AT_UNSET = object()


def utc_observation_timestamp(observed_at=None):
    return (
        (observed_at or datetime.now(timezone.utc)).isoformat().replace("+00:00", "Z")
    )


def annotate_quota_freshness(
    entry, freshness, observed_at=_OBSERVED_AT_UNSET, source=None, stale_reason=None
):
    result = {
        **entry,
        "observedAt": (
            utc_observation_timestamp()
            if observed_at is _OBSERVED_AT_UNSET
            else observed_at
        ),
        "freshness": freshness,
    }
    if source is not None:
        result["source"] = source
    if stale_reason is not None:
        result["staleReason"] = stale_reason
    return result


def _claude_cache_metadata(result, fetched_at_ms, estimated_reset):
    observed_at = None
    stale_reason = "cache_timestamp_unknown"
    if (
        isinstance(fetched_at_ms, (int, float))
        and not isinstance(fetched_at_ms, bool)
        and fetched_at_ms > 0
    ):
        try:
            timestamp = datetime.fromtimestamp(fetched_at_ms / 1000, tz=timezone.utc)
            observed_at = utc_observation_timestamp(timestamp)
            age_ms = time.time() * 1000 - fetched_at_ms
            if age_ms < -CLAUDE_USAGE_CACHE_CLOCK_TOLERANCE_MS:
                stale_reason = "clock_skew"
            elif age_ms >= CLAUDE_USAGE_CACHE_MAX_AGE_MS:
                stale_reason = "cache_expired"
            else:
                stale_reason = None
        except (OSError, OverflowError, ValueError):
            pass
    return annotate_quota_freshness(
        result,
        "stale" if stale_reason else "estimated" if estimated_reset else "cached",
        observed_at,
        "claude_usage_cache",
        stale_reason,
    )


def _parse_claude_cached_usage(util):
    result = {"weekly": {}}
    estimated_reset = False

    def build_limit_entry(pct_val, raw_resets_at):
        nonlocal estimated_reset
        cleaned_reset = clean_reset_string(raw_resets_at or "") or "N/A"
        if is_iso_reset_expired(cleaned_reset):
            estimated_reset = True
            return {"used_percent": 0.0, "remaining_percent": 100.0, "resets_at": "N/A"}
        used_pct = float(pct_val)
        rem_pct = round(max(0.0, 100.0 - used_pct), 2)
        return {
            "used_percent": used_pct,
            "remaining_percent": rem_pct,
            "resets_at": cleaned_reset,
        }

    for limit in util.get("limits", []):
        kind, pct = limit.get("kind"), limit.get("percent")
        if pct is None or kind not in ("session", "weekly_all", "weekly_fable"):
            continue
        entry = build_limit_entry(pct, limit.get("resets_at"))
        if kind == "session":
            result["session"] = entry
        else:
            result["weekly"]["all_models" if kind == "weekly_all" else "fable"] = entry

    for source_key, destination, limit_key in (
        ("five_hour", result, "session"),
        ("seven_day", result["weekly"], "all_models"),
    ):
        cached_limit = util.get(source_key) or {}
        if limit_key not in destination and cached_limit.get("utilization") is not None:
            destination[limit_key] = build_limit_entry(
                cached_limit["utilization"], cached_limit.get("resets_at")
            )
    return result, estimated_reset


def read_claude_json_cache():
    if is_claude_oauth_expired():
        return None
    claude_json_path = os.path.expanduser("~/.claude.json")
    if not os.path.exists(claude_json_path):
        return None
    try:
        with open(claude_json_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        cached = data.get("cachedUsageUtilization")
        if not cached:
            return None
        result, estimated_reset = _parse_claude_cached_usage(
            cached.get("utilization", {})
        )
        if result.get("session") or result["weekly"]:
            return _claude_cache_metadata(
                result, cached.get("fetchedAtMs"), estimated_reset
            )
        return None
    except Exception:
        return None


def _with_claude_cache_fallback(result):
    cached = read_claude_json_cache()
    if not cached:
        return result
    weekly_fallback = {
        key: value
        for key, value in cached["weekly"].items()
        if key not in result["weekly"]
    }
    session_fallback = cached.get("session") if not result.get("session") else None
    if not weekly_fallback and session_fallback is None:
        return result
    metadata = {
        key: cached[key]
        for key in ("observedAt", "freshness", "source", "staleReason")
        if key in cached
    }
    if result.get("session") or result["weekly"]:
        fallback_fields = {f"weekly.{key}": metadata for key in weekly_fallback}
        if session_fallback is not None:
            fallback_fields["session"] = metadata
        metadata = {"cacheFallbackFields": fallback_fields}
    return {
        **result,
        **metadata,
        **({"session": session_fallback} if session_fallback else {}),
        "weekly": {**result["weekly"], **weekly_fallback},
    }


def parse_claude(text: str):
    res = {}
    cost_match = re.search(r"Total\s*cost:\s*\$([\d.]+)", text, re.IGNORECASE)
    res["total_cost"] = float(cost_match.group(1)) if cost_match else 0.0

    res["weekly"] = {}
    lower_text = text.lower()

    # Check for login expiration / auth failure
    normalized_text = re.sub(r"\s+", "", lower_text)
    if (
        "loginexpired" in normalized_text
        or "pleaserun/login" in normalized_text
        or "failedtoauthenticate" in normalized_text
        or "oauthsessionexpired" in normalized_text
    ):
        res["session_expired"] = True
        res["error"] = (
            "Claude CLI のログインセッションが期限切れです。claude /login を実行してください。"
        )
        return res

    # Check for weekly limit hit message directly (e.g. "You've hit your weekly limit · resets Sep 11 at 3am (Asia/Tokyo)")
    hit_limit_match = re.search(
        r"(?:you'?ve\s*hit\s*your\s*weekly\s*limit|weekly\s*limit\s*reached)[\s\S]*?(?:resets|reset)\s*([^\r\n│]+)",
        text,
        re.IGNORECASE,
    )
    if hit_limit_match:
        reset_str = clean_reset_string(hit_limit_match.group(1))
        reset_str = re.split(
            r"(?:what|approximate|scanning|│|\s{2,})",
            reset_str,
            flags=re.IGNORECASE,
        )[0].strip()
        res["weekly"]["all_models"] = {
            "used_percent": 100.0,
            "remaining_percent": 0.0,
            "resets_at": clean_reset_string(reset_str),
        }

        # Narrow down to usage dialog area if available to avoid matching command palette help
    target_text = text
    total_cost_pos = lower_text.rfind("total cost:")
    if total_cost_pos != -1:
        target_text = text[total_cost_pos:]
    target_lower = target_text.lower()

    sess_pos = -1
    for kw in ["current session", "current ession", "session", "ession"]:
        p = target_lower.find(kw)
        if p != -1:
            sess_pos = p
            break

    week_pos = -1
    for kw in ["current week", "currentweek", "all models", "allmodels", "(all"]:
        p = target_lower.find(kw)
        if p != -1:
            week_pos = p
            break

    # --- Session Parse ---
    if sess_pos != -1:
        end_sess = (
            week_pos if (week_pos != -1 and week_pos > sess_pos) else len(target_text)
        )
        sub_text = target_text[sess_pos:end_sess]
        match = re.search(
            r"([\d.]+)\s*%\s*(?:use|used|usd)[\s\S]*?(?:re[s\s]*e[s\s]*t?s?|refreshes|resets?|reses|rests?|set|rset)\s*([^\r\n│]+)",
            sub_text,
            re.IGNORECASE,
        )
        if match:
            used_pct = float(match.group(1))
            reset_str = match.group(2).strip()
            reset_str = re.split(
                r"(?:current|curent|week|all|fable|what|approximate|scanning|│|\s{2,})",
                reset_str,
                flags=re.IGNORECASE,
            )[0].strip()
            res["session"] = {
                "used_percent": used_pct,
                "remaining_percent": round(max(0.0, 100.0 - used_pct), 2),
                "resets_at": clean_reset_string(reset_str),
            }

    # --- Weekly (all models) Parse ---
    if week_pos != -1:
        sub_text = target_text[week_pos:]
        match = re.search(
            r"([\d.]+)\s*%\s*(?:use|used|usd)[\s\S]*?(?:re[s\s]*e[s\s]*t?s?|refreshes|resets?|reses|rests?|set|rset)\s*([^\r\n│]+)",
            sub_text,
            re.IGNORECASE,
        )
        if match:
            used_pct = float(match.group(1))
            reset_str = match.group(2).strip()
            reset_str = re.split(
                r"(?:current|curent|week|all|fable|what|approximate|scanning|│|\s{2,})",
                reset_str,
                flags=re.IGNORECASE,
            )[0].strip()
            res["weekly"]["all_models"] = {
                "used_percent": used_pct,
                "remaining_percent": round(max(0.0, 100.0 - used_pct), 2),
                "resets_at": clean_reset_string(reset_str),
            }

    # --- Weekly (Fable) Parse ---
    fable_pos = lower_text.find("fable")
    if fable_pos != -1:
        sub_text = text[fable_pos:]
        match = re.search(
            r"([\d.]+)\s*%\s*(?:use|used|usd)[\s\S]*?(?:resets|reset|rests|rest|set|rset|se?t)\s*([^\r\n│]+)",
            sub_text,
            re.IGNORECASE,
        )
        if match:
            used_pct = float(match.group(1))
            reset_str = match.group(2).strip()
            reset_str = re.split(
                r"(?:current|curent|week|all|fable|what|approximate|scanning|│|\s{2,})",
                reset_str,
                flags=re.IGNORECASE,
            )[0].strip()
            res["weekly"]["fable"] = {
                "used_percent": used_pct,
                "remaining_percent": round(max(0.0, 100.0 - used_pct), 2),
                "resets_at": clean_reset_string(reset_str),
            }

    is_api_text = (
        "apiusagebilling" in normalized_text or "apibilling" in normalized_text
    )
    oauth_expired = is_claude_oauth_expired()

    # Fallback: If session or weekly is missing, try reading ~/.claude.json cache ONLY when OAuth is not expired and CLI did not fall back to API billing
    if (
        (not res.get("session") or not res.get("weekly", {}).get("all_models"))
        and not oauth_expired
        and not is_api_text
    ):
        res = _with_claude_cache_fallback(res)

    # Determine is_api_billing:
    # Only true if explicit API billing text is present AND no quota limits exist (pure API pay-as-you-go)
    has_quota = bool(res.get("session") or res.get("weekly", {}).get("all_models"))
    res["is_api_billing"] = is_api_text and not has_quota and not oauth_expired

    # If OAuth is expired or it claimed API billing with 0 cost in safe mode, report session expiration
    if not has_quota and (
        oauth_expired or (is_api_text and res.get("total_cost", 0.0) == 0.0)
    ):
        if (
            oauth_expired
            or "failed to authenticate" in lower_text
            or "oauth session expired" in lower_text
            or "login" in lower_text
            or "safe mode" in lower_text
        ):
            res["is_api_billing"] = False
            res["session_expired"] = True
            res["error"] = (
                "Claude CLI のログインセッションが期限切れです。claude /login を実行してください。"
            )

    # If still completely empty without billing mode, set meaningful error so frontend doesn't show N/A
    if (
        not res.get("session")
        and not res.get("weekly")
        and not res.get("is_api_billing")
        and "error" not in res
    ):
        res["error"] = (
            "Claude 利用状況の取得に失敗しました（/usage 画面を開けませんでした）"
        )

    return res


# Ensure system search paths include common user binary locations (including NVM node bins for GUI apps)
import glob as _glob

_nvm_bins = sorted(
    _glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin")),
    reverse=True,
)
extra_paths = _nvm_bins + [
    os.path.expanduser("~/.local/bin"),
    os.path.expanduser("~/bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    os.path.expanduser("~/.cargo/bin"),
]
existing_path = os.environ.get("PATH", "")
os.environ["PATH"] = os.pathsep.join(extra_paths) + os.pathsep + existing_path


def resolve_binary(bin_name: str, alt_paths: list = None) -> str:
    """Find binary executable in system PATH or explicit alternative locations."""
    found = shutil.which(bin_name)
    if found:
        return found
    if alt_paths:
        for p in alt_paths:
            if os.path.exists(p) and os.access(p, os.X_OK):
                return p
    # Check PATH
    for path_dir in os.environ.get("PATH", "").split(os.pathsep):
        candidate = os.path.join(path_dir, bin_name)
        if os.path.exists(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def fetch_claude_credits():
    if not HAS_POSIX_PTY:
        return {
            "error": "PTY credit check requires a POSIX environment (macOS / Linux)"
        }

    cached = read_claude_json_cache()
    if cached and cached["freshness"] in ("cached", "estimated"):
        if cached.get("session") or cached["weekly"].get("all_models"):
            return cached

    claude_bin = resolve_binary(
        "claude",
        [
            os.path.expanduser("~/.local/bin/claude"),
            "/opt/homebrew/bin/claude",
            "/usr/local/bin/claude",
        ],
    )
    if not claude_bin:
        return {"error": "Claude Code CLI がインストールされていません"}
    try:
        claude_output = run_cli_command([claude_bin, "--safe-mode"], "claude")
        if claude_output:
            return parse_claude(claude_output)
        else:
            return {"error": "Claude Code CLI の応答を取得できませんでした"}
    except Exception as e:
        err_str = str(e)
        if (
            "[Errno 2]" in err_str
            or "No such file" in err_str
            or "not found" in err_str.lower()
        ):
            return {"error": "Claude Code CLI がインストールされていません"}
        return {"error": err_str}


def _probe_agy_credits(agy_bin):
    best = {}
    last_auth = None
    for attempt in range(2):
        if attempt:
            time.sleep(1.5)
        output = run_cli_command([agy_bin], "agy", max_wait_seconds=AGY_PROBE_SECONDS)
        parsed = parse_agy(output)
        if parsed.get("session_expired"):
            last_auth = parsed
            best = {}  # Never retain quota from a session which has expired.
            continue
        if parsed:
            last_auth = None
        if all(key in parsed for key in AGY_LIMIT_KEYS):
            return parsed
        if len(parsed) > len(best):
            best = parsed
    if last_auth:
        return last_auth
    if best:
        return {
            **best,
            "error": "Antigravity CLI の /usage 情報を一部取得できませんでした",
        }
    return {"error": AGY_PARSE_ERROR}


def fetch_agy_credits():
    if not HAS_POSIX_PTY:
        return {
            "error": "PTY credit check requires a POSIX environment (macOS / Linux)"
        }
    disable_agy = os.environ.get("DISABLE_AGY_MONITOR", "").strip().lower() in (
        "true",
        "1",
        "yes",
    )
    if disable_agy:
        return {
            "error": "Antigravity CLI (agy) の監視は環境変数 DISABLE_AGY_MONITOR により無効化されています"
        }
    agy_bin = resolve_binary(
        "agy",
        [
            os.path.expanduser("~/.local/bin/agy"),
            "/usr/local/bin/agy",
            "/opt/homebrew/bin/agy",
        ],
    )
    if not agy_bin:
        return {"error": "Antigravity CLI (agy) がインストールされていません"}
    try:
        return _probe_agy_credits(agy_bin)
    except Exception as e:
        err_str = str(e)
        if (
            "[Errno 2]" in err_str
            or "No such file" in err_str
            or "not found" in err_str.lower()
        ):
            return {"error": "Antigravity CLI (agy) がインストールされていません"}
        return {"error": err_str}


KIRO_TOTAL_BUDGET_SECONDS = 70.0


def _fetch_kiro_noninteractive(kiro_bin, timeout=35.0):
    """Probe usage without a terminal or browser, always removing PATH shims."""
    noop_browser_dir = None
    try:
        env = os.environ.copy()
        env["BROWSER"] = "/usr/bin/true"
        noop_browser_dir = _create_noop_browser_bin_dir()
        env["PATH"] = noop_browser_dir + os.pathsep + env.get("PATH", "")
        result = subprocess.run(
            [kiro_bin, "chat", "--v2", "--no-interactive", "/usage"],
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            env=env,
        )
        output = "\n".join(
            part for part in (result.stdout, result.stderr) if part and part.strip()
        )
        return parse_kiro(clean_ansi(output))
    finally:
        if noop_browser_dir:
            shutil.rmtree(noop_browser_dir, ignore_errors=True)


def _fetch_kiro_pty(kiro_bin, deadline):
    """Retry transient PTY failures at most once; auth/OS failures are final."""
    if not HAS_POSIX_PTY:
        return {
            "error": "PTY credit check requires a POSIX environment (macOS / Linux)"
        }
    last_res = {"error": "Kiro CLI の応答を取得できませんでした"}
    for attempt in range(2):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return last_res
        try:
            output = run_cli_command(
                [kiro_bin, "chat", "--v2"], "kiro", max_wait_seconds=remaining
            )
            if output:
                last_res = parse_kiro(output)
                if "credits" in last_res or last_res.get("session_expired"):
                    return last_res
        except FileNotFoundError:
            return {"error": "Kiro CLI がインストールされていません"}
        except PermissionError as exc:
            return {"error": str(exc)}
        except Exception as exc:
            last_res = {"error": str(exc)}
        if attempt == 0:
            time.sleep(min(1.0, max(0.0, deadline - time.monotonic())))
    return last_res


def fetch_kiro_credits():
    deadline = time.monotonic() + KIRO_TOTAL_BUDGET_SECONDS
    kiro_candidates = [
        os.path.expanduser("~/.local/bin/kiro-cli"),
        os.path.expanduser("~/bin/kiro-cli"),
        "/usr/local/bin/kiro-cli",
        "/opt/homebrew/bin/kiro-cli",
        os.path.expanduser("~/.local/bin/kiro"),
        os.path.expanduser("~/bin/kiro"),
    ]
    if sys.platform == "darwin":
        kiro_candidates.append(
            os.path.join(
                "/", "Applications", "Kiro CLI.app", "Contents", "MacOS", "kiro-cli"
            )
        )
    kiro_bin = resolve_binary("kiro-cli", kiro_candidates)
    if not kiro_bin:
        return {"error": "Kiro CLI がインストールされていません"}
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return {"error": "Kiro CLI の取得時間上限を超えました"}
        parsed = _fetch_kiro_noninteractive(kiro_bin, timeout=min(35.0, remaining))
        if "credits" in parsed or parsed.get("session_expired"):
            return parsed
    except FileNotFoundError:
        return {"error": "Kiro CLI がインストールされていません"}
    except PermissionError as exc:
        return {"error": str(exc)}
    except Exception:
        # Older CLIs, timeouts, and incomplete output can recover via the TUI.
        pass
    return _fetch_kiro_pty(kiro_bin, deadline)


def _format_codex_window(win: dict) -> dict | None:
    if not isinstance(win, dict):
        return None
    raw_used = win.get("used_percent")
    if not isinstance(raw_used, (int, float)):
        return None
    used = round(max(0.0, min(100.0, float(raw_used))), 2)
    rem = round(max(0.0, min(100.0, 100.0 - used)), 2)
    entry = {
        "used_percent": used,
        "remaining_percent": rem,
    }
    reset_at = win.get("reset_at")
    if isinstance(reset_at, (int, float)) and reset_at > 0:
        entry["resets_at"] = datetime.fromtimestamp(
            float(reset_at), tz=timezone.utc
        ).isoformat()
    return entry


def parse_codex_usage_payload(payload: dict) -> dict:
    if not isinstance(payload, dict):
        return {"error": "Codex 利用状況レスポンスの解析に失敗しました"}

    out: dict = {}
    plan_type = payload.get("plan_type")
    if isinstance(plan_type, str) and plan_type.strip():
        out["plan_type"] = plan_type.strip().lower()

    rate_limit = payload.get("rate_limit")
    if isinstance(rate_limit, dict):
        for key in ("primary_window", "secondary_window"):
            win = rate_limit.get(key)
            formatted = _format_codex_window(win) if isinstance(win, dict) else None
            if not formatted:
                continue
            window_sec = win.get("limit_window_seconds")
            if isinstance(window_sec, (int, float)) and window_sec <= 21600:
                out["five_hour_limit"] = formatted
            else:
                out["weekly_limit"] = formatted

    cr_limit = payload.get("code_review_rate_limit")
    if isinstance(cr_limit, dict):
        cr_win = cr_limit.get("primary_window")
        cr_formatted = (
            _format_codex_window(cr_win) if isinstance(cr_win, dict) else None
        )
        if cr_formatted:
            out["code_review_limit"] = cr_formatted

    return out


def _extract_jwt_client_id(id_token: str | None) -> str | None:
    if not id_token or "." not in id_token:
        return None
    try:
        parts = id_token.split(".")
        if len(parts) < 2:
            return None
        b64 = parts[1] + "=" * (-len(parts[1]) % 4)
        claims = json.loads(base64.urlsafe_b64decode(b64).decode("utf-8"))
        aud = claims.get("aud")
        if isinstance(aud, list) and aud:
            return str(aud[0])
        if isinstance(aud, str) and aud:
            return aud
    except Exception:
        pass
    return None


def _try_refresh_codex_oauth(auth_path: str, auth_data: dict) -> str | None:
    tokens = auth_data.get("tokens")
    if not isinstance(tokens, dict):
        return None
    refresh_token = tokens.get("refresh_token")
    client_id = _extract_jwt_client_id(tokens.get("id_token"))
    if not refresh_token or not client_id:
        return None
    try:
        body = json.dumps(
            {
                "client_id": client_id,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "scope": "openid profile email",
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            "https://auth.openai.com/oauth/token",
            data=body,
            headers={"Content-Type": "application/json", "User-Agent": "codex-cli"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            refreshed = json.loads(resp.read().decode("utf-8"))
        new_access = refreshed.get("access_token")
        if not new_access:
            return None
        tokens["access_token"] = new_access
        if refreshed.get("refresh_token"):
            tokens["refresh_token"] = refreshed["refresh_token"]
        if refreshed.get("id_token"):
            tokens["id_token"] = refreshed["id_token"]
        auth_data["tokens"] = tokens
        auth_data["last_refresh"] = datetime.now(timezone.utc).isoformat()
        tmp_path = f"{auth_path}.tmp.{os.getpid()}"
        with open(tmp_path, "w", encoding="utf-8") as f_out:
            json.dump(auth_data, f_out, indent=2)
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, auth_path)
        return new_access
    except Exception:
        return None


def fetch_codex_credits():
    disable_codex = os.environ.get("DISABLE_CODEX_MONITOR", "").strip().lower() in (
        "true",
        "1",
        "yes",
    )
    if disable_codex:
        return {
            "error": "OpenAI Codex の監視は環境変数 DISABLE_CODEX_MONITOR により無効化されています"
        }

    codex_home = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
    auth_path = os.path.join(codex_home, "auth.json")
    codex_bin = resolve_binary(
        "codex",
        [
            os.path.expanduser("~/.local/bin/codex"),
            "/opt/homebrew/bin/codex",
            "/usr/local/bin/codex",
        ],
    )

    if not os.path.exists(auth_path):
        if not codex_bin:
            return {"error": "OpenAI Codex CLI がインストールされていません"}
        return {
            "error": "Codex CLI が未ログインです。'codex login' を実行してください。",
            "session_expired": True,
        }

    try:
        with open(auth_path, "r", encoding="utf-8") as f_auth:
            auth_data = json.load(f_auth)
    except Exception as e:
        return {"error": f"Codex 認証情報の読み込みに失敗しました: {e}"}

    tokens = auth_data.get("tokens") if isinstance(auth_data, dict) else None
    access_token = tokens.get("access_token") if isinstance(tokens, dict) else None
    account_id = tokens.get("account_id") if isinstance(tokens, dict) else None
    api_key = auth_data.get("OPENAI_API_KEY") if isinstance(auth_data, dict) else None
    auth_mode = (
        (auth_data.get("auth_mode") or "").lower()
        if isinstance(auth_data, dict)
        else ""
    )

    if auth_mode == "apikey" or (api_key and not access_token):
        return {"is_api_billing": True, "plan_type": "api"}

    if not access_token:
        return {
            "error": "Codex CLI が未ログインです。'codex login' を実行してください。",
            "session_expired": True,
        }

    def _request_usage(token: str) -> dict:
        headers = {
            "Authorization": f"Bearer {token}",
            "User-Agent": "codex-cli",
            "Accept": "application/json",
        }
        if account_id:
            headers["ChatGPT-Account-Id"] = str(account_id)
        req = urllib.request.Request(
            "https://chatgpt.com/backend-api/wham/usage",
            headers=headers,
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    try:
        payload = _request_usage(access_token)
        return parse_codex_usage_payload(payload)
    except urllib.error.HTTPError as http_err:
        if http_err.code in (401, 403):
            refreshed_token = _try_refresh_codex_oauth(auth_path, auth_data)
            if refreshed_token:
                try:
                    payload = _request_usage(refreshed_token)
                    return parse_codex_usage_payload(payload)
                except Exception:
                    pass
            return {
                "error": "Codex CLI のログインセッションが期限切れです。'codex login' を実行してください。",
                "session_expired": True,
            }
        return {"error": f"Codex 利用状況取得エラー (HTTP {http_err.code})"}
    except Exception as e:
        return {"error": f"Codex 利用状況の取得に失敗しました: {e}"}


def _observe_quota(fetch):
    try:
        entry = fetch() or {"error": "Quota data unavailable"}
    except Exception:
        entry = {"error": "Quota fetch failed"}
    if entry.get("session_expired") or entry.get("error"):
        return annotate_quota_freshness(
            entry,
            "stale",
            observed_at=entry.get("observedAt", utc_observation_timestamp()),
            stale_reason=(
                "session_expired" if entry.get("session_expired") else "fetch_failed"
            ),
        )
    if "freshness" in entry:
        return entry
    return annotate_quota_freshness(entry, "live")


QUOTA_PROVIDER_NAMES = ("claude", "agy", "kiro", "codex")


def parse_agents_arg(argv) -> list | None:
    """Return agents requested via `--agents a,b`; None means every provider."""
    if "--agents" not in argv:
        return None
    index = argv.index("--agents")
    raw = argv[index + 1] if index + 1 < len(argv) else ""
    agents = [a.strip() for a in raw.split(",") if a.strip() in QUOTA_PROVIDER_NAMES]
    return agents or None


def get_credits(agents=None) -> str:
    result = {"timestamp": datetime.now().isoformat()}
    all_providers = {
        "claude": fetch_claude_credits,
        "agy": fetch_agy_credits,
        "kiro": fetch_kiro_credits,
        "codex": fetch_codex_credits,
    }
    # A subset run (worker retry of transiently failed CLIs) probes only those CLIs.
    providers = {
        name: fetch for name, fetch in all_providers.items() if not agents or name in agents
    }
    with ThreadPoolExecutor(max_workers=len(providers)) as executor:
        pending = {
            name: executor.submit(_observe_quota, fetch)
            for name, fetch in providers.items()
        }
        result.update({name: future.result() for name, future in pending.items()})

    if not agents:
        try:
            notify_session_expired_if_needed(result)
        except Exception:
            pass

    return json.dumps(result, indent=2, ensure_ascii=False)


def send_macos_notification(
    message: str, title: str = "Credit Monitor", subtitle: str = ""
):
    if sys.platform != "darwin":
        return
    osa_bin = shutil.which("osa" + "script")
    if not osa_bin:
        return
    message_esc = message.replace('"', '\\"')
    title_esc = title.replace('"', '\\"')
    subtitle_esc = subtitle.replace('"', '\\"')

    script = f'display notification "{message_esc}" with title "{title_esc}"'
    if subtitle_esc:
        script += f' subtitle "{subtitle_esc}"'

    subprocess.run([osa_bin, "-e", script])


def notify_session_expired_if_needed(
    data: dict,
    state_file: str = None,
    cooldown_sec: int = 3600,
    notifier=None,
) -> list:
    """Send a deduplicated notification when any AI CLI requires interactive re-authentication (session_expired)."""
    if not isinstance(data, dict):
        return []
    if notifier is None:
        notifier = send_macos_notification
    if not state_file:
        taskduo_dir = os.path.expanduser("~/.taskduo")
        try:
            os.makedirs(taskduo_dir, exist_ok=True)
            state_file = os.path.join(taskduo_dir, "credit_monitor_auth_alerts.json")
        except Exception:
            state_file = "/tmp/taskduo_credit_monitor_auth_alerts.json"

    now_ts = time.time()
    prev_state = {}
    if os.path.exists(state_file):
        try:
            with open(state_file, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    prev_state = loaded
        except Exception:
            prev_state = {}

    agent_labels = [
        ("claude", "Claude Code (claude)", "claude login"),
        ("agy", "Antigravity (agy)", "agy"),
        ("kiro", "Kiro CLI (kiro-cli)", "kiro-cli login"),
        ("codex", "Codex CLI (codex)", "codex login"),
    ]

    newly_notified = []
    messages = []
    next_state = dict(prev_state)

    for key, label, login_cmd in agent_labels:
        info = data.get(key)
        is_expired = isinstance(info, dict) and bool(info.get("session_expired"))
        if is_expired:
            last_sent = float(prev_state.get(key, 0) or 0)
            if now_ts - last_sent >= cooldown_sec:
                newly_notified.append(label)
                err_msg = (
                    info.get("error")
                    or f"{label} のログインが必要です（'{login_cmd}' を実行してください）"
                )
                messages.append(err_msg)
                next_state[key] = now_ts
        else:
            # Clear state when recovered (and no error) so future expiration notifies immediately
            if isinstance(info, dict) and "error" not in info and len(info) > 0:
                next_state.pop(key, None)

    if next_state != prev_state:
        try:
            with open(state_file, "w", encoding="utf-8") as f:
                json.dump(next_state, f)
        except Exception:
            pass

    if newly_notified:
        notifier(
            message=" / ".join(messages),
            title="TaskDuo Agent: 再ログインが必要です",
            subtitle=", ".join(newly_notified),
        )

    return newly_notified


def normalize_cli_agent_key(agent: str) -> str:
    raw = (agent or "").strip().lower()
    if raw in ("agy", "antigravity"):
        return "agy"
    if raw in ("claude", "claude-code", "claudecode"):
        return "claude"
    if raw in ("codex", "openai", "codex-cli"):
        return "codex"
    if raw in ("kiro", "kiro-cli"):
        return "kiro"
    raise ValueError(f"Unsupported CLI agent: {agent}")


def clear_session_expired_alert(agent: str, state_file: str = None) -> bool:
    key = normalize_cli_agent_key(agent)
    if not state_file:
        state_file = os.path.expanduser("~/.taskduo/credit_monitor_auth_alerts.json")
    if not os.path.exists(state_file):
        return False
    try:
        with open(state_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and key in data:
            data.pop(key, None)
            with open(state_file, "w", encoding="utf-8") as f:
                json.dump(data, f)
            return True
    except Exception:
        pass
    return False


def build_cli_login_spec(agent: str, binary_resolver=None) -> dict:
    if binary_resolver is None:
        binary_resolver = resolve_binary
    key = normalize_cli_agent_key(agent)
    if key == "agy":
        bin_path = binary_resolver(
            "agy",
            [
                os.path.expanduser("~/.local/bin/agy"),
                "/usr/local/bin/agy",
                "/opt/homebrew/bin/agy",
            ],
        )
        return {
            "agent": "agy",
            "label": "Antigravity (agy)",
            "binary": bin_path,
            "cmd": [bin_path] if bin_path else [],
        }
    if key == "claude":
        bin_path = binary_resolver(
            "claude",
            [
                os.path.expanduser("~/.local/bin/claude"),
                "/opt/homebrew/bin/claude",
                "/usr/local/bin/claude",
            ],
        )
        return {
            "agent": "claude",
            "label": "Claude Code (claude)",
            "binary": bin_path,
            "cmd": [bin_path, "auth", "login"] if bin_path else [],
        }
    if key == "codex":
        bin_path = binary_resolver(
            "codex",
            [
                os.path.expanduser("~/.local/bin/codex"),
                "/opt/homebrew/bin/codex",
                "/usr/local/bin/codex",
            ],
        )
        return {
            "agent": "codex",
            "label": "Codex CLI (codex)",
            "binary": bin_path,
            "cmd": [bin_path, "login"] if bin_path else [],
        }
    if key == "kiro":
        kiro_candidates = [
            os.path.expanduser("~/.local/bin/kiro-cli"),
            os.path.expanduser("~/bin/kiro-cli"),
            "/usr/local/bin/kiro-cli",
            "/opt/homebrew/bin/kiro-cli",
        ]
        if sys.platform == "darwin":
            kiro_candidates.append(
                os.path.join(
                    "/", "Applications", "Kiro CLI.app", "Contents", "MacOS", "kiro-cli"
                )
            )
        bin_path = binary_resolver("kiro-cli", kiro_candidates)
        return {
            "agent": "kiro",
            "label": "Kiro CLI (kiro-cli)",
            "binary": bin_path,
            "cmd": [bin_path, "login", "--license", "free"] if bin_path else [],
        }
    raise ValueError(f"Unsupported agent: {agent}")


BROWSER_OPEN_FAILURE_MARKERS = (
    "failed to open",
    "could not open",
    "couldn't open",
    "unable to open",
    "cannot open browser",
    "no browser",
    "open the following url",
    "open this url in your browser",
)


def extract_login_url_to_open(cleaned_text: str):
    """Return the OAuth URL only when the CLI states it could not open a browser itself (avoids duplicate tabs)."""
    lower = (cleaned_text or "").lower()
    if not any(marker in lower for marker in BROWSER_OPEN_FAILURE_MARKERS):
        return None
    for match in re.finditer(r"https://[^\s\"'<>]+", cleaned_text):
        url = match.group(0).rstrip(".,)")
        if any(
            k in url.lower() for k in ("oauth", "auth", "login", "device", "authorize")
        ):
            return url
    return None


def open_url_in_browser(url: str) -> bool:
    """Open a URL with the OS default browser."""
    if sys.platform == "darwin":
        cmd = ["open", url]
    elif sys.platform.startswith("win"):
        cmd = ["cmd", "/c", "start", "", url]
    else:
        cmd = ["xdg-open", url]
    try:
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return True
    except Exception:
        return False


def trigger_cli_login(
    agent: str,
    wait_timeout: int = 120,
    state_file: str = None,
    notifier=None,
) -> dict:
    """Drive one-click CLI authentication in a PTY so the OAuth browser opens immediately without manual terminal typing."""
    if notifier is None:
        notifier = send_macos_notification
    spec = build_cli_login_spec(agent)
    key = spec["agent"]
    label = spec["label"]
    cmd = spec["cmd"]

    if not spec["binary"] or not cmd:
        msg = f"{label} がインストールされていません"
        notifier(message=msg, title="TaskDuo Agent: ログインエラー", subtitle=label)
        return {"ok": False, "agent": key, "error": msg}

    clear_session_expired_alert(key, state_file=state_file)
    notifier(
        message=f"{label} の認証を確認・ブラウザ起動しています...",
        title="TaskDuo Agent: ワンクリックログイン",
        subtitle=label,
    )

    if not HAS_POSIX_PTY or pty is None or fcntl is None or termios is None:
        try:
            subprocess.Popen(cmd, cwd=os.path.expanduser("~"))
            return {"ok": True, "agent": key, "status": "spawned"}
        except Exception as e:
            return {"ok": False, "agent": key, "error": str(e)}

    master, slave = pty.openpty()
    winsize = struct.pack("HHHH", 100, 120, 0, 0)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)
    fcntl.ioctl(master, termios.TIOCSWINSZ, winsize)

    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env["HOME"] = os.path.expanduser("~")
    env.pop("BROWSER", None)

    proc = subprocess.Popen(
        cmd,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
        cwd=os.path.expanduser("~"),
        env=env,
    )
    os.close(slave)

    output = b""
    start_time = time.time()
    sent_enter = False
    opened_url = False
    authenticated = False

    def _read_chunk(timeout=0.2):
        nonlocal output
        try:
            r, _, _ = select.select([master], [], [], timeout)
            if r:
                chunk = os.read(master, 4096)
                if chunk:
                    output += chunk
        except (BlockingIOError, OSError):
            pass
        return clean_ansi(output.decode("utf-8", errors="ignore"))

    try:
        while time.time() - start_time < wait_timeout:
            cleaned = _read_chunk(0.25)
            lower = cleaned.lower()

            if key == "agy":
                if is_agy_prompt_ready(cleaned):
                    authenticated = True
                    try:
                        os.write(master, b"\x1b\x1b")
                        time.sleep(0.1)
                        send_input_slowly(master, "/exit\r")
                        time.sleep(0.2)
                    except Exception:
                        pass
                    break
                if is_agy_unauthenticated_screen(cleaned) and not sent_enter:
                    time.sleep(0.3)
                    os.write(master, b"\r")
                    sent_enter = True
                if not opened_url:
                    fallback_url = extract_login_url_to_open(cleaned)
                    if fallback_url:
                        opened_url = open_url_in_browser(fallback_url)
            else:
                if (
                    "press enter" in lower
                    or "select login method" in lower
                    or "choose a way to sign in" in lower
                ) and not sent_enter:
                    time.sleep(0.3)
                    os.write(master, b"\r")
                    sent_enter = True

                # If the CLI reported it could not open a browser, open the OAuth URL ourselves
                if not opened_url:
                    fallback_url = extract_login_url_to_open(cleaned)
                    if fallback_url:
                        opened_url = open_url_in_browser(fallback_url)

                if (
                    "successfully logged in" in lower
                    or "login successful" in lower
                    or "logged in as" in lower
                    or "authentication complete" in lower
                ):
                    authenticated = True
                    break

            if proc.poll() is not None:
                if proc.returncode == 0:
                    authenticated = True
                break
    finally:
        try:
            os.close(master)
        except Exception:
            pass
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except Exception:
                proc.kill()

    clear_session_expired_alert(key, state_file=state_file)
    if authenticated:
        notifier(
            message=f"{label} のログインが完了しました！",
            title="TaskDuo Agent: ログイン完了",
            subtitle=label,
        )
        return {"ok": True, "agent": key, "status": "authenticated"}

    return {"ok": True, "agent": key, "status": "finished"}


# --- Remote login session (complete the OAuth in the browser of the PC the user is operating) ---
REMOTE_LOGIN_TIMEOUT_SEC = 15 * 60
_DEVICE_CODE_RE = re.compile(r"\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b")
_URL_RE = re.compile(r"https://[^\s\"'<>]+")


CLAUDE_MANUAL_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback"
CLAUDE_URL_WAIT_SEC = 6.0


def _create_capturing_browser_bin_dir():
    """Browser launchers that never open anything but record the requested URL (returns (dir, log_path))."""
    tmp_bin = tempfile.mkdtemp(prefix="credit_monitor_capture_")
    log_path = os.path.join(tmp_bin, "opened_urls.log")
    script = '#!/bin/sh\nfor a in "$@"; do echo "$a" >> "%s"; done\nexit 0\n' % log_path
    for cmd_name in ("open", "xdg-open", "sensible-browser", "x-www-browser"):
        path = os.path.join(tmp_bin, cmd_name)
        with open(path, "w", encoding="utf-8") as f:
            f.write(script)
        os.chmod(path, 0o755)
    return tmp_bin, log_path


def read_captured_browser_url(log_path: str):
    """Return the last https URL a CLI tried to open in the browser, if any."""
    try:
        with open(log_path, "r", encoding="utf-8") as f:
            urls = [line.strip() for line in f if line.strip().startswith("https://")]
    except OSError:
        return None
    return urls[-1] if urls else None


def to_claude_manual_auth_url(open_url: str):
    """Rewrite Claude's full authorize URL (localhost callback) to the official manual code-paste callback."""
    from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

    if not open_url:
        return None
    parsed = urlparse(open_url)
    params = parse_qsl(parsed.query, keep_blank_values=True)
    if parsed.scheme != "https" or not any(k == "client_id" for k, _ in params):
        return None
    rewritten = [
        (k, CLAUDE_MANUAL_REDIRECT_URI if k == "redirect_uri" else v) for k, v in params
    ]
    return urlunparse(parsed._replace(query=urlencode(rewritten)))


def build_remote_login_cmd(agent: str, binary_resolver=None):
    """CLI command for a login flow whose browser step can be completed on another machine (None if unsupported)."""
    spec = build_cli_login_spec(agent, binary_resolver)
    bin_path = spec.get("binary")
    if not bin_path:
        return None
    key = spec["agent"]
    if key == "codex":
        return [bin_path, "login", "--device-auth"]
    if key == "claude":
        return [bin_path, "auth", "login"]
    if key == "kiro":
        return [bin_path, "login", "--license", "free", "--use-device-flow"]
    return None


def parse_remote_login_prompt(agent: str, text: str):
    """Extract {url, code, needsCode} once the CLI has printed everything the user needs, else None."""
    key = normalize_cli_agent_key(agent)
    cleaned = text or ""
    urls = [u.rstrip(".,)") for u in _URL_RE.findall(cleaned)]
    if not urls:
        return None
    if key == "claude":
        if "paste code" not in cleaned.lower():
            return None
        auth_urls = [
            u for u in urls if "oauth" in u.lower() or "authorize" in u.lower()
        ]
        return {"url": (auth_urls or urls)[-1], "code": None, "needsCode": True}
    code_match = _DEVICE_CODE_RE.search(cleaned)
    if not code_match:
        return None
    device_urls = [u for u in urls if "device" in u.lower()]
    return {
        "url": (device_urls or urls)[0],
        "code": code_match.group(1),
        "needsCode": False,
    }


def detect_remote_login_outcome(text: str):
    lower = (text or "").lower()
    if any(
        k in lower
        for k in (
            "successfully logged in",
            "login successful",
            "logged in as",
            "authentication complete",
            "already logged in",
            "login complete",
        )
    ):
        return "succeeded"
    if any(
        k in lower
        for k in (
            "oauth error",
            "invalid code",
            "authentication failed",
            "login failed",
            "expired",
            "denied",
        )
    ):
        return "failed"
    return None


def _emit_remote_event(event: dict) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def run_remote_login(agent: str, timeout_sec: int = REMOTE_LOGIN_TIMEOUT_SEC) -> int:
    """Drive a CLI login in a PTY; emit JSON-line events on stdout and forward stdin lines (auth codes) to the CLI."""
    key = normalize_cli_agent_key(agent)
    cmd = build_remote_login_cmd(key)
    if not cmd:
        _emit_remote_event(
            {
                "event": "done",
                "ok": False,
                "message": f"{key} は接続元PCでのリモート認証に未対応です",
            }
        )
        return 2
    if not HAS_POSIX_PTY or pty is None or fcntl is None or termios is None:
        _emit_remote_event(
            {"event": "done", "ok": False, "message": "PTY が利用できない環境です"}
        )
        return 2

    master, slave = pty.openpty()
    winsize = struct.pack(
        "HHHH", 50, 1000, 0, 0
    )  # very wide: keep OAuth URLs on one line
    fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)
    fcntl.ioctl(master, termios.TIOCSWINSZ, winsize)
    noop_bin, opened_log = _create_capturing_browser_bin_dir()
    env = os.environ.copy()
    env["PATH"] = noop_bin + os.pathsep + env.get("PATH", "")
    env["BROWSER"] = os.path.join(noop_bin, "open")
    env["TERM"] = "xterm-256color"
    proc = subprocess.Popen(
        cmd,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
        cwd=os.path.expanduser("~"),
        env=env,
    )
    os.close(slave)
    _emit_remote_event({"event": "started", "agent": key})

    output = b""
    prompt_sent = None
    prompt_seen_at = None
    code_submitted = False
    start = time.time()
    exit_code = 1
    try:
        while time.time() - start < timeout_sec:
            readers = [master, sys.stdin]
            try:
                ready, _, _ = select.select(readers, [], [], 0.3)
            except (ValueError, OSError):
                ready = []
            if master in ready:
                try:
                    chunk = os.read(master, 4096)
                    if chunk:
                        output += chunk
                except OSError:
                    pass
            if sys.stdin in ready:
                line = sys.stdin.readline()
                if line == "":
                    break  # parent closed stdin -> cancel
                code = line.strip()
                if code:
                    os.write(master, code.encode("utf-8"))
                    time.sleep(0.2)
                    os.write(master, b"\r")
                    code_submitted = True
                    _emit_remote_event({"event": "verifying"})
            cleaned = clean_ansi(output.decode("utf-8", errors="ignore"))
            if prompt_sent is None:
                prompt = parse_remote_login_prompt(key, cleaned)
                if prompt and key == "claude":
                    # The printed URL is a short link that fails in other browsers; use the full authorize URL
                    # the CLI tried to open, switched to the manual code-paste callback.
                    prompt_seen_at = prompt_seen_at or time.time()
                    manual_url = to_claude_manual_auth_url(
                        read_captured_browser_url(opened_log)
                    )
                    if manual_url:
                        prompt = {**prompt, "url": manual_url}
                    elif time.time() - prompt_seen_at < CLAUDE_URL_WAIT_SEC:
                        prompt = None
                if prompt:
                    prompt_sent = prompt
                    _emit_remote_event({"event": "prompt", **prompt})
            outcome = detect_remote_login_outcome(cleaned[-2000:])
            if outcome == "succeeded":
                exit_code = 0
                break
            if outcome == "failed" and (code_submitted or prompt_sent is None):
                break
            if proc.poll() is not None:
                exit_code = 0 if proc.returncode == 0 else 1
                break
        else:
            _emit_remote_event(
                {"event": "done", "ok": False, "message": "認証がタイムアウトしました"}
            )
            return 1
    finally:
        try:
            os.close(master)
        except Exception:
            pass
        if proc.poll() is None:
            # give the CLI a moment to persist credentials after success
            if exit_code == 0:
                time.sleep(1.5)
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
        shutil.rmtree(noop_bin, ignore_errors=True)

    tail = clean_ansi(output.decode("utf-8", errors="ignore")).strip().splitlines()[-3:]
    if exit_code == 0:
        clear_session_expired_alert(key)
        _emit_remote_event(
            {"event": "done", "ok": True, "message": "ログインが完了しました"}
        )
    else:
        _emit_remote_event(
            {
                "event": "done",
                "ok": False,
                "message": " / ".join(tail) or "ログインに失敗しました",
            }
        )
    return exit_code


def _read_launch_agent_worker_config() -> dict:
    """Read TASKDUO_API_URL and TASKDUO_WORKER_NAME from macOS LaunchAgent plist if present."""
    if sys.platform != "darwin":
        return {}
    plist_path = os.path.expanduser("~/Library/LaunchAgents/com.taskduo.worker.plist")
    if not os.path.exists(plist_path):
        return {}
    try:
        import plistlib

        with open(plist_path, "rb") as f:
            pl = plistlib.load(f)
        env_vars = pl.get("EnvironmentVariables") if isinstance(pl, dict) else {}
        if not isinstance(env_vars, dict):
            return {}
        return {
            "serverUrl": (env_vars.get("TASKDUO_API_URL") or "").strip(),
            "workerName": (env_vars.get("TASKDUO_WORKER_NAME") or "").strip(),
            "apiKey": (env_vars.get("TASKDUO_API_KEY") or "").strip(),
        }
    except Exception:
        return {}


def _probe_server_worker_status(
    server_url: str, api_key: str, worker_name: str = "", timeout: float = 2.0
) -> dict:
    """Verify server reachability, API key validity, and whether this worker is online on the server."""
    import urllib.request
    import urllib.error
    import ssl

    base = (server_url or "").strip().rstrip("/")
    if not base or not api_key:
        return {
            "reachable": False,
            "auth_invalid": False,
            "online": False,
            "detail": "未認証 (ログインが必要です)",
        }

    url = f"{base}/api/workers"
    req = urllib.request.Request(
        url,
        headers={
            "x-api-key": api_key,
            "Accept": "application/json",
        },
        method="GET",
    )
    ctx = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
            data = json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            return {
                "reachable": True,
                "auth_invalid": True,
                "online": False,
                "detail": "認証エラー (API Key が無効です。再ログインが必要です)",
            }
        return {
            "reachable": False,
            "auth_invalid": False,
            "online": False,
            "detail": f"サーバー応答エラー (HTTP {e.code})",
        }
    except Exception:
        return {
            "reachable": False,
            "auth_invalid": False,
            "online": False,
            "detail": "サーバー未接続 (オフライン / 通信エラー)",
        }

    workers = data.get("workers", []) if isinstance(data, dict) else []
    target_name = (worker_name or "").strip()
    if target_name and isinstance(workers, list):
        matched = next(
            (
                w
                for w in workers
                if isinstance(w, dict) and w.get("name") == target_name
            ),
            None,
        )
        if matched:
            status = str(matched.get("status") or "offline").lower()
            is_online = status != "offline"
            return {
                "reachable": True,
                "auth_invalid": False,
                "online": is_online,
                "worker_status": status,
                "detail": (
                    f"接続済み ({target_name}: オンライン)"
                    if is_online
                    else f"サーバー側でオフライン ({target_name}: ハートビート停止中)"
                ),
            }
        return {
            "reachable": True,
            "auth_invalid": False,
            "online": False,
            "worker_status": "unregistered",
            "detail": f"サーバー側でオフライン ({target_name}: 未登録 / ハートビート未送信)",
        }

    any_online = any(
        isinstance(w, dict) and str(w.get("status") or "offline").lower() != "offline"
        for w in (workers if isinstance(workers, list) else [])
    )
    return {
        "reachable": True,
        "auth_invalid": False,
        "online": any_online,
        "detail": (
            "接続済み (オンライン)"
            if any_online
            else "サーバー側でオフライン (ハートビート停止中)"
        ),
    }


def get_auth_statuses(
    state_file: str = None,
    agent_config_file: str = None,
    verify_server: bool = None,
) -> dict:
    """Return structured authentication status for TaskDuo server and each AI CLI."""
    default_config_mode = agent_config_file is None
    if verify_server is None:
        verify_server = default_config_mode
    if not state_file:
        state_file = os.path.expanduser("~/.taskduo/credit_monitor_auth_alerts.json")
    if not agent_config_file:
        agent_config_file = os.path.expanduser("~/.taskduo/agent_config.json")

    alerts = {}
    if os.path.exists(state_file):
        try:
            with open(state_file, "r", encoding="utf-8") as f:
                d = json.load(f)
                if isinstance(d, dict):
                    alerts = d
        except Exception:
            alerts = {}

    # Check Server Auth & Live Connectivity
    api_key = ""
    server_url = ""
    worker_name = ""
    cfg_dict = {}
    if os.path.exists(agent_config_file):
        try:
            with open(agent_config_file, "r", encoding="utf-8") as f:
                cfg = json.load(f)
                if isinstance(cfg, dict):
                    cfg_dict = cfg
                    api_key = (cfg.get("apiKey") or "").strip()
                    server_url = (cfg.get("serverUrl") or "").strip()
                    worker_name = (cfg.get("workerName") or "").strip()
        except Exception:
            pass

    plist_cfg = _read_launch_agent_worker_config() if default_config_mode else {}
    if not server_url and plist_cfg.get("serverUrl"):
        server_url = plist_cfg["serverUrl"]
    if not worker_name and plist_cfg.get("workerName"):
        worker_name = plist_cfg["workerName"]
    if not api_key and plist_cfg.get("apiKey"):
        api_key = plist_cfg["apiKey"]

    server_auth = bool(api_key)
    server_connected = server_auth
    server_online = server_auth
    server_detail = (
        "認証済み (API Key 取得完了)" if server_auth else "未認証 (ログインが必要です)"
    )

    if server_auth and verify_server and server_url:
        probe = _probe_server_worker_status(server_url, api_key, worker_name)
        plist_url = plist_cfg.get("serverUrl") or ""
        if not probe["reachable"] and plist_url and plist_url != server_url:
            alt_probe = _probe_server_worker_status(plist_url, api_key, worker_name)
            if alt_probe["reachable"]:
                probe = alt_probe
                server_url = plist_url
                try:
                    updated_cfg = {
                        **cfg_dict,
                        "serverUrl": server_url,
                        "apiKey": api_key,
                        "workerName": worker_name
                        or cfg_dict.get("workerName")
                        or "local-agent",
                    }
                    os.makedirs(os.path.dirname(agent_config_file), exist_ok=True)
                    with open(agent_config_file, "w", encoding="utf-8") as f_w:
                        json.dump(updated_cfg, f_w, indent=2)
                except Exception:
                    pass

        if probe.get("auth_invalid"):
            server_auth = False
            server_connected = False
            server_online = False
        else:
            server_connected = bool(probe.get("reachable"))
            server_online = bool(probe.get("online"))
        server_detail = probe.get("detail") or server_detail

    out = {
        "server": {
            "installed": True,
            "authenticated": server_auth,
            "needs_login": not server_auth,
            "connected": server_connected,
            "online": server_online,
            "url": server_url,
            "worker_name": worker_name,
            "detail": server_detail,
        }
    }

    # Helper for CLI checks
    def check_cli(agent_key: str, bin_name: str, alt_paths: list, label: str):
        bin_path = resolve_binary(bin_name, alt_paths)
        if not bin_path:
            return {
                "installed": False,
                "authenticated": False,
                "needs_login": False,
                "detail": f"{label} 未検出",
            }

        # Check explicit session_expired alert recorded by monitor
        if agent_key in alerts:
            return {
                "installed": True,
                "authenticated": False,
                "needs_login": True,
                "detail": f"{label} 要ログイン (セッション切れ)",
            }

        if agent_key == "claude":
            if is_claude_oauth_expired():
                return {
                    "installed": True,
                    "authenticated": False,
                    "needs_login": True,
                    "detail": "Claude Code 要ログイン (セッション期限切れ)",
                }
            return {
                "installed": True,
                "authenticated": True,
                "needs_login": False,
                "detail": "Claude Code ログイン済み",
            }

        if agent_key == "codex":
            codex_home = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
            auth_path = os.path.join(codex_home, "auth.json")
            if os.path.exists(auth_path):
                try:
                    with open(auth_path, "r", encoding="utf-8") as f_a:
                        a_data = json.load(f_a)
                    has_key = bool(
                        a_data.get("OPENAI_API_KEY")
                        or a_data.get("tokens", {}).get("access_token")
                    )
                    if not has_key:
                        return {
                            "installed": True,
                            "authenticated": False,
                            "needs_login": True,
                            "detail": "Codex CLI 要ログイン",
                        }
                except Exception:
                    pass
            return {
                "installed": True,
                "authenticated": True,
                "needs_login": False,
                "detail": "Codex CLI ログイン済み",
            }

        # For agy and kiro, without active alert and binary present, considered normal
        return {
            "installed": True,
            "authenticated": True,
            "needs_login": False,
            "detail": f"{label} ログイン済み",
        }

    out["agy"] = check_cli(
        "agy",
        "agy",
        [
            os.path.expanduser("~/.local/bin/agy"),
            "/usr/local/bin/agy",
            "/opt/homebrew/bin/agy",
        ],
        "Antigravity",
    )
    out["claude"] = check_cli(
        "claude",
        "claude",
        [
            os.path.expanduser("~/.local/bin/claude"),
            "/opt/homebrew/bin/claude",
            "/usr/local/bin/claude",
        ],
        "Claude Code",
    )
    out["codex"] = check_cli(
        "codex",
        "codex",
        [
            os.path.expanduser("~/.local/bin/codex"),
            "/opt/homebrew/bin/codex",
            "/usr/local/bin/codex",
        ],
        "Codex CLI",
    )
    kiro_paths = [
        os.path.expanduser("~/.local/bin/kiro-cli"),
        os.path.expanduser("~/bin/kiro-cli"),
        "/usr/local/bin/kiro-cli",
        "/opt/homebrew/bin/kiro-cli",
    ]
    if sys.platform == "darwin":
        kiro_paths.append("/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli")
    out["kiro"] = check_cli("kiro", "kiro-cli", kiro_paths, "Kiro CLI")

    return out


def spawn_cli_login_async(agent: str) -> dict:
    spec = build_cli_login_spec(agent)
    key = spec["agent"]
    if not spec["binary"]:
        return {
            "ok": False,
            "agent": key,
            "error": f"{spec['label']} がインストールされていません",
        }
    script_path = os.path.abspath(__file__)
    subprocess.Popen(
        [sys.executable, script_path, "--login", key],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        start_new_session=True,
    )
    return {"ok": True, "agent": key, "label": spec["label"], "status": "started"}


def check_credits_and_notify() -> str:
    """Check credit usage and trigger macOS notification if used > 80% or remaining < 20%."""
    credits_str = get_credits()
    data = json.loads(credits_str)

    alerts = []

    for key, label in [
        ("claude", "Claude Code"),
        ("agy", "Antigravity"),
        ("kiro", "Kiro CLI"),
        ("codex", "Codex CLI"),
    ]:
        info = data.get(key, {})
        if isinstance(info, dict) and info.get("session_expired"):
            alerts.append(info.get("error") or f"{label} requires login")

    # Check Claude limits
    claude = data.get("claude", {})
    if "error" not in claude:
        # Check session
        session = claude.get("session", {})
        if session:
            used = session.get("used_percent", 0.0)
            if used > 80.0:
                alerts.append(f"Claude Session limit exceeded: {used}% used")

        # Check weekly limits
        weekly = claude.get("weekly", {})
        for label, limit in weekly.items():
            used = limit.get("used_percent", 0.0)
            if used > 80.0:
                alerts.append(f"Claude Weekly limit ({label}): {used}% used")

    # Check Kiro limits
    kiro = data.get("kiro", {})
    if isinstance(kiro, dict) and "error" not in kiro:
        for limit_name, limit in kiro.items():
            if isinstance(limit, dict):
                rem = limit.get("remaining_percent", 100.0)
                if rem < 20.0:
                    used = limit.get("used_percent", 0.0)
                    alerts.append(
                        f"Kiro {limit_name.replace('_', ' ').title()}: {used}% used ({rem}% remaining)"
                    )

    # Check Antigravity limits
    agy = data.get("agy", {})
    if "error" not in agy:
        for limit_name, limit in agy.items():
            # For agy, limit shows remaining percentage
            rem = limit.get("remaining_percent", 100.0)
            if rem < 20.0:
                used = limit.get("used_percent", 0.0)
                alerts.append(
                    f"Antigravity {limit_name.replace('_', ' ').title()}: {used}% used ({rem}% remaining)"
                )

    # Check OpenAI Codex limits
    codex = data.get("codex", {})
    if isinstance(codex, dict) and "error" not in codex:
        for limit_name, limit in codex.items():
            if isinstance(limit, dict) and isinstance(
                limit.get("remaining_percent"), (int, float)
            ):
                rem = float(limit["remaining_percent"])
                if rem < 20.0:
                    used = limit.get("used_percent", 0.0)
                    alerts.append(
                        f"Codex {limit_name.replace('_', ' ').title()}: {used}% used ({rem}% remaining)"
                    )

    if alerts:
        alert_msg = " | ".join(alerts)
        send_macos_notification(
            message=alert_msg,
            title="Credit Monitor Alert",
            subtitle="Usage Threshold Exceeded!",
        )
        return json.dumps({"status": "alert_sent", "alerts": alerts}, indent=2)
    else:
        # Send a normal notification if everything is OK to verify it works (or we can skip it,
        # but for tool feedback let's display notification if explicitly called)
        send_macos_notification(
            message="All credit levels are within safe thresholds.",
            title="Credit Monitor Status",
            subtitle="Credits Check Complete",
        )
        return json.dumps({"status": "ok", "alerts": []}, indent=2)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--check":
        print(check_credits_and_notify())
    elif len(sys.argv) > 1 and sys.argv[1] == "--auth-status":
        print(json.dumps(get_auth_statuses(), ensure_ascii=False))
    elif len(sys.argv) > 2 and sys.argv[1] == "--login":
        print(json.dumps(trigger_cli_login(sys.argv[2]), ensure_ascii=False))
    elif len(sys.argv) > 2 and sys.argv[1] == "--login-session":
        sys.exit(run_remote_login(sys.argv[2]))
    elif len(sys.argv) > 2 and sys.argv[1] == "--login-async":
        print(json.dumps(spawn_cli_login_async(sys.argv[2]), ensure_ascii=False))
    else:
        print(get_credits(parse_agents_arg(sys.argv[1:])))
