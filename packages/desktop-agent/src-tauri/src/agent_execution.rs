mod process;

use process::{Process, ProcessIo};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    env,
    ffi::{OsStr, OsString},
    io,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

const PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(15);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(1800);
const MAX_ATTEMPT_DEADLINE: Duration = Duration::from_secs(86_400);
const MAX_RECENT_CANCELLATIONS: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LeasedAgentRunRequest {
    attempt_id: String,
    attempt_scope_token: Option<String>,
    runner_id: String,
    prompt: String,
    model: Option<String>,
    effort: Option<String>,
    timeout_sec: Option<f64>,
    lease_token: String,
    lease_expires_at_ms: u64,
    working_dir: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StopReason {
    Normal,
    InactivityTimeout,
    HardTimeout,
    UserAbort,
    Watchdog,
    WorkerShutdown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LeasedAgentRunResult {
    exit_code: Option<i32>,
    signal: Option<String>,
    stop_reason: StopReason,
    stdout: String,
    stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    stdin_error: Option<String>,
}

impl LeasedAgentRunResult {
    fn skipped(stop_reason: StopReason) -> Self {
        Self {
            exit_code: None,
            signal: None,
            stop_reason,
            stdout: String::new(),
            stderr: String::new(),
            stdin_error: None,
        }
    }
}

type AttemptEntry = Arc<Mutex<Attempt>>;
#[derive(Clone, Default)]
pub(crate) struct ActiveAttempts(Arc<Mutex<AttemptRegistry>>);

struct AttemptRegistration {
    attempts: ActiveAttempts,
    id: String,
}

impl Drop for AttemptRegistration {
    fn drop(&mut self) {
        self.attempts.remove(&self.id);
    }
}

#[derive(Default)]
struct AttemptRegistry {
    active: HashMap<String, AttemptEntry>,
    shutting_down: bool,
    pending_cancellations: VecDeque<PendingCancellation>,
}

struct PendingCancellation {
    attempt_id: String,
    lease_token: String,
    reason: StopReason,
    recorded: Instant,
}

#[derive(Clone, Copy)]
struct LeaseDeadline {
    epoch: u64,
    monotonic: Instant,
}

struct Attempt {
    process: Option<Process>,
    lease_token: String,
    lease: LeaseDeadline,
    hard_deadline: Option<Instant>,
    requested_stop: Option<StopReason>,
    exited: bool,
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl LeaseDeadline {
    fn new(epoch: u64) -> Result<Self, String> {
        let remaining = epoch.saturating_sub(epoch_ms());
        if remaining == 0 {
            return Err("Lease deadline has expired".into());
        }
        let ttl = Duration::from_millis(remaining);
        if ttl > MAX_ATTEMPT_DEADLINE {
            return Err("Invalid lease deadline".into());
        }
        Instant::now()
            .checked_add(ttl)
            .map(|monotonic| Self { epoch, monotonic })
            .ok_or_else(|| "Invalid lease deadline".into())
    }
}

impl Attempt {
    fn stop_reason(&self) -> Option<StopReason> {
        self.requested_stop.or_else(|| {
            let now = Instant::now();
            match (self.lease.monotonic, self.hard_deadline) {
                (lease, hard) if lease <= now && hard.map_or(true, |hard| lease <= hard) => {
                    Some(StopReason::Watchdog)
                }
                (_, Some(hard)) if hard <= now => Some(StopReason::HardTimeout),
                _ => None,
            }
        })
    }
}

impl ActiveAttempts {
    fn register(
        &self,
        attempt_id: &str,
        lease_token: &str,
        deadline: u64,
    ) -> Result<AttemptEntry, String> {
        if !valid_attempt_id(attempt_id) {
            return Err("Invalid attempt ID".into());
        }
        if lease_token.trim().is_empty() {
            return Err("Lease token is required".into());
        }
        let mut registry = self.0.lock().unwrap();
        if registry.shutting_down {
            return Err("Desktop Agent is shutting down".into());
        }
        if registry.active.contains_key(attempt_id) {
            return Err("Attempt is already running".into());
        }
        let lease = LeaseDeadline::new(deadline)?;
        let requested_stop = registry
            .pending_cancellations
            .iter()
            .rev()
            .find(|pending| {
                pending.attempt_id == attempt_id
                    && pending.lease_token == lease_token
                    && pending.recorded.elapsed() < Duration::from_secs(30)
            })
            .map(|pending| pending.reason);
        let attempt = Arc::new(Mutex::new(Attempt {
            process: None,
            lease_token: lease_token.into(),
            lease,
            hard_deadline: None,
            requested_stop,
            exited: false,
        }));
        registry
            .active
            .insert(attempt_id.into(), Arc::clone(&attempt));
        Ok(attempt)
    }

    fn extend(&self, attempt_id: &str, lease_token: &str, epoch: u64) -> bool {
        let entry = self.0.lock().unwrap().active.get(attempt_id).cloned();
        let Some(entry) = entry else { return false };
        let mut attempt = entry.lock().unwrap();
        if attempt.lease_token != lease_token || attempt.exited || attempt.stop_reason().is_some() {
            return false;
        }
        let current = attempt.lease;
        if epoch <= current.epoch || epoch <= epoch_ms() {
            return false;
        }
        let Some(monotonic) = current
            .monotonic
            .checked_add(Duration::from_millis(epoch - current.epoch))
        else {
            return false;
        };
        if monotonic.saturating_duration_since(Instant::now()) > MAX_ATTEMPT_DEADLINE {
            return false;
        }
        attempt.lease = LeaseDeadline { epoch, monotonic };
        true
    }

    fn cancel(&self, attempt_id: &str, lease_token: &str, reason: StopReason) -> bool {
        if !valid_attempt_id(attempt_id)
            || lease_token.trim().is_empty()
            || reason == StopReason::Normal
        {
            return false;
        }
        let mut registry = self.0.lock().unwrap();
        if let Some(entry) = registry.active.get(attempt_id) {
            let mut attempt = entry.lock().unwrap();
            if attempt.lease_token != lease_token {
                return false;
            }
            if !attempt.exited && attempt.requested_stop.is_none() {
                attempt.requested_stop = Some(attempt.stop_reason().unwrap_or(reason));
            }
            return true;
        }
        // Cancel and run are independent IPC calls and can arrive in either order.
        if registry.pending_cancellations.len() == MAX_RECENT_CANCELLATIONS {
            registry.pending_cancellations.pop_front();
        }
        registry
            .pending_cancellations
            .push_back(PendingCancellation {
                attempt_id: attempt_id.into(),
                lease_token: lease_token.into(),
                reason,
                recorded: Instant::now(),
            });
        true
    }

    fn remove(&self, attempt_id: &str) {
        self.0.lock().unwrap().active.remove(attempt_id);
    }

    pub(crate) fn shutdown(&self) {
        {
            let mut registry = self.0.lock().unwrap();
            if registry.shutting_down {
                return;
            }
            registry.shutting_down = true;
            for entry in registry.active.values() {
                let mut attempt = entry.lock().unwrap();
                if !attempt.exited && attempt.requested_stop.is_none() {
                    attempt.requested_stop =
                        Some(attempt.stop_reason().unwrap_or(StopReason::WorkerShutdown));
                }
            }
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while !self.0.lock().unwrap().active.is_empty() && Instant::now() < deadline {
            thread::sleep(PROCESS_POLL_INTERVAL);
        }
    }
}

fn valid_attempt_id(attempt_id: &str) -> bool {
    !attempt_id.is_empty()
        && attempt_id.len() <= 128
        && attempt_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn resolve_cwd(home: &Path, configured: Option<&str>) -> Result<PathBuf, String> {
    let path = match configured {
        None => return Err("WORKING_DIR_MISSING: working directory is required".into()),
        Some("~") => home.to_path_buf(),
        Some(path) if path.trim().is_empty() => {
            return Err("WORKING_DIR_MISSING: empty working directory".into());
        }
        Some(path) => {
            let home_relative = path
                .strip_prefix("~/")
                .or_else(|| cfg!(windows).then(|| path.strip_prefix("~\\")).flatten());
            home_relative.map_or_else(|| PathBuf::from(path), |relative| home.join(relative))
        }
    };
    path.canonicalize()
        .ok()
        .filter(|path| path.is_dir())
        .ok_or_else(|| "WORKING_DIR_MISSING: working directory is unavailable".into())
}

fn host_search_path(home: &Path) -> Vec<PathBuf> {
    let inherited: Vec<_> = env::var_os("PATH")
        .map(|path| env::split_paths(&path).collect())
        .unwrap_or_default();
    let mut search = Vec::new();
    for directory in inherited.into_iter().chain(standard_search_paths(home)) {
        if directory.is_absolute() && !search.contains(&directory) {
            search.push(directory);
        }
    }
    search
}

#[cfg(windows)]
fn standard_search_paths(home: &Path) -> Vec<PathBuf> {
    let program_files = env::var_os("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into());
    env::var_os("APPDATA")
        .map(|appdata| PathBuf::from(appdata).join("npm"))
        .into_iter()
        .chain([
            home.join(".local/bin"),
            home.join(".antigravity/antigravity/bin"),
            PathBuf::from(program_files).join("nodejs"),
        ])
        .collect()
}

#[cfg(not(windows))]
fn standard_search_paths(home: &Path) -> Vec<PathBuf> {
    vec![
        home.join(".local/bin"),
        home.join(".antigravity/antigravity/bin"),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
        "/usr/bin".into(),
        "/bin".into(),
    ]
    .into_iter()
    .chain(latest_nvm_bin(home))
    .collect()
}

#[cfg(any(not(windows), test))]
fn latest_nvm_bin(home: &Path) -> Option<PathBuf> {
    std::fs::read_dir(home.join(".nvm/versions/node"))
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let mut components = name.to_str()?.strip_prefix('v')?.split('.');
            let version = (
                components.next()?.parse::<u64>().ok()?,
                components.next()?.parse::<u64>().ok()?,
                components.next()?.parse::<u64>().ok()?,
            );
            let bin = entry.path().join("bin");
            (components.next().is_none() && bin.is_dir()).then_some((version, bin))
        })
        .max_by_key(|(version, _)| *version)
        .map(|(_, bin)| bin)
}

fn executable_suffixes(windows: bool, uses_stdin: bool) -> &'static [&'static str] {
    match (windows, uses_stdin) {
        (true, true) => &[".exe", ".cmd", ".bat"],
        (true, false) => &[".exe"],
        (false, _) => &[""],
    }
}

fn resolve_executable(
    search: &[PathBuf],
    binaries: &[&str],
    suffixes: &[&str],
) -> Result<PathBuf, String> {
    for suffix in suffixes {
        for name in binaries {
            for directory in search {
                let executable = directory.join(format!("{name}{suffix}"));
                if is_executable(&executable) {
                    return Ok(executable);
                }
            }
        }
    }
    Err(format!(
        "UNSUPPORTED_RUNNER: {} executable is unavailable on PATH",
        binaries[0]
    ))
}

fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    metadata.is_file()
}

fn child_env(
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    home: &Path,
    path: &OsStr,
    attempt_id: &str,
    attempt_scope_token: Option<&str>,
) -> HashMap<OsString, OsString> {
    let mut allowed: HashMap<_, _> = inherited
        .into_iter()
        .filter(|(key, _)| {
            let key = key.to_string_lossy().to_ascii_uppercase();
            matches!(
                key.as_str(),
                "SYSTEMROOT"
                    | "WINDIR"
                    | "USERPROFILE"
                    | "LOCALAPPDATA"
                    | "APPDATA"
                    | "PROGRAMDATA"
                    | "TEMP"
                    | "TMP"
                    | "TMPDIR"
                    | "LANG"
                    | "LANGUAGE"
                    | "TERM"
                    | "COLORTERM"
                    | "NO_COLOR"
                    | "XDG_CONFIG_HOME"
                    | "XDG_DATA_HOME"
                    | "XDG_STATE_HOME"
                    | "XDG_CACHE_HOME"
                    | "CODEX_HOME"
            ) || key.starts_with("LC_")
        })
        .collect();
    allowed.extend([
        ("PATH".into(), path.to_owned()),
        ("HOME".into(), home.as_os_str().to_owned()),
        ("TASKDUO_AUTONOMOUS".into(), "1".into()),
        ("TASKDUO_ATTEMPT_ID".into(), attempt_id.into()),
        ("TASKDUO_LEASE_MODE".into(), "v2".into()),
    ]);
    if let Some(token) = attempt_scope_token {
        allowed.insert("TASKDUO_ATTEMPT_TOKEN".into(), token.into());
    }
    allowed
}

fn effort_value(effort: &str) -> bool {
    matches!(effort, "low" | "medium" | "high" | "xhigh" | "max")
}

fn model_id(model: &str) -> bool {
    model.len() <= 256
        && model
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'/' | b'-'))
}

