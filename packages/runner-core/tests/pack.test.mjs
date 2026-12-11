import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = resolve(packageRoot, "../..");
const require = createRequire(import.meta.url);
const typescript = require.resolve("typescript/bin/tsc");

test("a clean runner-core tarball exposes all entry points and Node-free browser types", (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "runner-core-pack-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const source = join(scratch, "source", "packages", "runner-core");
  const consumer = join(scratch, "consumer");
  mkdirSync(source, { recursive: true });
  mkdirSync(consumer);
  const typescriptModules = resolve(dirname(typescript), "../..");
  symlinkSync(typescriptModules, join(scratch, "source", "node_modules"), "junction");
  cpSync(join(repoRoot, "tsconfig.base.json"), join(scratch, "source", "tsconfig.base.json"));
  for (const entry of ["package.json", "tsconfig.json", "src", "fixtures", "README.md"]) {
    cpSync(join(packageRoot, entry), join(source, entry), { recursive: true });
  }
  assert.equal(existsSync(join(source, "dist")), false);

  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run the package tests with npm test");
  const [packed] = JSON.parse(execFileSync(process.execPath, [npm, "pack", "--json",
    "--cache", join(scratch, "cache"), "--pack-destination", scratch], {
    cwd: source, encoding: "utf8",
  }));
  const files = packed.files.map(({ path }) => path);
  for (const entry of ["dist/index.js", "dist/contracts.js", "dist/browser.js",
    "fixtures/stream-events/claude-success.jsonl", "README.md"]) {
    assert.ok(files.includes(entry), entry);
  }

  execFileSync(process.execPath, [npm, "install", "--offline", "--no-audit", "--no-fund",
    "--cache", join(scratch, "cache"), join(scratch, packed.filename)], { cwd: consumer });
  writeFileSync(join(consumer, "consumer.mjs"), `
    import assert from "node:assert/strict";
    import { buildBuiltInCommandSpec } from "@taskduo/runner-core";
    import { WORKER_PROTOCOL_VERSION_V2 } from "@taskduo/runner-core/contracts";
    import { BoundedText } from "@taskduo/runner-core/browser";
    assert.equal(buildBuiltInCommandSpec({ runnerId: "kiro", prompt: "hello" }).runnerId, "kiro");
    assert.equal(WORKER_PROTOCOL_VERSION_V2, 2);
    assert.equal(new BoundedText(20).toString(), "");
  `);
  execFileSync(process.execPath, ["consumer.mjs"], { cwd: consumer });

  writeFileSync(join(consumer, "consumer.mts"), `
    import { buildBuiltInCommandSpec, type RunnerPlatform } from "@taskduo/runner-core/browser";
    import type { ExecutionAttemptLease } from "@taskduo/runner-core/contracts";
    const platform: RunnerPlatform = "win32";
    const context: Pick<ExecutionAttemptLease, "workingDirectory"> = { workingDirectory: "." };
    buildBuiltInCommandSpec({ runnerId: "agy", prompt: "hello", platform, cwd: context.workingDirectory! });
  `);
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, module: "NodeNext", target: "ES2022", noEmit: true, types: [] },
    files: ["consumer.mts"],
  }));
  assert.equal(existsSync(join(consumer, "node_modules", "@types", "node")), false);
  execFileSync(process.execPath, [typescript, "--noEmit", "--project", "tsconfig.json"], { cwd: consumer });
});
