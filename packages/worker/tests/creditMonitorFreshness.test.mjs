import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("quota reports provider freshness and preserves the Claude cache observation time", () => {
  const script = fileURLToPath(new URL("../scripts/credit_monitor.py", import.meta.url));
  const code = `
import json, runpy, sys, tempfile
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

module = runpy.run_path(sys.argv[1])
scope = module['get_credits'].__globals__
now = datetime(2026, 12, 11, tzinfo=timezone.utc).timestamp()
observed = '2026-12-11T00:00:00Z'

with tempfile.TemporaryDirectory() as directory:
    cache_path = Path(directory) / 'usage.json'

    def write_cache(age_seconds, reset_at):
        cached = {
            'utilization': {'five_hour': {'utilization': 25, 'resets_at': reset_at}},
        }
        if age_seconds is not None:
            cached['fetchedAtMs'] = int((now - age_seconds) * 1000)
        cache_path.write_text(json.dumps({'cachedUsageUtilization': cached}), encoding='utf-8')

    with patch.object(scope['os'].path, 'expanduser', return_value=str(cache_path)), \\
         patch.object(scope['time'], 'time', return_value=now), \\
         patch.dict(scope, {
             'HAS_POSIX_PTY': True,
             'is_claude_oauth_expired': lambda: False,
             'is_iso_reset_expired': lambda value: value == '2026-12-10T23:59:00Z',
             'resolve_binary': lambda *args: 'probe',
             'notify_session_expired_if_needed': lambda data: None,
             'fetch_agy_credits': lambda: {'gemini_weekly_limit': {'remaining_percent': 80}},
             'fetch_codex_credits': lambda: {'error': 'unavailable', 'session_expired': True},
             'fetch_kiro_credits': lambda: {'credits': {'remaining_percent': 40}},
         }):
        write_cache(0, '2026-12-11T01:00:00Z')
        with patch.dict(scope, {'run_cli_command': lambda *args: (_ for _ in ()).throw(AssertionError('cache should avoid CLI probe'))}):
            result = json.loads(module['get_credits']())
        assert result['claude']['freshness'] == 'cached', result['claude']
        assert result['claude']['observedAt'] == observed, result['claude']
        assert result['claude']['session']['used_percent'] == 25
        assert result['agy']['freshness'] == 'live'
        assert result['kiro']['freshness'] == 'live'
        assert result['codex']['freshness'] == 'stale'
        assert result['codex']['staleReason'] == 'session_expired'
        for provider in ('agy', 'kiro', 'codex'):
            timestamp = result[provider]['observedAt']
            assert timestamp.endswith('Z') and datetime.fromisoformat(timestamp.replace('Z', '+00:00'))

        write_cache(0, '2026-12-10T23:59:00Z')
        estimated = json.loads(module['get_credits']())['claude']
        assert estimated['freshness'] == 'estimated', estimated
        assert estimated['observedAt'] == observed
        assert estimated['session']['remaining_percent'] == 100

        write_cache(16 * 60, '2026-12-11T01:00:00Z')
        with patch.dict(scope, {'run_cli_command': lambda *args: 'unrecognized usage screen'}):
            stale = json.loads(module['get_credits']())['claude']
        assert stale['freshness'] == 'stale', stale
        assert stale['observedAt'] == '2026-12-10T23:44:00Z'
        assert stale['staleReason'] == 'cache_expired'

        live_output = 'Current week (all models)\\n10% used\\nResets 2026-12-11T02:00:00Z'
        with patch.dict(scope, {'run_cli_command': lambda *args: live_output}):
            mixed = json.loads(module['get_credits']())['claude']
        assert mixed['freshness'] == 'live', mixed
        assert mixed['weekly']['all_models']['used_percent'] == 10
        assert mixed['session']['used_percent'] == 25
        assert mixed['observedAt'] != stale['observedAt'], mixed
        assert mixed['cacheFallbackFields'] == {'session': {
            'freshness': 'stale', 'observedAt': stale['observedAt'],
            'source': 'claude_usage_cache', 'staleReason': 'cache_expired',
        }}, mixed

        with patch.dict(scope, {'run_cli_command': lambda *args: 'unrecognized usage screen'}):
            write_cache(None, '2026-12-11T01:00:00Z')
            unknown = json.loads(module['get_credits']())['claude']
            assert unknown['observedAt'] is None, unknown
            assert unknown['freshness'] == 'stale', unknown
            assert unknown['staleReason'] == 'cache_timestamp_unknown', unknown

            write_cache(-3600, '2026-12-11T02:00:00Z')
            skewed = json.loads(module['get_credits']())['claude']
            assert skewed['observedAt'] == '2026-12-11T01:00:00Z', skewed
            assert skewed['freshness'] == 'stale', skewed
            assert skewed['staleReason'] == 'clock_skew', skewed

            write_cache(-1, '2026-12-11T02:00:00Z')
            slightly_ahead = json.loads(module['get_credits']())['claude']
            assert slightly_ahead['freshness'] == 'cached', slightly_ahead
`;
  const result = spawnSync("python3", ["-B", "-c", code, script], {
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