fn sanitize_model(runner: &str, raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = raw else { return Ok(None) };
    let model = raw.trim();
    let (base, annotation) = model
        .strip_suffix(')')
        .and_then(|model| model.rsplit_once('('))
        .map_or((model, None), |(base, annotation)| {
            (base.trim_end(), Some(annotation.trim()))
        });
    let selected = match annotation {
        Some(suffix) if effort_value(&suffix.to_ascii_lowercase()) => {
            if runner == "antigravity" {
                format!(
                    "{}-{}",
                    base.to_ascii_lowercase().replace([' ', '.'], "-"),
                    suffix.to_ascii_lowercase()
                )
            } else {
                base.to_owned()
            }
        }
        Some(identifier) if model_id(identifier) => identifier.to_owned(),
        _ => model
            .split_once('\t')
            .or_else(|| model.split_once("  "))
            .filter(|(first, _)| model_id(first.trim()))
            .map_or(model, |(first, _)| first.trim())
            .to_owned(),
    };
    if selected.is_empty()
        || selected.eq_ignore_ascii_case("default")
        || selected.eq_ignore_ascii_case("auto")
    {
        return Ok(None);
    }
    if !model_id(&selected) {
        return Err("Invalid runner model identifier".into());
    }
    Ok(Some(selected))
}

