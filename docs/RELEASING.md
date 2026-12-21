# Versioning & Release Policy

This document describes the package inventory, versioning strategy, and release checks for **TaskDuo Connect**.

---

## Current Package Versions

| Package | Location | Current Version | Publish Target |
| :--- | :--- | :--- | :--- |
| `@taskduo/runner-core` | `packages/runner-core/package.json` | `0.1.0` | npm (public) |
| `@taskduo/sdk` | `packages/sdk/package.json` | `1.0.1` | npm (public) |
| `@taskduo/mcp-server` | `packages/mcp-server/package.json` | `1.0.1` | npm (public) |
| `@taskduo/worker` | `packages/worker/package.json` | `1.0.1` | npm (public) |
| `@taskduo/desktop-agent` | `packages/desktop-agent/package.json` | `1.0.1` (`private: true`) | Binary bundle (Tauri) |
| `task-duo-agent` (Tauri/Cargo) | `packages/desktop-agent/src-tauri/{tauri.conf.json,Cargo.toml}` | `0.1.0` | Desktop installer |

---

## Proposed Versioning Policy: Independent SemVer per Package

We recommend **independent Semantic Versioning (SemVer)** per package rather than strict monorepo lockstep versioning:

1. **Rationale**:
   - `@taskduo/runner-core` (`0.1.0`) is an evolving execution contract (`protocolVersion: 2`) still in `0.x` stabilization.
   - `@taskduo/sdk`, `@taskduo/mcp-server`, and `@taskduo/worker` (`1.0.1`) can release patch/minor/major updates independently based on public API changes.
   - `@taskduo/desktop-agent` ships native desktop installers (`tauri.conf.json` / `Cargo.toml`) whose release cadence does not need to force bumps on `@taskduo/sdk` or `@taskduo/mcp-server`.
   - *Alternative (Lockstep)*: Easier to reason about a single repo tag, but forces unnecessary version churn on unchanged npm packages and conflicts with keeping `@taskduo/runner-core` in `0.x` during protocol iteration.
2. **Immutability Rule**:
   - Never modify or re-publish versions that have already been published to npm or tagged in Git. Only bump versions for new unreleased changes.
3. **Desktop Agent Version Alignment (Pending Decision)**:
   - Currently `packages/desktop-agent/package.json` is `1.0.1` (`private: true`), while `packages/desktop-agent/src-tauri/tauri.conf.json` and `Cargo.toml` are `0.1.0`. Before cutting the first public binary release of `taskduo-agent`, decide whether to align `tauri.conf.json`/`Cargo.toml` to `1.0.1` or adopt an independent `0.x`/`1.x` binary version.

---

## Dependency & Publish-Order Risk (`@taskduo/runner-core`)

> [!WARNING]
> `@taskduo/sdk` (`1.0.1`), `@taskduo/worker` (`1.0.1`), and `@taskduo/desktop-agent` declare `"@taskduo/runner-core": "^0.1.0"` in `dependencies`.
>
> At the time of writing, `@taskduo/runner-core` (and the other `@taskduo/*` packages) are **not yet published on the public npm registry** (`npm view` returns 404). If `@taskduo/sdk` or `@taskduo/worker` is published to npm while `@taskduo/runner-core` remains unpublished, `npm install` will fail for external users with unresolved dependency errors.
>
> - **Required publish order**: Publish `@taskduo/runner-core` first, then `@taskduo/sdk`, then `@taskduo/mcp-server` and `@taskduo/worker`.
> - **0.x breaking-change risk**: Because SemVer treats `^0.1.0` as `>=0.1.0 <0.2.0`, any `0.2.0` bump in `@taskduo/runner-core` requires coordinated dependency range updates in `@taskduo/sdk`, `@taskduo/worker`, and `@taskduo/desktop-agent` (as well as any vendored tarball consumers such as TaskDuo Core).

---

## Pre-Release Verification Checklist

Run the following checks from the repository root before tagging or publishing:

```bash
npm install
npm run build
npm run typecheck
npm test
cargo metadata --no-deps --manifest-path packages/desktop-agent/src-tauri/Cargo.toml
cargo check --manifest-path packages/desktop-agent/src-tauri/Cargo.toml
```

Ensure zero private network addresses, local machine paths, or personal credentials appear in diffs (`git diff main`).
