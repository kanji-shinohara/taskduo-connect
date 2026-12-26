mod agent_execution;
mod system_resources;

use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    Manager,
};
use tauri_plugin_shell::ShellExt;
use tiny_http::{Response, Server};
use url::Url;

// Allow the SDK poll (10 seconds) and shutdown finish retries (5 seconds) to drain.
const APP_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
enum ShutdownPhase {
    #[default]
    Idle,
    Pending(mpsc::Sender<()>),
    Confirmed,
}

#[derive(Default)]
struct AppShutdown(Mutex<ShutdownPhase>);

impl AppShutdown {
    fn begin(&self) -> Option<mpsc::Receiver<()>> {
        let mut phase = self.0.lock().unwrap();
        if !matches!(*phase, ShutdownPhase::Idle) {
            return None;
        }
        let (send, receive) = mpsc::channel();
        *phase = ShutdownPhase::Pending(send);
        Some(receive)
    }

    fn confirm(&self) {
        let mut phase = self.0.lock().unwrap();
        if let ShutdownPhase::Pending(send) = &*phase {
            let _ = send.send(());
            *phase = ShutdownPhase::Confirmed;
        }
    }
}

#[tauri::command]
fn confirm_app_shutdown(window: tauri::WebviewWindow, shutdown: tauri::State<'_, AppShutdown>) {
    if window.label() == "main" {
        shutdown.confirm();
    }
}

fn request_app_shutdown(app: &tauri::AppHandle) {
    let Some(confirmation) = app.state::<AppShutdown>().begin() else {
        return;
    };
    let request_sent = app.get_webview_window("main").is_some_and(|window| {
        window
            .eval("window.dispatchEvent(new CustomEvent('taskduo:shutdown-request'))")
            .is_ok()
    });
    let app = app.clone();
    std::thread::spawn(move || {
        if request_sent {
            let _ = confirmation.recv_timeout(APP_SHUTDOWN_TIMEOUT);
        }
        app.state::<agent_execution::ActiveAttempts>().shutdown();
        app.exit(0);
    });
}

#[cfg(test)]
#[test]
fn app_shutdown_ignores_unsolicited_confirmations_and_duplicate_requests() {
    let shutdown = AppShutdown::default();
    shutdown.confirm();
    let waiter = shutdown.begin().unwrap();
    assert_eq!(waiter.try_recv(), Err(mpsc::TryRecvError::Empty));
    assert!(shutdown.begin().is_none());
    shutdown.confirm();
    assert_eq!(waiter.recv_timeout(Duration::ZERO), Ok(()));
    assert!(shutdown.begin().is_none());
}

#[derive(Clone, Copy)]
struct AgentTrayLabels {
    login_server: &'static str,
    login_agy: &'static str,
    login_claude: &'static str,
    login_codex: &'static str,
    login_kiro: &'static str,
    settings: &'static str,
    quit: &'static str,
}

fn get_agent_tray_labels(locale: &str) -> AgentTrayLabels {
    let loc = locale.to_lowercase();
    if loc.starts_with("ja") {
        AgentTrayLabels {
            login_server: "TaskDuo サーバーにワンクリックログイン",
            login_agy: "Antigravity (agy) にログイン",
            login_claude: "Claude Code にログイン",
            login_codex: "Codex CLI にログイン",
            login_kiro: "Kiro CLI にログイン",
            settings: "設定・ステータスを開く...",
            quit: "TaskDuo Agent を終了",
        }
    } else if loc.starts_with("zh") {
        AgentTrayLabels {
            login_server: "一键登录 TaskDuo 服务器",
            login_agy: "登录 Antigravity (agy)",
            login_claude: "登录 Claude Code",
            login_codex: "登录 Codex CLI",
            login_kiro: "登录 Kiro CLI",
            settings: "打开设置与状态...",
            quit: "退出 TaskDuo Agent",
        }
    } else if loc.starts_with("ko") {
        AgentTrayLabels {
            login_server: "TaskDuo 서버 원클릭 로그인",
            login_agy: "Antigravity (agy) 로그인",
            login_claude: "Claude Code 로그인",
            login_codex: "Codex CLI 로그인",
            login_kiro: "Kiro CLI 로그인",
            settings: "설정 및 상태 열기...",
            quit: "TaskDuo Agent 종료",
        }
    } else if loc.starts_with("fr") {
        AgentTrayLabels {
            login_server: "Connexion en un clic au serveur TaskDuo",
            login_agy: "Se connecter à Antigravity (agy)",
            login_claude: "Se connecter à Claude Code",
            login_codex: "Se connecter à Codex CLI",
            login_kiro: "Se connecter à Kiro CLI",
            settings: "Paramètres...",
            quit: "Quitter TaskDuo Agent",
        }
    } else {
        AgentTrayLabels {
            login_server: "One-Click Login to TaskDuo Server",
            login_agy: "Log in to Antigravity (agy)",
            login_claude: "Log in to Claude Code",
            login_codex: "Log in to Codex CLI",
            login_kiro: "Log in to Kiro CLI",
            settings: "Settings...",
            quit: "Quit TaskDuo Agent",
        }
    }
}

