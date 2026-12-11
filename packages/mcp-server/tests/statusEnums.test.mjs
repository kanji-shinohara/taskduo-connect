import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { taskStatusSchema } from "../dist/index.js";

test("the shared task status schema accepts TaskDuo statuses", () => {
  for (const status of [
    "ai_todo",
    "ai_in_progress",
    "ai_pending",
    "ai_confirming",
    "ai_error",
    "ai_interrupted",
    "ai_done",
    "ai_unnecessary",
    "human_todo",
    "human_pending",
    "human_in_progress",
    "human_confirming",
    "human_done",
    "human_unnecessary",
    "cicd_running",
    "cicd_failed",
    "cicd_success",
  ]) {
    assert.equal(taskStatusSchema.parse(status), status);
  }
  assert.equal(taskStatusSchema.safeParse("unknown").success, false);
});

test("task_list and task_update register the shared status schema", async (t) => {
  const client = new Client({ name: "status-schema-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../bin/taskduo-mcp.js", import.meta.url))],
  }));
  const { tools } = await client.listTools();
  for (const name of ["task_list", "task_update"]) {
    const tool = tools.find((entry) => entry.name === name);
    assert.deepEqual(tool?.inputSchema.properties.status.enum, taskStatusSchema.options);
  }
});

test("task_complete exposes DoDs as an explicit optional update in MCP and the guide", async (t) => {
  const client = new Client({ name: "completion-contract-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../bin/taskduo-mcp.js", import.meta.url))],
  }));
  const { tools } = await client.listTools();
  const complete = tools.find((tool) => tool.name === "task_complete");
  assert.match(complete.description, /updates DoD items only when.*dods.*provided/i);
  assert.equal(complete.inputSchema.required.includes("dods"), false);

  const guide = await readFile(new URL("../../../docs/MCP_GUIDE.md", import.meta.url), "utf8");
  assert.match(guide, /updates DoD items only when you explicitly pass `dods`/);
});
