use super::*;

fn request() -> LeasedAgentRunRequest {
    serde_json::from_value(serde_json::json!({
        "attemptId": "attempt-one",
        "runnerId": "kiro",
        "prompt": "Line one\nLine two",
        "model": "auto",
        "leaseToken": "test-lease",
        "leaseExpiresAtMs": epoch_ms() + 1000,
    }))
    .unwrap()
}

#[test]
fn lease_credentials_are_required_in_native_requests() {
    let valid = serde_json::json!({
        "attemptId": "attempt-one",
        "runnerId": "kiro",
        "prompt": "text",
        "leaseToken": "test-lease",
        "leaseExpiresAtMs": epoch_ms() + 1000,
    });
    assert!(serde_json::from_value::<LeasedAgentRunRequest>(valid.clone()).is_ok());
    for field in ["leaseToken", "leaseExpiresAtMs"] {
        let mut invalid = valid.clone();
        invalid.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<LeasedAgentRunRequest>(invalid).is_err());
    }
}

#[test]
fn rejects_raw_shell_fields() {
    for field in ["program", "args", "env"] {
        let mut value = serde_json::json!({
            "attemptId": "attempt-one", "runnerId": "kiro", "prompt": "text",
            "leaseToken": "test-lease", "leaseExpiresAtMs": epoch_ms() + 1000,
        });
        value[field] = serde_json::json!("untrusted");
        assert!(serde_json::from_value::<LeasedAgentRunRequest>(value).is_err());
    }
}

#[test]
fn command_plan_pins_arguments_and_validates_model_values() {
    let mut request = request();
    let directory = env::current_dir().unwrap();
    let kiro = command_plan(&request, &directory, &directory).unwrap();
    assert_eq!(kiro.binaries, ["kiro-cli", "kiro"]);
    assert_eq!(
        kiro.args,
        ["chat", "--no-interactive", "--trust-all-tools"].map(OsString::from)
    );
    assert_eq!(kiro.stdin_input.as_deref(), Some("Line one\nLine two"));
    request.runner_id = "codex".into();
    request.model = Some("  default ".into());
    let codex = command_plan(&request, &directory, &directory).unwrap();
    assert_eq!(codex.args[0], "exec");
    assert_eq!(codex.args.last().unwrap(), "-");
    assert_eq!(codex.stdin_input.as_deref(), Some("Line one\nLine two"));
    request.runner_id = "claude".into();
    assert_eq!(
        command_plan(&request, &directory, &directory).unwrap().args[0],
        "-p"
    );
    request.runner_id = "antigravity".into();
    request.model = Some("Gemini 4 Hydrogen (XHigh)".into());
    request.effort = Some("high".into());
    let agy = command_plan(&request, &directory, &directory).unwrap();
    assert!(agy.args.iter().any(|arg| arg == "gemini-4-hydrogen-xhigh"));
    assert!(!agy.args.iter().any(|arg| arg == "--effort"));
    assert!(agy.stdin_input.is_none());
    request.model = Some("--dangerous=custom".into());
    assert!(command_plan(&request, &directory, &directory).is_err());
    request.runner_id = "arbitrary".into();
    assert!(command_plan(&request, &directory, &directory).is_err());
}

#[test]
fn runner_aliases_preserve_prompt_transport() {
    let mut request = request();
    let directory = env::current_dir().unwrap();
    for (alias, binary, uses_stdin) in [
        ("AGY", "agy", false),
        ("claude-code", "claude", true),
        ("kiro-cli", "kiro-cli", true),
    ] {
        request.runner_id = alias.into();
        let plan = command_plan(&request, &directory, &directory).unwrap();
        assert_eq!(plan.binaries[0], binary);
        assert_eq!(plan.stdin_input.is_some(), uses_stdin);
        assert_eq!(
            executable_suffixes(true, uses_stdin).contains(&".cmd"),
            uses_stdin
        );
        if uses_stdin {
            assert!(plan
                .args
                .iter()
                .all(|argument| argument != request.prompt.as_str()));
        }
    }
}