fn detect_system_locale() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("defaults")
            .args(["read", "-g", "AppleLocale"])
            .output()
        {
            if let Ok(locale) = String::from_utf8(output.stdout) {
                let trimmed = locale.trim().to_string();
                if !trimmed.is_empty() {
                    return trimmed;
                }
            }
        }
    }

    if let Ok(lang) = std::env::var("LC_ALL")
        .or_else(|_| std::env::var("LC_MESSAGES"))
        .or_else(|_| std::env::var("LANG"))
    {
        return lang;
    }

    "ja".to_string()
}

fn generate_csrf_state() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 16];
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut buf).is_ok() {
                return buf.iter().map(|b| format!("{:02x}", b)).collect();
            }
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("state_{:032x}_{}", nanos, std::process::id())
}

fn resolve_python_binary() -> &'static str {
    #[cfg(unix)]
    {
        if std::path::Path::new("/usr/bin/python3").exists() {
            return "/usr/bin/python3";
        }
        "python3"
    }
    #[cfg(not(unix))]
    {
        "python"
    }
}

#[cfg(unix)]
const CLI_LOGIN_PY_SCRIPT: &str = r#"
import glob, json, os, pty, re, select, shutil, struct, subprocess, sys, termios, fcntl, time

agent = (sys.argv[1] if len(sys.argv) > 1 else "agy").strip().lower()
nvm_bins = sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin")), reverse=True)
extra = nvm_bins + [
    os.path.expanduser("~/.local/bin"),
    os.path.expanduser("~/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    os.path.expanduser("~/.cargo/bin"),
]
os.environ["PATH"] = os.pathsep.join(extra) + os.pathsep + os.environ.get("PATH", "")

def notify(msg, title="TaskDuo Agent", sub=""):
    if sys.platform != "darwin":
        return
    osa = shutil.which("osascript")
    if not osa:
        return
    m = msg.replace('"', '\\"')
    t = title.replace('"', '\\"')
    s = sub.replace('"', '\\"')
    sc = f'display notification "{m}" with title "{t}"' + (f' subtitle "{s}"' if s else "")
    subprocess.run([osa, "-e", sc])

def clear_alert(key):
    sf = os.path.expanduser("~/.taskduo/credit_monitor_auth_alerts.json")
    if not os.path.exists(sf):
        return
    try:
        with open(sf, "r", encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, dict) and key in d:
            d.pop(key, None)
            with open(sf, "w", encoding="utf-8") as f:
                json.dump(d, f)
    except Exception:
        pass

def clean_ansi(text):
    text = re.sub(r"\x1B\[(\d*)C", lambda m: " " * (int(m.group(1)) if m.group(1) else 1), text)
    text = re.sub(r"(?:\x1B[@-_][0-?]*[ -/]*[@-~])", "", text)
    return re.sub(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]", "", text)

if agent in ("agy", "antigravity"):
    key, label, bin_name, args = "agy", "Antigravity (agy)", "agy", []
elif agent in ("claude", "claude-code"):
    key, label, bin_name, args = "claude", "Claude Code", "claude", ["auth", "login"]
elif agent in ("codex", "codex-cli"):
    key, label, bin_name, args = "codex", "Codex CLI", "codex", ["login"]
else:
    key, label, bin_name, args = "kiro", "Kiro CLI", "kiro-cli", ["login", "--license", "free"]

bin_path = shutil.which(bin_name)
if not bin_path and key == "kiro" and sys.platform == "darwin" and os.path.exists("/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli"):
    bin_path = "/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli"

if not bin_path:
    notify(f"{label} が見つかりません", "TaskDuo Agent: ログインエラー", label)
    sys.exit(1)

clear_alert(key)
notify(f"{label} のログイン処理を起動しています...", "TaskDuo Agent: ワンクリックログイン", label)

master, slave = pty.openpty()
ws = struct.pack("HHHH", 100, 120, 0, 0)
fcntl.ioctl(slave, termios.TIOCSWINSZ, ws)
fcntl.ioctl(master, termios.TIOCSWINSZ, ws)
env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["HOME"] = os.path.expanduser("~")
env.pop("BROWSER", None)

proc = subprocess.Popen([bin_path] + args, stdin=slave, stdout=slave, stderr=slave, close_fds=True, cwd=env["HOME"], env=env)
os.close(slave)

buf = b""
t0 = time.time()
sent_enter = False
authed = False

try:
    while time.time() - t0 < 120:
        r, _, _ = select.select([master], [], [], 0.25)
        if r:
            try:
                c = os.read(master, 4096)
                if c:
                    buf += c
            except OSError:
                pass
        cleaned = clean_ansi(buf.decode("utf-8", "ignore"))
        low = cleaned.lower()
        if key == "agy":
            if "? for shortcuts" in low or "models & quota" in low:
                authed = True
                try:
                    os.write(master, b"\x1b\x1b")
                    time.sleep(0.1)
                    os.write(master, b"/exit\r")
                except Exception:
                    pass
                break
            if ("select login method" in low or "1. google oauth" in low) and not sent_enter:
                time.sleep(0.3)
                os.write(master, b"\r")
                sent_enter = True
        else:
            if ("press enter" in low or "select login method" in low or "choose a way to sign in" in low) and not sent_enter:
                time.sleep(0.3)
                os.write(master, b"\r")
                sent_enter = True
            if "successfully logged in" in low or "login successful" in low or "logged in as" in low or "authentication complete" in low:
                authed = True
                break
        if proc.poll() is not None:
            if proc.returncode == 0:
                authed = True
            break
finally:
    try:
        os.close(master)
    except Exception:
        pass
    if proc.poll() is None:
        proc.terminate()

clear_alert(key)
if authed:
    notify(f"{label} のログインが完了しました！", "TaskDuo Agent: ログイン完了", label)
"#;

fn spawn_cli_login_in_background(agent: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        let agent_owned = agent.to_string();
        std::thread::spawn(move || {
            let python_bin = resolve_python_binary();
            let _ = std::process::Command::new(python_bin)
                .args(["-c", CLI_LOGIN_PY_SCRIPT, &agent_owned])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
        });
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = agent;
        Err("Interactive PTY CLI login is only supported on macOS and Linux (Unix). Please run the CLI login command in your terminal.".to_string())
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedAgentConfig {
    server_url: String,
    api_key: String,
    worker_name: String,
    #[serde(default)]
    max_concurrency: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct AuthStatusItem {
    pub installed: Option<bool>,
    pub authenticated: bool,
    #[serde(alias = "needsLogin")]
    pub needs_login: bool,
    pub connected: Option<bool>,
    pub online: Option<bool>,
    pub url: Option<String>,
    pub worker_name: Option<String>,
    pub detail: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct AllAuthStatuses {
    pub server: AuthStatusItem,
    pub agy: AuthStatusItem,
    pub claude: AuthStatusItem,
    pub codex: AuthStatusItem,
    pub kiro: AuthStatusItem,
}

fn build_credit_monitor_script_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(scripts_dir) = std::env::var("TASKDUO_SCRIPTS_DIR") {
        let trimmed = scripts_dir.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed).join("credit_monitor.py"));
        }
    }
    if let Some(res_dir) = resource_dir {
        candidates.push(res_dir.join("scripts").join("credit_monitor.py"));
        candidates.push(res_dir.join("credit_monitor.py"));
    }
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            candidates.push(exe_dir.join("scripts").join("credit_monitor.py"));
            candidates.push(exe_dir.join("credit_monitor.py"));
        }
    }
    #[cfg(target_os = "macos")]
    candidates.push(PathBuf::from(
        "/Applications/TaskDuo.app/Contents/MacOS/scripts/credit_monitor.py",
    ));
    candidates
}