struct CommandPlan<'a> {
    binaries: &'static [&'static str],
    args: Vec<OsString>,
    stdin_input: Option<&'a str>,
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

fn command_plan<'a>(
    request: &'a LeasedAgentRunRequest,
    cwd: &Path,
    home: &Path,
) -> Result<CommandPlan<'a>, String> {
    let runner_id = request.runner_id.trim().to_ascii_lowercase();
    let runner = match runner_id.as_str() {
        "agy" => "antigravity",
        "claude-code" => "claude",
        "kiro-cli" => "kiro",
        runner => runner,
    };
    let (binaries, prefix): (&[_], &[_]) = match runner {
        "antigravity" => (&["agy"], &[]),
        "claude" => (
            &["claude"],
            &[
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--dangerously-skip-permissions",
            ],
        ),
        "codex" => (
            &["codex"],
            &[
                "exec",
                "--json",
                "--dangerously-bypass-approvals-and-sandbox",
            ],
        ),
        "kiro" => (
            &["kiro-cli", "kiro"],
            &["chat", "--no-interactive", "--trust-all-tools"],
        ),
        _ => return Err("UNSUPPORTED_RUNNER: expected a built-in runner".into()),
    };
    let model = sanitize_model(runner, request.model.as_deref())?;
    let effort = request
        .effort
        .as_ref()
        .map(|effort| effort.to_ascii_lowercase());
    if effort.as_deref().is_some_and(|value| !effort_value(value)) {
        return Err("Invalid runner effort".into());
    }
    let mut args: Vec<OsString> = prefix.iter().map(OsString::from).collect();
    if runner == "antigravity" && !same_path(cwd, home) {
        args.extend([OsString::from("--add-dir"), cwd.as_os_str().to_owned()]);
    } else if runner == "codex" {
        args.extend([OsString::from("-C"), cwd.as_os_str().to_owned()]);
    }
    if let Some(model) = &model {
        args.extend([
            OsString::from(if runner == "codex" { "-m" } else { "--model" }),
            model.into(),
        ]);
    }
    if runner == "antigravity" {
        if let Some(effort) = effort.filter(|_| {
            !model
                .as_deref()
                .and_then(|model| model.rsplit_once('-'))
                .is_some_and(|(_, suffix)| effort_value(suffix))
        }) {
            args.extend([OsString::from("--effort"), effort.into()]);
        }
        args.extend(
            [
                "--dangerously-skip-permissions",
                "--output-format",
                "stream-json",
                "--print",
            ]
            .map(OsString::from),
        );
        let prompt = if request.prompt.starts_with('-') {
            format!(" {}", request.prompt)
        } else {
            request.prompt.clone()
        };
        args.push(prompt.into());
    } else if runner == "codex" {
        args.push("-".into());
    }
    Ok(CommandPlan {
        binaries,
        args,
        stdin_input: (runner != "antigravity").then_some(&request.prompt),
    })
}

