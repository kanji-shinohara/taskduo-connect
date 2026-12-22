import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("Antigravity keeps probing until it collects all four limits", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import runpy, sys
module = runpy.run_path(sys.argv[1])
should_exit = module['should_exit_agy_early']
two = 'Gemini Models\\nWeekly Limit [====] 80%\\nFive Hour Limit [====] 90%'
four = two + '\\nClaude and GPT Models\\nWeekly Limit [====] 70%\\nFive Hour Limit [====] 60%'
assert should_exit(four, 0.0) is True
assert should_exit(two, 7.99) is False
assert should_exit(two, 8.0) is False
assert should_exit(two, 30.0) is False
assert should_exit('', 30.0) is False
assert should_exit('Gemini Models\\nWeekly Limit [====] 80%', 8.0) is False
`;
  const result = spawnSync("python3", ["-B", "-c", code, script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("Antigravity login detection distinguishes transient startup banner from Select login method menu and ready prompt", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import runpy, sys
module = runpy.run_path(sys.argv[1])
is_unauth = module['is_agy_unauthenticated_screen']
is_ready = module['is_agy_prompt_ready']
parse_agy = module['parse_agy']

transient_banner = '''
 Welcome to the Antigravity CLI. You are currently not signed in.
 ⣷  Signing in...
'''
assert is_unauth(transient_banner) is False
assert is_unauth(transient_banner, elapsed=15.0) is False
assert 'session_expired' not in parse_agy(transient_banner)
assert is_ready(transient_banner) is False

login_menu = '''
 Welcome to the Antigravity CLI. You are currently not signed in.
 ⣷  Signing in... Select login method:
 > 1. Google OAuth
   2. Use a Google Cloud project
   ↑/↓ Navigate · enter Select
'''
assert is_unauth(login_menu, elapsed=9.0) is True
assert is_ready(login_menu, elapsed=9.0) is False
parsed_unauth = parse_agy(login_menu)
assert parsed_unauth.get('session_expired') is True

authed_screen = transient_banner + '''
 Antigravity CLI 1.5.10
 user@example.com
 Gemini 4 Carbon (Medium)
 ~/workspace/project
────────────────────────────────────────
>
────────────────────────────────────────
? for shortcuts
'''
assert is_unauth(authed_screen) is False
assert is_ready(authed_screen) is True

usage_screen = authed_screen + '''
Gemini Models
Weekly Limit [========] 82% remaining · Refreshes in 4d
Five Hour Limit [=========] 95% remaining · Refreshes in 3h
'''
parsed_ok = parse_agy(usage_screen)
assert 'session_expired' not in parsed_ok
assert parsed_ok['gemini_weekly_limit']['remaining_percent'] == 82.0
`;
  const result = spawnSync("python3", ["-B", "-c", code, script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("notify_session_expired_if_needed deduplicates notifications within cooldown and clears on recovery", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import runpy, sys, tempfile, os
module = runpy.run_path(sys.argv[1])
calls = []
notifier = lambda message, title='Credit Monitor', subtitle='': calls.append((title, subtitle, message))
tmp_state = tempfile.mktemp(prefix='agy_notif_state_', suffix='.json')
try:
    expired_data = {
        'agy': {'session_expired': True, 'error': 'Antigravity CLI は未ログインです'},
        'claude': {'session': {'used_percent': 10.0, 'remaining_percent': 90.0}},
    }
    sent1 = module['notify_session_expired_if_needed'](expired_data, state_file=tmp_state, cooldown_sec=3600, notifier=notifier)
    assert sent1 == ['Antigravity (agy)'], f'unexpected sent1: {sent1}'
    assert len(calls) == 1

    # Immediate second call within cooldown should not re-notify
    sent2 = module['notify_session_expired_if_needed'](expired_data, state_file=tmp_state, cooldown_sec=3600, notifier=notifier)
    assert sent2 == []
    assert len(calls) == 1

    # Recovery clears state so subsequent expiration notifies again
    ok_data = {
        'agy': {'gemini_weekly_limit': {'remaining_percent': 80.0, 'used_percent': 20.0}},
        'claude': {'session': {'used_percent': 10.0, 'remaining_percent': 90.0}},
    }
    sent3 = module['notify_session_expired_if_needed'](ok_data, state_file=tmp_state, cooldown_sec=3600, notifier=notifier)
    assert sent3 == []

    sent4 = module['notify_session_expired_if_needed'](expired_data, state_file=tmp_state, cooldown_sec=3600, notifier=notifier)
    assert sent4 == ['Antigravity (agy)']
    assert len(calls) == 2
finally:
    if os.path.exists(tmp_state):
        os.remove(tmp_state)
`;
  const result = spawnSync("python3", ["-B", "-c", code, script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("clear_session_expired_alert and build_cli_login_spec support one-click login for all AI CLIs", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import runpy, sys, tempfile, os, json
module = runpy.run_path(sys.argv[1])
clear_alert = module['clear_session_expired_alert']
build_spec = module['build_cli_login_spec']

tmp_state = tempfile.mktemp(prefix='agy_clear_state_', suffix='.json')
try:
    with open(tmp_state, 'w', encoding='utf-8') as f:
        json.dump({'agy': 12345.0, 'kiro': 67890.0}, f)
    clear_alert('antigravity', state_file=tmp_state)
    with open(tmp_state, 'r', encoding='utf-8') as f:
        loaded = json.load(f)
    assert 'agy' not in loaded
    assert loaded.get('kiro') == 67890.0

    spec_agy = build_spec('antigravity', binary_resolver=lambda name, alt=None: f'/mock/bin/{name}')
    assert spec_agy['agent'] == 'agy'
    assert spec_agy['cmd'] == ['/mock/bin/agy']

    spec_claude = build_spec('claude', binary_resolver=lambda name, alt=None: f'/mock/bin/{name}')
    assert spec_claude['agent'] == 'claude'
    assert spec_claude['cmd'] == ['/mock/bin/claude', 'auth', 'login']

    spec_codex = build_spec('codex', binary_resolver=lambda name, alt=None: f'/mock/bin/{name}')
    assert spec_codex['agent'] == 'codex'
    assert spec_codex['cmd'] == ['/mock/bin/codex', 'login']

    spec_kiro = build_spec('kiro', binary_resolver=lambda name, alt=None: f'/mock/bin/{name}')
    assert spec_kiro['agent'] == 'kiro'
    assert spec_kiro['cmd'] == ['/mock/bin/kiro-cli', 'login', '--license', 'free']
finally:
    if os.path.exists(tmp_state):
        os.remove(tmp_state)
`;
  const result = spawnSync("python3", ["-B", "-c", code, script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("get_auth_statuses accurately identifies which AI CLIs require login and which are authenticated", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import io, json, os, runpy, sys, tempfile, urllib.error, urllib.request
from unittest.mock import patch
module = runpy.run_path(sys.argv[1])
get_auth_statuses = module['get_auth_statuses']

tmp_state = tempfile.mktemp(prefix='agy_auth_status_', suffix='.json')
tmp_config = tempfile.mktemp(prefix='agent_config_', suffix='.json')
try:
    with open(tmp_state, 'w', encoding='utf-8') as f:
        json.dump({'agy': 12345.0}, f)
    with open(tmp_config, 'w', encoding='utf-8') as f:
        json.dump({'serverUrl': 'https://example.test', 'apiKey': 'test_key', 'workerName': 'test-worker'}, f)

    statuses = get_auth_statuses(state_file=tmp_state, agent_config_file=tmp_config)
    assert statuses['server']['authenticated'] is True
    assert statuses['server']['needs_login'] is False
    assert statuses['agy']['needs_login'] is True
    assert statuses['agy']['authenticated'] is False

    # Clear agy alert
    with open(tmp_state, 'w', encoding='utf-8') as f:
        json.dump({}, f)
    statuses2 = get_auth_statuses(state_file=tmp_state, agent_config_file=tmp_config)
    assert statuses2['agy']['needs_login'] is False
    assert statuses2['agy']['authenticated'] is True

    mode = 'unreachable'
    def respond(request, **kwargs):
        assert request.get_full_url() == 'https://example.test/api/workers'
        assert request.get_header('X-api-key') == 'test_key'
        if mode == 'unreachable':
            raise urllib.error.URLError('connection unavailable')
        if mode == '401':
            raise urllib.error.HTTPError(request.get_full_url(), 401, 'Unauthorized', {}, None)
        return io.BytesIO(json.dumps({'workers': [{'name': 'test-worker', 'status': mode}]}).encode())

    with patch.object(urllib.request, 'urlopen', side_effect=respond) as open_request:
        probe_fn = module['_probe_server_worker_status']
        unreachable = probe_fn('https://example.test', 'test_key', 'test-worker', timeout=0.3)
        assert unreachable['reachable'] is False
        assert unreachable['online'] is False

        mode = 'offline'
        st_offline = get_auth_statuses(state_file=tmp_state, agent_config_file=tmp_config, verify_server=True)
        assert st_offline['server']['authenticated'] is True
        assert st_offline['server']['connected'] is True
        assert st_offline['server']['online'] is False

        mode = 'idle'
        st_online = get_auth_statuses(state_file=tmp_state, agent_config_file=tmp_config, verify_server=True)
        assert st_online['server']['authenticated'] is True
        assert st_online['server']['connected'] is True
        assert st_online['server']['online'] is True

        mode = '401'
        st_unauth = get_auth_statuses(state_file=tmp_state, agent_config_file=tmp_config, verify_server=True)
        assert st_unauth['server']['authenticated'] is False
        assert st_unauth['server']['needs_login'] is True
        assert st_unauth['server']['online'] is False
        assert open_request.call_count == 4
finally:
    if os.path.exists(tmp_state):
        os.remove(tmp_state)
    if os.path.exists(tmp_config):
        os.remove(tmp_config)
`;
  const result = spawnSync("python3", ["-B", "-c", code, script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});





test("Kiro cumulative warnings, delayed usage submission, and Agy day durations regressions", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import importlib.util, sys, unittest
spec = importlib.util.spec_from_file_location('credit_monitor', sys.argv[1])
module = importlib.util.module_from_spec(spec)
sys.modules['credit_monitor'] = module
spec.loader.exec_module(module)
import unittest
from unittest.mock import patch, MagicMock
from contextlib import ExitStack
credit_monitor = module
class TestKiroInteraction(unittest.TestCase):
    def run_probe(self, frames, target="kiro"):
        clock = [0.0]
        writes = []
        chunks = iter(chunk for frame in frames for chunk in ([frame.encode(), b""] if frame else [b""]))

        def sleep(seconds):
            clock[0] += seconds

        def write(fd, data):
            writes.append(data)

        with ExitStack() as stack:
            for patch_target, value in [
                ("pty.openpty", (10, 11)),
                ("fcntl.ioctl", 0),
                ("os.close", None),
                ("select.select", ([10], [], [])),
                ("_create_noop_browser_bin_dir", None),
            ]:
                stack.enter_context(
                    patch("credit_monitor." + patch_target, return_value=value)
                )
            stack.enter_context(
                patch.object(
                    credit_monitor.os,
                    "read",
                    side_effect=lambda *args: next(chunks, b""),
                )
            )
            stack.enter_context(
                patch.object(credit_monitor.os, "write", side_effect=write)
            )
            stack.enter_context(
                patch.object(credit_monitor.time, "sleep", side_effect=sleep)
            )
            for method in ("time", "monotonic"):
                stack.enter_context(
                    patch.object(credit_monitor.time, method, side_effect=lambda: clock[0])
                )
            process = MagicMock()
            process.poll.return_value = None
            stack.enter_context(
                patch.object(credit_monitor.subprocess, "Popen", return_value=process)
            )
            credit_monitor.run_cli_command(["probe"], target)
        return writes

    def test_warning_followed_by_prompt_needs_no_escape(self):
        writes = self.run_probe(
            [
                "Initializing... any key to dismiss\\r\\nkiro_default · auto\\r\\n› ask a question",
                "Credits (10 of 100)",
            ]
        )
        self.assertEqual(writes[:2], [b"/usage", b"\\r"])
        self.assertNotIn(b"\\x1b", writes)
        self.assertEqual(writes.count(b"/usage"), 1)

    def test_cumulative_warning_dismissed_once_then_prompt(self):
        writes = self.run_probe(
            [
                "any key to dismiss",
                "",
                "",
                "\\r\\n› ask a question",
                "Credits (10 of 100)",
            ]
        )
        self.assertEqual(writes[:3], [b"\\x1b", b"/usage", b"\\r"])
        self.assertEqual(writes.count(b"\\x1b"), 1)

    def test_header_without_prompt_does_not_send_usage(self):
        writes = self.run_probe(["kiro_default · auto Initializing..."])
        self.assertNotIn(b"/usage", writes)

    def test_prompt_before_warning_is_not_ready(self):
        self.assertFalse(
            credit_monitor.is_kiro_prompt_ready("› old prompt\\nany key to dismiss")
        )
        self.assertFalse(
            credit_monitor.is_kiro_prompt_ready(
                "›  Initializing · type to queue a message\\n• Initializing..."
            )
        )
        self.assertTrue(credit_monitor.is_kiro_prompt_ready("any key to dismiss\\r›"))

    def test_usage_command_waits_before_enter(self):
        events = []
        with patch.object(
            credit_monitor.os, "write", side_effect=lambda fd, data: events.append(data)
        ), patch.object(
            credit_monitor.time, "sleep", side_effect=lambda delay: events.append(delay)
        ):
            credit_monitor.send_kiro_usage(10)
        self.assertEqual(events, [b"/usage", 0.3, b"\\r"])

    def test_agy_cumulative_announcement_dismissed_once(self):
        writes = self.run_probe(
            [
                "Antigravity CLI\\nuser@example.com\\nesc to dismiss\\n>",
                "",
                "\\n? for shortcuts",
                "",
                "\\nGemini Models\\nWeekly Limit [====] 80%\\nFive Hour Limit [====] 90%",
            ],
            target="agy",
        )
        self.assertEqual(writes.count(b"\\x1b"), 1)
        self.assertIn(b"/usage", writes)

    def test_agy_final_login_menu_is_expired(self):
        self.assertTrue(
            credit_monitor.parse_agy(
                "Signing in... Select login method: 1. Google OAuth"
            )["session_expired"]
        )

    def test_agy_days_and_early_exit(self):
        two = "Gemini Models\\nWeekly Limit [====] 80% remaining · Refreshes in 5d 7h 55m\\nFive Hour Limit [====] 90% remaining · Refreshes in 3h 55m"
        parsed = credit_monitor.parse_agy(two)
        self.assertEqual(parsed["gemini_weekly_limit"]["refreshes_in"], "5d 7h 55m")
        self.assertFalse(credit_monitor.should_exit_agy_early(two, 7.99))
        self.assertFalse(credit_monitor.should_exit_agy_early(two, 8.0))

    def test_agy_disabled_five_hour_limit_when_weekly_exhausted(self):
        screen = (
            "GEMINI MODELS\\n"
            "  Weekly Limit Remaining\\n"
            "[██████████] 77.87%\\n"
            "Refreshes in 4d 10h 27m\\n"
            "  Five Hour Limit Remaining\\n"
            "[██████████] 94.25%\\n"
            "Refreshes in 27m\\n"
            "CLAUDE AND GPT MODELS\\n"
            "  Weekly Limit Remaining\\n"
            "[░░░░░░░░░░] 0.00%\\n"
            "Refreshes in 10h 18m\\n"
            "  Five Hour Limit Remaining\\n"
            "Disabled: You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully re\\n"
        )
        parsed = credit_monitor.parse_agy(screen)
        self.assertEqual(parsed["claude_gpt_weekly_limit"]["remaining_percent"], 0.0)
        self.assertEqual(parsed["claude_gpt_weekly_limit"]["refreshes_in"], "10h 18m")
        self.assertIn("claude_gpt_five_hour_limit", parsed)
        self.assertEqual(parsed["claude_gpt_five_hour_limit"]["remaining_percent"], 0.0)
        self.assertEqual(parsed["claude_gpt_five_hour_limit"]["used_percent"], 100.0)
        self.assertTrue(parsed["claude_gpt_five_hour_limit"]["disabled"])
        self.assertTrue(credit_monitor.should_exit_agy_early(screen, 0.0))

suite = unittest.defaultTestLoader.loadTestsFromTestCase(TestKiroInteraction)
result = unittest.TextTestRunner().run(suite)
assert result.wasSuccessful()

`;
  const result = spawnSync("python3", ["-B", "-c", code, script], { encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