#[test]
fn native_search_prefers_an_executable_over_windows_batch_shims() {
    let directory = env::temp_dir().join(format!("taskduo-path-{}", std::process::id()));
    std::fs::create_dir(&directory).unwrap();
    let cmd = directory.join("kiro-cli.cmd");
    let bat = directory.join("kiro-cli.bat");
    let exe = directory.join("kiro.exe");
    for file in [&cmd, &bat, &exe] {
        std::fs::write(file, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    let search = [directory.clone()];
    let binaries = ["kiro-cli", "kiro"];
    let batch_allowed = executable_suffixes(true, true);
    assert_eq!(
        resolve_executable(&search, &binaries, batch_allowed).unwrap(),
        exe
    );
    std::fs::remove_file(exe).unwrap();
    assert_eq!(
        resolve_executable(&search, &binaries, batch_allowed).unwrap(),
        cmd
    );
    std::fs::remove_file(cmd).unwrap();
    assert_eq!(
        resolve_executable(&search, &binaries, batch_allowed).unwrap(),
        bat
    );
    assert!(resolve_executable(&search, &binaries, executable_suffixes(true, false)).is_err());
    std::fs::remove_dir_all(directory).unwrap();
}

#[test]
fn latest_nvm_path_is_selected_by_numeric_version() {
    let home = env::temp_dir().join(format!("taskduo-nvm-{}", std::process::id()));
    let versions = home.join(".nvm/versions/node");
    for version in ["v9.10.0/bin", "v22.9.0/bin", "v22.10.0/bin", "v23.0.0"] {
        std::fs::create_dir_all(versions.join(version)).unwrap();
    }
    let latest = versions.join("v22.10.0/bin");
    assert_eq!(latest_nvm_bin(&home), Some(latest.clone()));
    #[cfg(not(windows))]
    {
        let search = host_search_path(&home);
        assert!(search.contains(&latest));
        assert!(search.contains(&home.join(".local/bin")));
        assert!(search.contains(&home.join(".antigravity/antigravity/bin")));
        assert!(search.contains(&PathBuf::from("/usr/local/bin")));
    }
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
fn execution_environment_is_allowlisted_and_working_directory_is_validated() {
    let inherited = [
        ("PATH".into(), "wrong".into()),
        ("TERM".into(), "xterm".into()),
        ("TASKDUO_AUTONOMOUS".into(), "0".into()),
        ("TASKDUO_API_KEY".into(), "test-value".into()),
        ("TASKDUO_LEASE_TOKEN".into(), "test-value".into()),
        ("ANTHROPIC_API_KEY".into(), "test-value".into()),
        ("AWS_SESSION_TOKEN".into(), "test-value".into()),
        ("NODE_OPTIONS".into(), "test-value".into()),
    ];
    let home = env::current_dir().unwrap();
    let path = env::join_paths([home.clone()]).unwrap();
    let execution_env = child_env(inherited, &home, &path, "attempt-one", None);
    assert_eq!(
        execution_env.get(OsStr::new("TASKDUO_AUTONOMOUS")).unwrap(),
        "1"
    );
    assert_eq!(
        execution_env.get(OsStr::new("TASKDUO_ATTEMPT_ID")).unwrap(),
        "attempt-one"
    );
    assert_eq!(
        execution_env.get(OsStr::new("TASKDUO_LEASE_MODE")).unwrap(),
        "v2"
    );
    assert_eq!(execution_env.get(OsStr::new("PATH")).unwrap(), &path);
    assert_eq!(execution_env.get(OsStr::new("TERM")).unwrap(), "xterm");
    for name in [
        "TASKDUO_API_KEY",
        "TASKDUO_LEASE_TOKEN",
        "ANTHROPIC_API_KEY",
        "AWS_SESSION_TOKEN",
        "NODE_OPTIONS",
    ] {
        assert!(!execution_env.contains_key(OsStr::new(name)));
    }
    assert!(resolve_cwd(&home, None)
        .unwrap_err()
        .contains("WORKING_DIR_MISSING"));
    assert!(resolve_cwd(&home, Some("directory-that-does-not-exist")).is_err());
    assert!(resolve_cwd(&home, Some("")).is_err());
}

#[test]
fn lease_extensions_only_move_a_live_deadline_forward() {
    let attempts = ActiveAttempts::default();
    let current = epoch_ms();
    let entry = attempts
        .register("test", "active-lease", current + 200)
        .unwrap();
    let original = entry.lock().unwrap().lease.monotonic;
    assert!(!attempts.extend("test", "wrong-lease", current + 500));
    assert!(!attempts.cancel("test", "wrong-lease", StopReason::Watchdog));
    assert!(attempts.extend("test", "active-lease", current + 500));
    assert_eq!(
        entry.lock().unwrap().lease.monotonic - original,
        Duration::from_millis(300)
    );
    assert!(!attempts.extend("test", "active-lease", current + 500));
    assert!(attempts.cancel("test", "active-lease", StopReason::Watchdog));
    assert!(!attempts.extend("test", "active-lease", current + 800));
    assert_eq!(
        entry.lock().unwrap().stop_reason(),
        Some(StopReason::Watchdog)
    );
}

#[test]
fn pre_registration_cancellation_is_applied_and_expired_leases_stay_expired() {
    let attempts = ActiveAttempts::default();
    attempts.cancel("unrelated", "wrong-lease", StopReason::WorkerShutdown);
    let unrelated = attempts
        .register("unrelated", "active-lease", epoch_ms() + 1000)
        .unwrap();
    assert_eq!(unrelated.lock().unwrap().stop_reason(), None);
    attempts.cancel("queued", "active-lease", StopReason::WorkerShutdown);
    let entry = attempts
        .register("queued", "active-lease", epoch_ms() + 1000)
        .unwrap();
    assert_eq!(
        entry.lock().unwrap().stop_reason(),
        Some(StopReason::WorkerShutdown)
    );
    assert!(attempts
        .register("queued", "active-lease", epoch_ms() + 1000)
        .is_err());
    assert!(attempts.register("blank", " ", epoch_ms() + 1000).is_err());
    assert!(attempts
        .register("expired", "active-lease", epoch_ms())
        .is_err());
    assert!(!attempts.extend("expired", "active-lease", epoch_ms() + 1000));
}

#[test]
fn native_defaults_and_deadline_checks_prevent_unbounded_runs() {
    assert_eq!(validate_timeout(None).unwrap(), Duration::from_secs(1800));
    assert!(validate_timeout(Some(86_401.0)).is_err());
    assert!(validate_timeout(Some(f64::INFINITY)).is_err());
    let attempts = ActiveAttempts::default();
    let now = epoch_ms();
    assert!(attempts
        .register("distant", "active-lease", now + 86_500_000)
        .is_err());
    attempts
        .register("valid", "active-lease", now + 1000)
        .unwrap();
    assert!(!attempts.extend("valid", "active-lease", now + 86_500_000));
}

#[cfg(unix)]
fn test_command(script: &str) -> Command {
    let mut command = Command::new("sh");
    command.arg("-c").arg(script);
    command
}

#[cfg(unix)]
#[test]
fn child_reports_stdin_write_failure_and_bounded_output() {
    let attempts = ActiveAttempts::default();
    let slot = attempts
        .register("stdin", "active-lease", epoch_ms() + 10_000)
        .unwrap();
    let script = "exec 0<&-; printf first; head -c 2700000 /dev/zero; printf last";
    let output = run_process(&slot, test_command(script), Some("x".repeat(800_000)), None).unwrap();
    assert_eq!(output.exit_code, Some(0));
    assert!(output.stdin_error.is_some());
    assert!(output.stdout.starts_with("first"));
    assert!(output.stdout.contains("truncated"));
    assert!(output.stdout.ends_with("last"));
    assert!(output.stdout.len() < 2_200_000);
}

#[cfg(unix)]
#[test]
fn native_timeout_cancels_the_group_and_reaps_the_leader() {
    let attempts = ActiveAttempts::default();
    let slot = attempts
        .register("timeout", "active-lease", epoch_ms() + 2000)
        .unwrap();
    let start = Instant::now();
    let marker = env::temp_dir().join(format!(
        "taskduo-tree-{}-{}",
        std::process::id(),
        epoch_ms()
    ));
    let script = "sh -c 'trap \"\" TERM; sleep 0.6; printf survived > \"$1\"' child \"$1\" & printf '%s\\n' \"$!\"; wait";
    let mut command = test_command(script);
    command.arg("parent").arg(&marker);
    let result = run_process(&slot, command, None, Some(Duration::from_millis(200))).unwrap();
    assert_eq!(result.stop_reason, StopReason::HardTimeout);
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(slot.lock().unwrap().process.is_none());
    assert!(result.stdout.trim().parse::<u32>().is_ok());
    assert!(result.exit_code.is_none() || result.exit_code != Some(0));
    thread::sleep(Duration::from_millis(500));
    let survived = marker.exists();
    let _ = std::fs::remove_file(marker);
    assert!(!survived, "descendant survived tree termination");
}

#[cfg(unix)]
#[test]
fn native_shutdown_drains_running_attempts_and_blocks_new_spawns() {
    let attempts = ActiveAttempts::default();
    let slot = attempts
        .register("running", "active-lease", epoch_ms() + 10_000)
        .unwrap();
    let registration = AttemptRegistration {
        attempts: attempts.clone(),
        id: "running".into(),
    };
    let result = thread::scope(|scope| {
        let run = scope.spawn(move || {
            let _registration = registration;
            run_process(&slot, test_command("sleep 20"), None, None).unwrap()
        });
        thread::sleep(Duration::from_millis(100));
        attempts.shutdown();
        run.join().unwrap()
    });
    assert_eq!(result.stop_reason, StopReason::WorkerShutdown);
    assert!(attempts.0.lock().unwrap().active.is_empty());
    assert!(attempts
        .register("after-shutdown", "active-lease", epoch_ms() + 1000)
        .is_err());
}

#[cfg(unix)]
#[test]
fn external_cancellation_and_lease_expiry_stop_real_processes() {
    let attempts = ActiveAttempts::default();
    let slot = attempts
        .register("cancel", "active-lease", epoch_ms() + 10_000)
        .unwrap();
    let cancelled = std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(Duration::from_millis(100));
            attempts.cancel("cancel", "active-lease", StopReason::UserAbort);
        });
        run_process(&slot, test_command("sleep 20"), None, None).unwrap()
    });
    assert_eq!(cancelled.stop_reason, StopReason::UserAbort);
    assert!(slot.lock().unwrap().process.is_none());

    let lease = attempts
        .register("expiring", "active-lease", epoch_ms() + 120)
        .unwrap();
    let expired = run_process(&lease, test_command("sleep 20"), None, None).unwrap();
    assert_eq!(expired.stop_reason, StopReason::Watchdog);
    assert!(lease.lock().unwrap().process.is_none());
}

