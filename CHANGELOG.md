# Changelog

All notable changes to **TaskDuo Connect** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and package versioning follows the policy in [docs/RELEASING.md](docs/RELEASING.md).

## [Unreleased]

### Added
- **`@taskduo/runner-core` (`0.1.0`)**: Added zero-dependency execution contract (`protocolVersion: 2`), structured stream parser, observed failure facts extractor, built-in CLI command specs, and process-tree lifecycle helpers.
- **`@taskduo/desktop-agent`**: Added worker protocol v2 leased-attempt execution (`agent_execution` Rust module, `leasedAttemptLifetime`, `agentDaemon`), system tray localization (`ja`/`en`/`zh`/`ko`/`fr`), and product documentation (`packages/desktop-agent/README.md`).
- **Documentation**: Added root `CHANGELOG.md` and release/versioning policy (`docs/RELEASING.md`).

### Changed
- **`@taskduo/sdk`**, **`@taskduo/mcp-server`**, **`@taskduo/worker`**: Adopted `@taskduo/runner-core` and worker protocol v2 attempt contracts across client, MCP tools, and worker execution, and added `prepack` build hooks for npm packaging.
- **`@taskduo/desktop-agent`**: Unified `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml` at version `1.0.1`, updated Cargo/npm package metadata, and replaced the workstation placeholder in `App.tsx`.
- **Documentation**: Finalized independent SemVer policy, initial npm publish order (`@taskduo/runner-core` -> `@taskduo/sdk` -> `@taskduo/mcp-server` / `@taskduo/worker`), and synchronized package version tables in `README.md` and `docs/ja/README.md`.

### Fixed
- **`@taskduo/worker`**: Preserved `USER` and `LOGNAME` in minimal runtime environments for macOS Keychain-backed CLIs.

## [1.0.1]

### Added
- **`@taskduo/sdk`**: Added unit test suite for `TaskDuoClient` error handling and path validation.
- **`@taskduo/worker` / `@taskduo/sdk` / `@taskduo/mcp-server`**: Added dynamic skill runner registry, Codex quota synchronization, role subagent tools, and cross-platform CLI health probes with POSIX PTY fallback.
- **Initial Release**: Published open-source ecosystem structure for `@taskduo/sdk`, `@taskduo/mcp-server`, `@taskduo/worker`, and `@taskduo/desktop-agent`.

### Changed
- Synchronized SDK, MCP Server, Worker, and Desktop Agent with TaskDuo `v0.2.2`.
- Parallelized `credit_monitor.py` quota retrieval with extended timeout.

### Fixed
- **`@taskduo/sdk`**: Normalized `baseUrl` to strip optional `/mcp` suffix.
- **`@taskduo/worker`**: Queried user-scoped macOS Keychain accounts for Claude credentials, refined Kiro CLI login detection, and updated `agy` CLI flags (`-p`, `--dangerously-skip-permissions`).