fn query_auth_statuses(resource_dir: Option<&Path>) -> AllAuthStatuses {
    let python_bin = resolve_python_binary();

    for s_path in build_credit_monitor_script_candidates(resource_dir) {
        if s_path.exists() {
            if let Ok(output) = std::process::Command::new(python_bin)
                .arg(&s_path)
                .arg("--auth-status")
                .output()
            {
                if output.status.success() {
                    if let Ok(statuses) = serde_json::from_slice::<AllAuthStatuses>(&output.stdout) {
                        return statuses;
                    }
                }
            }
        }
    }

    // Fallback based on files
    let cfg = get_initial_agent_config();
    let server_auth = !cfg.api_key.trim().is_empty();

    let mut st = AllAuthStatuses::default();
    st.server = AuthStatusItem {
        installed: Some(true),
        authenticated: server_auth,
        needs_login: !server_auth,
        connected: Some(server_auth),
        online: Some(server_auth),
        url: Some(cfg.server_url),
        worker_name: Some(cfg.worker_name),
        detail: if server_auth {
            "認証済み (API Key 取得完了)".to_string()
        } else {
            "未認証 (ログインが必要です)".to_string()
        },
    };
    st.agy = AuthStatusItem {
        installed: Some(true),
        authenticated: true,
        needs_login: false,
        connected: None,
        online: None,
        url: None,
        worker_name: None,
        detail: "Antigravity ログイン済み".to_string(),
    };
    st.claude = AuthStatusItem {
        installed: Some(true),
        authenticated: true,
        needs_login: false,
        connected: None,
        online: None,
        url: None,
        worker_name: None,
        detail: "Claude Code ログイン済み".to_string(),
    };
    st.codex = AuthStatusItem {
        installed: Some(true),
        authenticated: true,
        needs_login: false,
        connected: None,
        online: None,
        url: None,
        worker_name: None,
        detail: "Codex CLI ログイン済み".to_string(),
    };
    st.kiro = AuthStatusItem {
        installed: Some(true),
        authenticated: true,
        needs_login: false,
        connected: None,
        online: None,
        url: None,
        worker_name: None,
        detail: "Kiro CLI ログイン済み".to_string(),
    };
    st
}