#[cfg(windows)]
#[test]
fn windows_job_reaps_descendants_when_the_launcher_exits_first() {
    let system = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32");
    let powershell = system
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let script = r#"
        $runner = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $child = Start-Process -FilePath $runner -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 30' -PassThru
        [Console]::WriteLine($child.Id)
    "#;
    let mut command = Command::new(powershell);
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    let attempts = ActiveAttempts::default();
    let slot = attempts
        .register("windows-job", "active-lease", epoch_ms() + 10_000)
        .unwrap();
    let result = run_process(&slot, command, None, Some(Duration::from_secs(10))).unwrap();
    assert_eq!(result.stop_reason, StopReason::Normal);
    assert_eq!(result.exit_code, Some(0));
    let pid = result.stdout.trim().parse::<u32>().unwrap();
    let filter = format!("PID eq {pid}");
    let expected_pid = format!(",\"{pid}\",");
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let output = Command::new(system.join("tasklist.exe"))
            .args(["/FI", &filter, "/FO", "CSV", "/NH"])
            .output()
            .unwrap();
        assert!(output.status.success());
        if !String::from_utf8_lossy(&output.stdout).contains(&expected_pid) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "runner descendant was still alive"
        );
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
}

#[test]
fn attempt_scope_token_is_optional_and_reaches_only_the_child_scope_env() {
    let home = env::current_dir().unwrap();
    let path = env::join_paths([home.clone()]).unwrap();
    for scope in [
        serde_json::Value::Null,
        serde_json::json!("scope-native-fixture"),
    ] {
        let mut value = serde_json::json!({
            "attemptId": "attempt-one", "runnerId": "codex", "prompt": "text",
            "leaseToken": "test-lease", "leaseExpiresAtMs": epoch_ms() + 1000,
        });
        value["attemptScopeToken"] = scope;
        let request: LeasedAgentRunRequest = serde_json::from_value(value).unwrap();
        let inherited = [
            ("TASKDUO_ATTEMPT_TOKEN".into(), "stale-scope-fixture".into()),
            (
                "TASKDUO_LEASE_TOKEN".into(),
                request.lease_token.clone().into(),
            ),
        ];
        let execution_env = child_env(
            inherited,
            &home,
            &path,
            &request.attempt_id,
            request.attempt_scope_token.as_deref(),
        );
        assert_eq!(
            execution_env
                .get(OsStr::new("TASKDUO_ATTEMPT_TOKEN"))
                .map(|value| value.to_str().unwrap()),
            request.attempt_scope_token.as_deref(),
        );
        assert_eq!(
            execution_env.get(OsStr::new("TASKDUO_ATTEMPT_ID")).unwrap(),
            "attempt-one"
        );
        assert!(!execution_env.contains_key(OsStr::new("TASKDUO_LEASE_TOKEN")));
        assert!(!execution_env
            .values()
            .any(|value| value == OsStr::new(&request.lease_token)));
    }
}