fn validate_timeout(timeout: Option<f64>) -> Result<Duration, String> {
    let timeout = timeout
        .map_or(Ok(DEFAULT_TIMEOUT), Duration::try_from_secs_f64)
        .map_err(|_| "Invalid attempt timeout")?;
    if timeout > MAX_ATTEMPT_DEADLINE {
        return Err("Invalid attempt timeout".into());
    }
    Ok(timeout)
}

fn prepare_and_run(
    entry: &AttemptEntry,
    request: LeasedAgentRunRequest,
    home: PathBuf,
) -> Result<LeasedAgentRunResult, String> {
    if let Some(reason) = entry.lock().unwrap().stop_reason() {
        return Ok(LeasedAgentRunResult::skipped(reason));
    }
    let timeout = validate_timeout(request.timeout_sec)?;
    let cwd = resolve_cwd(&home, request.working_dir.as_deref())?;
    let canonical_home = home.canonicalize().unwrap_or_else(|_| home.clone());
    let plan = command_plan(&request, &cwd, &canonical_home)?;
    let search = host_search_path(&home);
    let suffixes = executable_suffixes(cfg!(windows), plan.stdin_input.is_some());
    let executable = resolve_executable(&search, plan.binaries, suffixes)?;
    let path = env::join_paths(search).map_err(|_| "Invalid host PATH")?;
    let mut command = Command::new(executable);
    command
        .args(plan.args)
        .current_dir(cwd)
        .env_clear()
        .envs(child_env(
            env::vars_os(),
            &home,
            &path,
            &request.attempt_id,
            request.attempt_scope_token.as_deref(),
        ));
    run_process(
        entry,
        command,
        plan.stdin_input.map(str::to_owned),
        Some(timeout),
    )
    .map_err(|error| error.to_string())
}

