import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TaskDuoClient } from "@taskduo/sdk";
import { z } from "zod";
import { startServer, taskStatusSchema } from "../dist/index.js";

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


test("create and update expose optional nullable integer timeout bounds", async (t) => {
  const client = new Client({ name: "timeout-schema-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../bin/taskduo-mcp.js", import.meta.url))],
  }));
  const { tools } = await client.listTools();
  for (const name of ["task_create", "task_update"]) {
    const tool = tools.find((entry) => entry.name === name);
    const schema = tool.inputSchema.properties.timeoutMinutes;
    assert.ok(schema, `${name} must expose timeoutMinutes`);
    const variants = schema.anyOf ?? [schema];
    const numeric = variants.find((variant) => variant.type === "integer");
    assert.equal(numeric?.minimum, 1);
    assert.equal(numeric?.maximum, 240);
    assert.ok(variants.some((variant) => variant.type === "null"));
    assert.equal(tool.inputSchema.required.includes("timeoutMinutes"), false);
  }
});


test("MCP validates timeout values and forwards create/update including null", async (t) => {
  const tools = new Map();
  t.mock.method(McpServer.prototype, "tool", (name, _description, schema, handler) => {
    tools.set(name, { schema: z.object(schema), handler });
  });
  t.mock.method(McpServer.prototype, "connect", async () => { });
  const requests = [];
  t.mock.method(TaskDuoClient.prototype, "createTask", async (input) => {
    requests.push(input);
    return { id: "timeout-task", ...input };
  });
  t.mock.method(TaskDuoClient.prototype, "updateTask", async (id, input) => {
    requests.push(input);
    return { id, ...input };
  });
  await startServer();
  for (const name of ["task_create", "task_update"]) {
    const { schema, handler } = tools.get(name);
    const required = name === "task_create"
      ? { title: "Timeout", content: "Test timeout", dods: [] }
      : { id: "timeout-task" };
    for (const timeoutMinutes of [1, 240, null, undefined]) {
      const result = await handler(schema.parse({ ...required, timeoutMinutes }));
      assert.equal(result.isError, undefined);
      assert.equal(requests.at(-1).timeoutMinutes, timeoutMinutes);
    }
    for (const timeoutMinutes of [0, 241, -1, 1.5, NaN, Infinity, "30"]) {
      assert.equal(schema.safeParse({ ...required, timeoutMinutes }).success, false);
    }
  }
});