#[tauri::command]
fn get_auth_statuses(app: tauri::AppHandle) -> AllAuthStatuses {
    let resource_dir = app.path().resource_dir().ok();
    query_auth_statuses(resource_dir.as_deref())
}

fn get_config_file_path() -> Option<PathBuf> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()?;
    let dir = PathBuf::from(home).join(".taskduo");
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("agent_config.json"))
}

fn read_worker_launch_agent_env() -> (Option<String>, Option<String>, Option<String>) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let plist_path = PathBuf::from(home)
                .join("Library")
                .join("LaunchAgents")
                .join("com.taskduo.worker.plist");
            if plist_path.exists() {
                if let Ok(output) = std::process::Command::new("plutil")
                    .args(["-convert", "json", "-o", "-"])
                    .arg(&plist_path)
                    .output()
                {
                    if output.status.success() {
                        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&output.stdout)
                        {
                            let env_obj = val.get("EnvironmentVariables");
                            let url = env_obj
                                .and_then(|e| e.get("TASKDUO_API_URL"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let name = env_obj
                                .and_then(|e| e.get("TASKDUO_WORKER_NAME"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let mut key = env_obj
                                .and_then(|e| e.get("TASKDUO_API_KEY"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());

                            if key.as_deref().unwrap_or("").is_empty() {
                                if let Some(prog_args) =
                                    val.get("ProgramArguments").and_then(|v| v.as_array())
                                {
                                    let args_str: Vec<String> = prog_args
                                        .iter()
                                        .filter_map(|item| item.as_str().map(|s| s.to_string()))
                                        .collect();
                                    if let Some(sep_pos) = args_str.iter().position(|a| a == "--") {
                                        if sep_pos > 1
                                            && args_str[..sep_pos]
                                                .iter()
                                                .any(|a| a == "--credential")
                                        {
                                            let mut cmd = std::process::Command::new(&args_str[0]);
                                            cmd.args(&args_str[1..=sep_pos]);
                                            cmd.args([
                                                "/usr/bin/python3",
                                                "-c",
                                                "import os; print(os.environ.get('TASKDUO_API_KEY', ''))",
                                            ]);
                                            if let Ok(k_out) = cmd.output() {
                                                if k_out.status.success() {
                                                    let resolved =
                                                        String::from_utf8_lossy(&k_out.stdout)
                                                            .trim()
                                                            .to_string();
                                                    if !resolved.is_empty() {
                                                        key = Some(resolved);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            return (url, name, key);
                        }
                    }
                }
            }
        }
    }
    (None, None, None)
}

#[tauri::command]
fn get_initial_agent_config() -> PersistedAgentConfig {
    let mut cfg = PersistedAgentConfig::default();

    if let Some(path) = get_config_file_path() {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(parsed) = serde_json::from_str::<PersistedAgentConfig>(&raw) {
                cfg = parsed;
            }
        }
    }

    let (plist_url, plist_name, plist_key) = read_worker_launch_agent_env();
    let mut should_persist = false;

    if let Some(ref p_url) = plist_url {
        let trimmed_p_url = p_url.trim();
        if !trimmed_p_url.is_empty() && cfg.server_url.trim() != trimmed_p_url {
            cfg.server_url = trimmed_p_url.to_string();
            should_persist = true;
        }
    }

    if cfg.server_url.trim().is_empty() {
        cfg.server_url = std::env::var("TASKDUO_API_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or(plist_url)
            .unwrap_or_else(|| "http://localhost:43000".to_string());
    }

    if let Some(ref p_name) = plist_name {
        let trimmed_p_name = p_name.trim();
        if !trimmed_p_name.is_empty() && cfg.worker_name.trim() != trimmed_p_name {
            cfg.worker_name = trimmed_p_name.to_string();
            should_persist = true;
        }
    }

    if cfg.worker_name.trim().is_empty() || cfg.worker_name.starts_with("Local-Agent-") {
        cfg.worker_name = std::env::var("TASKDUO_WORKER_NAME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or(plist_name)
            .unwrap_or_else(get_hostname);
    }

    if cfg.api_key.trim().is_empty() {
        if let Some(k) = std::env::var("TASKDUO_API_KEY")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or(plist_key)
        {
            cfg.api_key = k;
            should_persist = true;
        }
    }

    if cfg.max_concurrency.is_none() {
        if let Ok(raw) = std::env::var("TASKDUO_WORKER_MAX_CONCURRENCY") {
            if let Ok(parsed) = raw.trim().parse::<u32>() {
                cfg.max_concurrency = Some(parsed.clamp(1, 8));
            }
        }
    } else if let Some(value) = cfg.max_concurrency {
        cfg.max_concurrency = Some(value.clamp(1, 8));
    }

    if should_persist && !cfg.api_key.trim().is_empty() {
        let _ = save_agent_config(
            cfg.server_url.clone(),
            cfg.api_key.clone(),
            cfg.worker_name.clone(),
            cfg.max_concurrency,
        );
    }

    cfg
}

#[tauri::command]
fn save_agent_config(
    server_url: String,
    api_key: String,
    worker_name: String,
    max_concurrency: Option<u32>,
) -> Result<(), String> {
    if let Some(path) = get_config_file_path() {
        let cfg = PersistedAgentConfig {
            server_url,
            api_key,
            worker_name,
            max_concurrency: max_concurrency.map(|v| v.clamp(1, 8)),
        };
        let json = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn login_cli_agent(agent: String) -> Result<String, String> {
    spawn_cli_login_in_background(&agent)?;
    Ok(agent)
}

const SERVER_QUICK_LOGIN_PY_SCRIPT: &str = r#"
import json, os, shutil, subprocess, sys, urllib.request
from datetime import datetime

api_url = (sys.argv[1] if len(sys.argv) > 1 else "").strip().rstrip("/")
worker_name = (sys.argv[2] if len(sys.argv) > 2 else "local-agent").strip() or "local-agent"
silent = (sys.argv[3] if len(sys.argv) > 3 else "0") == "1"

def notify(msg, title="TaskDuo Agent"):
    if silent or sys.platform != "darwin":
        return
    osa = shutil.which("osascript")
    if osa:
        m = msg.replace('"', '\\"')
        t = title.replace('"', '\\"')
        subprocess.run([osa, "-e", f'display notification "{m}" with title "{t}"'])

if not api_url:
    sys.exit(1)

try:
    req1 = urllib.request.Request(
        f"{api_url}/api/auth/quick-login",
        data=b"{}",
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req1, timeout=8) as r1:
        d1 = json.loads(r1.read().decode("utf-8"))
    token = d1.get("token")
    if not token:
        sys.exit(2)

    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    body2 = json.dumps({"name": f"TaskDuo Agent ({worker_name}) - {ts}"}).encode("utf-8")
    req2 = urllib.request.Request(
        f"{api_url}/api/apikeys",
        data=body2,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req2, timeout=8) as r2:
        d2 = json.loads(r2.read().decode("utf-8"))
    api_key = d2.get("key")
    if not api_key:
        sys.exit(3)

    cfg_dir = os.path.expanduser("~/.taskduo")
    os.makedirs(cfg_dir, exist_ok=True)
    cfg_path = os.path.join(cfg_dir, "agent_config.json")
    with open(cfg_path, "w", encoding="utf-8") as f:
        json.dump(
            {"serverUrl": api_url, "apiKey": api_key, "workerName": worker_name},
            f,
            indent=2,
        )
    notify("TaskDuo サーバーへのワンクリックログインが完了しました！", "TaskDuo Agent: ログイン完了")
    print(api_key)
except Exception as e:
    sys.stderr.write(str(e))
    sys.exit(1)
"#;

fn run_server_quick_login_sync(
    api_url: &str,
    worker_name: &str,
    silent: bool,
) -> Result<String, String> {
    let python_bin = resolve_python_binary();

    // 1. First check if LaunchAgent / Keychain already has a valid TASKDUO_API_KEY
    let (_, _, plist_key) = read_worker_launch_agent_env();
    if let Some(existing_key) = plist_key.filter(|k| !k.trim().is_empty()) {
        let existing_max = get_initial_agent_config().max_concurrency;
        let _ = save_agent_config(
            api_url.to_string(),
            existing_key.clone(),
            worker_name.to_string(),
            existing_max,
        );
        if !silent {
            #[cfg(target_os = "macos")]
            {
                let _ = std::process::Command::new("osascript")
                    .args([
                        "-e",
                        "display notification \"TaskDuo サーバーへのワンクリックログインが完了しました！\" with title \"TaskDuo Agent: ログイン完了\"",
                    ])
                    .output();
            }
        }
        return Ok(existing_key);
    }

    // 2. Otherwise attempt server quick-login endpoint
    let output = std::process::Command::new(python_bin)
        .args([
            "-c",
            SERVER_QUICK_LOGIN_PY_SCRIPT,
            api_url,
            worker_name,
            if silent { "1" } else { "0" },
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        let key = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !key.is_empty() {
            return Ok(key);
        }
    }
    Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

#[tauri::command]
async fn login_server_one_click(
    app: tauri::AppHandle,
    api_url: String,
    worker_name: String,
    silent: Option<bool>,
) -> Result<String, String> {
    let is_silent = silent.unwrap_or(false);
    let initial = get_initial_agent_config();
    let effective_url = if api_url.trim().is_empty() {
        initial.server_url
    } else {
        api_url.trim().to_string()
    };
    let effective_name = if worker_name.trim().is_empty() {
        initial.worker_name
    } else {
        worker_name.trim().to_string()
    };

    if let Ok(key) = run_server_quick_login_sync(&effective_url, &effective_name, is_silent) {
        return Ok(key);
    }

    if is_silent {
        return Err("Silent quick-login not available".to_string());
    }

    let key = login_via_browser(app, effective_url.clone()).await?;
    let _ = save_agent_config(
        effective_url,
        key.clone(),
        effective_name,
        initial.max_concurrency,
    );
    Ok(key)
}

#[tauri::command]
async fn login_via_browser(app: tauri::AppHandle, api_url: String) -> Result<String, String> {
    let mut port = 3100;
    let server = loop {
        match Server::http(format!("127.0.0.1:{}", port)) {
            Ok(s) => break s,
            Err(_) => {
                port += 1;
                if port > 3200 {
                    return Err("Failed to find open port".to_string());
                }
            }
        }
    };

    let state = generate_csrf_state();
    let login_url = format!(
        "{}/cli-login?port={}&state={}",
        api_url.trim_end_matches('/'),
        port,
        state
    );

    if let Err(e) = app.shell().open(&login_url, None) {
        return Err(format!("Failed to open browser: {}", e));
    }

    let start_time = std::time::Instant::now();
    let timeout = Duration::from_secs(120);

    loop {
        if start_time.elapsed() > timeout {
            return Err("Login timed out".to_string());
        }

        if let Ok(Some(request)) = server.recv_timeout(Duration::from_secs(1)) {
            let url_str = format!("http://localhost:{}{}", port, request.url());
            if let Ok(parsed_url) = Url::parse(&url_str) {
                if parsed_url.path() == "/callback" {
                    let mut api_key = None;
                    let mut received_state = None;
                    for (k, v) in parsed_url.query_pairs() {
                        if k == "apiKey" {
                            api_key = Some(v.into_owned());
                        } else if k == "state" {
                            received_state = Some(v.into_owned());
                        }
                    }

                    if received_state.as_deref() != Some(state.as_str()) {
                        let response =
                            Response::from_string("Error: Invalid or missing CSRF state")
                                .with_status_code(403);
                        let _ = request.respond(response);
                        continue;
                    }

                    if let Some(key) = api_key {
                        let html = r#"
                        <!DOCTYPE html>
                        <html lang="en">
                        <head>
                          <meta charset="utf-8">
                          <meta name="viewport" content="width=device-width, initial-scale=1">
                          <title>Login Successful / ログイン成功</title>
                          <style>
                            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; text-align: center; padding: 40px 20px; background-color: #f8fafc; color: #0f172a; margin: 0; }
                            .card { max-width: 480px; margin: 20px auto; background: white; padding: 36px 30px; border-radius: 16px; box-shadow: 0 10px 25px -5px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
                            .icon { width: 56px; height: 56px; border-radius: 50%; background: #dcfce7; color: #16a34a; display: inline-flex; align-items: center; justify-content: center; font-size: 28px; margin-bottom: 16px; }
                            h1 { font-size: 22px; font-weight: 700; color: #0f172a; margin: 0 0 10px; }
                            p { font-size: 14px; color: #64748b; line-height: 1.6; margin: 0 0 20px; }
                          </style>
                        </head>
                        <body>
                          <div class="card">
                            <div class="icon">✓</div>
                            <h1>ログインに成功しました！</h1>
                            <p>APIキーを取得しました。このタブを閉じて TaskDuo Agent に戻ってください。</p>
                          </div>
                        </body>
                        </html>
                        "#;
                        let response = Response::from_string(html).with_header(
                            tiny_http::Header::from_bytes(
                                &b"Content-Type"[..],
                                &b"text/html; charset=utf-8"[..],
                            )
                            .unwrap(),
                        );
                        let _ = request.respond(response);
                        return Ok(key);
                    } else {
                        let response =
                            Response::from_string("Error: Missing apiKey").with_status_code(400);
                        let _ = request.respond(response);
                    }
                } else {
                    let response = Response::from_string("Not Found").with_status_code(404);
                    let _ = request.respond(response);
                }
            }
        }
    }
}

#[tauri::command]
fn get_hostname() -> String {
    if let Ok(output) = std::process::Command::new("hostname").output() {
        if output.status.success() {
            let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "local-agent".to_string())
}

fn update_tray_menu_items(
    locale: &str,
    status: &AllAuthStatuses,
    login_server_i: &MenuItem<tauri::Wry>,
    login_agy_i: &MenuItem<tauri::Wry>,
    login_claude_i: &MenuItem<tauri::Wry>,
    login_codex_i: &MenuItem<tauri::Wry>,
    login_kiro_i: &MenuItem<tauri::Wry>,
) {
    let is_ja = locale.to_lowercase().starts_with("ja");

    // Server
    if status.server.needs_login {
        let text = if is_ja {
            "⚠️ TaskDuo サーバー: 未ログイン (クリックしてログイン)"
        } else {
            "⚠️ TaskDuo Server: Login Required (Click to login)"
        };
        let _ = login_server_i.set_text(text);
        let _ = login_server_i.set_enabled(true);
    } else if status.server.connected == Some(false) || status.server.online == Some(false) {
        let text = if is_ja {
            "⚠️ TaskDuo サーバー: オフライン / 未接続 (クリックして再接続)"
        } else {
            "⚠️ TaskDuo Server: Offline / Disconnected (Click to reconnect)"
        };
        let _ = login_server_i.set_text(text);
        let _ = login_server_i.set_enabled(true);
    } else {
        let text = if is_ja {
            "✓ TaskDuo サーバー: 接続済み (オンライン)"
        } else {
            "✓ TaskDuo Server: Connected (Online)"
        };
        let _ = login_server_i.set_text(text);
        let _ = login_server_i.set_enabled(false);
    }

    // Agy
    if status.agy.needs_login {
        let text = if is_ja {
            "⚠️ Antigravity: 要ログイン (クリックしてログイン)"
        } else {
            "⚠️ Antigravity: Login Required (Click to login)"
        };
        let _ = login_agy_i.set_text(text);
        let _ = login_agy_i.set_enabled(true);
    } else {
        let text = if is_ja {
            "✓ Antigravity: ログイン済み"
        } else {
            "✓ Antigravity: Logged In"
        };
        let _ = login_agy_i.set_text(text);
        let _ = login_agy_i.set_enabled(false);
    }

    // Claude
    if status.claude.needs_login {
        let text = if is_ja {
            "⚠️ Claude Code: 要ログイン (クリックしてログイン)"
        } else {
            "⚠️ Claude Code: Login Required (Click to login)"
        };
        let _ = login_claude_i.set_text(text);
        let _ = login_claude_i.set_enabled(true);
    } else {
        let text = if is_ja {
            "✓ Claude Code: ログイン済み"
        } else {
            "✓ Claude Code: Logged In"
        };
        let _ = login_claude_i.set_text(text);
        let _ = login_claude_i.set_enabled(false);
    }

    // Codex
    if status.codex.needs_login {
        let text = if is_ja {
            "⚠️ Codex CLI: 要ログイン (クリックしてログイン)"
        } else {
            "⚠️ Codex CLI: Login Required (Click to login)"
        };
        let _ = login_codex_i.set_text(text);
        let _ = login_codex_i.set_enabled(true);
    } else {
        let text = if is_ja {
            "✓ Codex CLI: ログイン済み"
        } else {
            "✓ Codex CLI: Logged In"
        };
        let _ = login_codex_i.set_text(text);
        let _ = login_codex_i.set_enabled(false);
    }

    // Kiro
    if status.kiro.needs_login {
        let text = if is_ja {
            "⚠️ Kiro CLI: 要ログイン (クリックしてログイン)"
        } else {
            "⚠️ Kiro CLI: Login Required (Click to login)"
        };
        let _ = login_kiro_i.set_text(text);
        let _ = login_kiro_i.set_enabled(true);
    } else {
        let text = if is_ja {
            "✓ Kiro CLI: ログイン済み"
        } else {
            "✓ Kiro CLI: Logged In"
        };
        let _ = login_kiro_i.set_text(text);
        let _ = login_kiro_i.set_enabled(false);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(agent_execution::ActiveAttempts::default())
        .manage(AppShutdown::default())
        .invoke_handler(tauri::generate_handler![
            login_via_browser,
            login_server_one_click,
            login_cli_agent,
            get_auth_statuses,
            get_hostname,
            get_initial_agent_config,
            save_agent_config,
            confirm_app_shutdown,
            system_resources::collect_system_resources,
            agent_execution::validate_leased_working_directory,
            agent_execution::run_leased_agent_attempt,
            agent_execution::extend_leased_agent_attempt,
            agent_execution::cancel_leased_agent_attempt
        ])
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_log::Builder::new().build())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let _ = window.hide();
                api.prevent_close();
            }
            _ => {}
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let locale = detect_system_locale();
            let labels = get_agent_tray_labels(&locale);

            // Auto-authenticate against TaskDuo server on startup if apiKey is not yet saved
            std::thread::spawn(|| {
                let cfg = get_initial_agent_config();
                if cfg.api_key.trim().is_empty() && !cfg.server_url.trim().is_empty() {
                    let _ = run_server_quick_login_sync(&cfg.server_url, &cfg.worker_name, true);
                }
            });

            let login_server_i = MenuItem::with_id(
                app,
                "login_server",
                labels.login_server,
                true,
                None::<&str>,
            )?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let login_agy_i =
                MenuItem::with_id(app, "login_agy", labels.login_agy, true, None::<&str>)?;
            let login_claude_i =
                MenuItem::with_id(app, "login_claude", labels.login_claude, true, None::<&str>)?;
            let login_codex_i =
                MenuItem::with_id(app, "login_codex", labels.login_codex, true, None::<&str>)?;
            let login_kiro_i =
                MenuItem::with_id(app, "login_kiro", labels.login_kiro, true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let settings_i =
                MenuItem::with_id(app, "settings", labels.settings, true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", labels.quit, true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &login_server_i,
                    &sep1,
                    &login_agy_i,
                    &login_claude_i,
                    &login_codex_i,
                    &login_kiro_i,
                    &sep2,
                    &settings_i,
                    &quit_i,
                ],
            )?;

            let server_item = login_server_i.clone();
            let agy_item = login_agy_i.clone();
            let claude_item = login_claude_i.clone();
            let codex_item = login_codex_i.clone();
            let kiro_item = login_kiro_i.clone();
            let loc_str = locale.clone();

            let resource_dir = app.path().resource_dir().ok();

            // Initial tray menu state update
            let initial_st = query_auth_statuses(resource_dir.as_deref());
            update_tray_menu_items(
                &loc_str,
                &initial_st,
                &server_item,
                &agy_item,
                &claude_item,
                &codex_item,
                &kiro_item,
            );

            // Periodic tray menu refresh thread (every 10 seconds)
            let refresh_resource_dir = resource_dir.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(10));
                let st = query_auth_statuses(refresh_resource_dir.as_deref());
                update_tray_menu_items(
                    &loc_str,
                    &st,
                    &server_item,
                    &agy_item,
                    &claude_item,
                    &codex_item,
                    &kiro_item,
                );
            });

            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon.png"))
                .expect("failed to load tray icon");

            let _tray = TrayIconBuilder::new()
                .icon(tray_icon)
                .icon_as_template(true)
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "login_server" => {
                        let app_handle = app.clone();
                        std::thread::spawn(move || {
                            let cfg = get_initial_agent_config();
                            if let Ok(_key) = run_server_quick_login_sync(
                                &cfg.server_url,
                                &cfg.worker_name,
                                false,
                            ) {
                                if let Some(window) = app_handle.get_webview_window("main") {
                                    let _ = window.eval(
                                        "window.dispatchEvent(new CustomEvent('taskduo-agent:config-reloaded'))",
                                    );
                                }
                            } else if let Some(window) = app_handle.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                                let _ = window.eval(
                                    "window.dispatchEvent(new CustomEvent('taskduo-agent:one-click-login'))",
                                );
                            }
                        });
                    }
                    "login_agy" => {
                        let _ = spawn_cli_login_in_background("agy");
                    }
                    "login_claude" => {
                        let _ = spawn_cli_login_in_background("claude");
                    }
                    "login_codex" => {
                        let _ = spawn_cli_login_in_background("codex");
                    }
                    "login_kiro" => {
                        let _ = spawn_cli_login_in_background("kiro");
                    }
                    "settings" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => request_app_shutdown(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<agent_execution::ActiveAttempts>().shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn credit_monitor_candidates_prefer_env_and_resource_dir_without_personal_paths() {
        let _guard = ENV_LOCK.lock().unwrap();
        let prev = std::env::var_os("TASKDUO_SCRIPTS_DIR");
        std::env::set_var("TASKDUO_SCRIPTS_DIR", "/tmp/custom-scripts");

        let res_dir = PathBuf::from("/tmp/tauri-resources");
        let candidates = build_credit_monitor_script_candidates(Some(&res_dir));

        assert_eq!(
            candidates.first(),
            Some(&PathBuf::from("/tmp/custom-scripts/credit_monitor.py"))
        );
        assert!(candidates.contains(&PathBuf::from("/tmp/tauri-resources/scripts/credit_monitor.py")));
        assert!(candidates.contains(&PathBuf::from("/tmp/tauri-resources/credit_monitor.py")));
        assert!(candidates.iter().all(|c| c.file_name().and_then(|n| n.to_str()) == Some("credit_monitor.py")));

        match prev {
            Some(v) => std::env::set_var("TASKDUO_SCRIPTS_DIR", v),
            None => std::env::remove_var("TASKDUO_SCRIPTS_DIR"),
        }
    }

    #[test]
    fn python_binary_and_csrf_state_are_valid() {
        let py = resolve_python_binary();
        assert!(!py.is_empty());
        let state = generate_csrf_state();
        assert!(!state.is_empty());
    }
}
