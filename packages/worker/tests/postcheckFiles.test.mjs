import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("POSIX postcheck traverses the pinned directory if a parent path is replaced during open", {
  skip: process.platform === "win32",
}, (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "postcheck-pinned-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(join(root, "artifacts"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "artifacts", "output.txt"), "approved");
  writeFileSync(join(outside, "output.txt"), "outside");
  const helper = fileURLToPath(new URL("../scripts/postcheck_hash.py", import.meta.url));

  const child = spawnSync("python3", ["-I", "-S", "-c", `
import os
import runpy
import sys
from pathlib import Path
from unittest.mock import patch

helper, root, outside = sys.argv[1:]
root = Path(root)
original_open = os.open

def replace_parent_at_open(path, flags, *args, **kwargs):
    if path == "output.txt":
        (root / "artifacts").rename(root / "original")
        (root / "artifacts").symlink_to(outside, target_is_directory=True)
    return original_open(path, flags, *args, **kwargs)

module = runpy.run_path(helper)
with patch("os.open", side_effect=replace_parent_at_open):
    print(module["hash_file"](str(root), ["artifacts", "output.txt"]))
`, helper, root, outside], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), createHash("sha256").update("approved").digest("hex"));
});
