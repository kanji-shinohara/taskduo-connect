# TaskDuo Desktop Agent (`taskduo-agent`)

Cross-platform **Tauri 2.0** system tray companion application for [TaskDuo Connect](../../README.md).  
Runs quietly in the menu bar / system tray, connects to a TaskDuo server, monitors AI CLI authentication and quota status, and executes leased worker protocol v2 tasks locally.

---

## Features

- **System Tray / Menu Bar Integration**: Quick access to server login, AI CLI login (`agy`, `claude`, `codex`, `kiro`), settings, and agent status.
- **Worker Protocol v2 Execution**: Polls leased task attempts, validates working directories, supervises local CLI processes via `@taskduo/runner-core`, and streams execution logs to TaskDuo.
- **One-Click Server & CLI Authentication**: Supports server quick-login (`/api/auth/quick-login` with browser `/cli-login` fallback) and background CLI login flows.
- **Multi-Language UI**: Supports Japanese (`ja`), English (`en`), Simplified Chinese (`zh`), Korean (`ko`), and French (`fr`).

---

## Installation & Build from Source

### Prerequisites

- **Node.js**: `v20.0.0` or higher (`v22` recommended)
- **Rust**: Stable toolchain (`rustup`, `cargo`)
- **Tauri 2.0 System Dependencies**: See the [Tauri Prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS
- **Python 3** (optional/recommended for CLI login and quota helpers)

### Build & Run

From the repository root:

```bash
npm install
npm run build
```

Run the Desktop Agent in development mode or build a native bundle:

```bash
# Development mode (from packages/desktop-agent)
npx tauri dev

# Production desktop bundle (from packages/desktop-agent)
npx tauri build
```

---

## Configuration

Settings can be configured in the **TaskDuo Agent Settings** window, persisted in `~/.taskduo/agent_config.json`, or supplied via environment variables:

| Variable | Description | Default |
| :--- | :--- | :--- |
| `TASKDUO_API_URL` | Base URL of the TaskDuo server | `http://localhost:43000` |
| `TASKDUO_API_KEY` | Worker API key (`sk_...`) | *(Required; obtainable via 1-click login)* |
| `TASKDUO_WORKER_NAME` | Identifier shown for this agent node | System hostname |

---

## Supported Operating Systems & macOS-Only Features

TaskDuo Desktop Agent targets **macOS**, **Windows**, and **Linux** via Tauri 2.0.  
The core tray UI, configuration persistence, and worker protocol v2 execution work cross-platform, while the following integrations are **macOS-only**:

- **Menu Bar Accessory Mode**: Uses `macOSPrivateApi` and `ActivationPolicy::Accessory` so the app stays in the menu bar without appearing in the Dock.
- **LaunchAgent Environment Import**: Automatically reads `~/Library/LaunchAgents/com.taskduo.worker.plist` (via `plutil`) to inherit `TASKDUO_API_URL`, `TASKDUO_WORKER_NAME`, and `TASKDUO_API_KEY`.
- **System Locale Detection**: Queries `defaults read -g AppleLocale` before falling back to `LC_ALL` / `LC_MESSAGES` / `LANG`.
- **Desktop Notifications**: Uses `osascript` notifications during one-click server and CLI login flows.
- **Kiro CLI App Bundle Path**: Falls back to `/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli` when `kiro-cli` is not on `PATH`.

---

## License

Licensed under the [Apache License 2.0](../../LICENSE).
