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
| `task-duo-agent` (Tauri/Cargo) | `packages/desktop-agent/src-tauri/{tauri.conf.json,Cargo.toml}` | `1.0.1` | Desktop installer |

---

## Adopted Versioning Policy: Independent SemVer per Package

We adopt **independent Semantic Versioning (SemVer)** per package rather than strict monorepo lockstep versioning:

1. **Rationale**:
   - `@taskduo/runner-core` (`0.1.0`) is an evolving execution contract (`protocolVersion: 2`) still in `0.x` stabilization.
   - `@taskduo/sdk`, `@taskduo/mcp-server`, and `@taskduo/worker` (`1.0.1`) can release patch/minor/major updates independently based on public API changes.
   - `@taskduo/desktop-agent` ships native desktop installers (`tauri.conf.json` / `Cargo.toml`) whose release cadence does not need to force bumps on `@taskduo/sdk` or `@taskduo/mcp-server`.
   - *Alternative rejected (Lockstep)*: Easier to reason about a single repo tag, but forces unnecessary version churn on unchanged npm packages and conflicts with keeping `@taskduo/runner-core` in `0.x` during protocol iteration.
2. **Immutability Rule**:
   - Never modify or re-publish versions that have already been published to npm or tagged in Git. Only bump versions for new unreleased changes.
3. **Desktop Agent Version Alignment (Adopted)**:
   - `packages/desktop-agent/package.json`, `packages/desktop-agent/src-tauri/tauri.conf.json`, and `packages/desktop-agent/src-tauri/Cargo.toml` are all unified at `1.0.1` prior to the first public binary release of `task-duo-agent`.

---

## Dependency & Initial npm Publish Order (`@taskduo/runner-core` First)

> [!IMPORTANT]
> `@taskduo/sdk` (`1.0.1`), `@taskduo/worker` (`1.0.1`), and `@taskduo/desktop-agent` declare `"@taskduo/runner-core": "^0.1.0"` in `dependencies`.
>
> All `@taskduo/*` packages are **unpublished on the public npm registry** prior to the initial release. Publishing `@taskduo/sdk` or `@taskduo/worker` before `@taskduo/runner-core` will fail external `npm install` resolution.
>
> - **Required initial publish order**:
>   1. `npm publish --workspace=@taskduo/runner-core` (`0.1.0`, zero internal `@taskduo/*` dependencies)
>   2. `npm publish --workspace=@taskduo/sdk` (`1.0.1`, depends on `@taskduo/runner-core@^0.1.0`)
>   3. `npm publish --workspace=@taskduo/mcp-server` (`1.0.1`) and `npm publish --workspace=@taskduo/worker` (`1.0.1`)
> - **0.x breaking-change rule**: Because SemVer treats `^0.1.0` as `>=0.1.0 <0.2.0`, any `0.2.0` bump in `@taskduo/runner-core` requires coordinated dependency range updates in `@taskduo/sdk`, `@taskduo/worker`, and `@taskduo/desktop-agent` (as well as vendored tarball consumers such as TaskDuo Core).

---

## Pre-Release Verification Checklist

Run the following checks from the repository root before tagging or publishing:

```bash
npm install
npm run build
npm run typecheck
npm test
npm pack --dry-run --workspace=@taskduo/runner-core
npm pack --dry-run --workspace=@taskduo/sdk
npm pack --dry-run --workspace=@taskduo/mcp-server
npm pack --dry-run --workspace=@taskduo/worker
cargo metadata --no-deps --manifest-path packages/desktop-agent/src-tauri/Cargo.toml
cargo check --manifest-path packages/desktop-agent/src-tauri/Cargo.toml
```

Ensure zero private network addresses, local machine paths, or personal credentials appear in diffs (`git diff main`).