fn run_process(
    entry: &AttemptEntry,
    command: Command,
    stdin: Option<String>,
    timeout: Option<Duration>,
) -> io::Result<LeasedAgentRunResult> {
    let io = {
        let mut attempt = entry.lock().unwrap();
        attempt.hard_deadline = timeout
            .map(|duration| {
                Instant::now().checked_add(duration).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "Invalid attempt timeout")
                })
            })
            .transpose()?;
        if let Some(reason) = attempt.stop_reason() {
            return Ok(LeasedAgentRunResult::skipped(reason));
        }
        if attempt.lease.epoch <= epoch_ms() {
            return Ok(LeasedAgentRunResult::skipped(StopReason::Watchdog));
        }
        let (process, output) = Process::spawn(command, stdin)?;
        attempt.process = Some(process);
        output
    };
    join_process(entry, io)
}

fn join_process(entry: &AttemptEntry, output: ProcessIo) -> io::Result<LeasedAgentRunResult> {
    loop {
        let mut attempt = entry.lock().unwrap();
        let reason = attempt.stop_reason();
        let process = attempt
            .process
            .as_mut()
            .expect("attempt process was registered");
        let exited = if reason.is_some() {
            Ok(true)
        } else {
            process.has_exited()
        };
        if matches!(exited, Ok(false)) {
            drop(attempt);
            thread::sleep(PROCESS_POLL_INTERVAL);
            continue;
        }
        let mut process = attempt.process.take().unwrap();
        attempt.exited = true;
        drop(attempt);
        let status = process.terminate_and_reap();
        let (stdout, stderr, stdin_error) = output.finish();
        exited?;
        let status = status?;
        return Ok(LeasedAgentRunResult {
            exit_code: status.code(),
            signal: process::exit_signal(&status),
            stop_reason: reason.unwrap_or(StopReason::Normal),
            stdout,
            stderr,
            stdin_error,
        });
    }
}

#[tauri::command]
pub(crate) fn validate_leased_working_directory(
    app: tauri::AppHandle,
    working_dir: String,
) -> bool {
    app.path()
        .home_dir()
        .ok()
        .is_some_and(|home| resolve_cwd(&home, Some(&working_dir)).is_ok())
}

#[tauri::command]
pub(crate) async fn run_leased_agent_attempt(
    app: tauri::AppHandle,
    attempts: tauri::State<'_, ActiveAttempts>,
    request: LeasedAgentRunRequest,
) -> Result<LeasedAgentRunResult, String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let attempt_id = request.attempt_id.clone();
    let entry = attempts.register(
        &attempt_id,
        &request.lease_token,
        request.lease_expires_at_ms,
    )?;
    let registration = AttemptRegistration {
        attempts: attempts.inner().clone(),
        id: attempt_id,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _registration = registration;
        prepare_and_run(&entry, request, home)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn extend_leased_agent_attempt(
    attempts: tauri::State<'_, ActiveAttempts>,
    attempt_id: String,
    lease_token: String,
    lease_expires_at_ms: u64,
) -> bool {
    attempts.extend(&attempt_id, &lease_token, lease_expires_at_ms)
}

#[tauri::command]
pub(crate) fn cancel_leased_agent_attempt(
    attempts: tauri::State<'_, ActiveAttempts>,
    attempt_id: String,
    lease_token: String,
    reason: StopReason,
) -> bool {
    attempts.cancel(&attempt_id, &lease_token, reason)
}

#[cfg(test)]
mod tests;
