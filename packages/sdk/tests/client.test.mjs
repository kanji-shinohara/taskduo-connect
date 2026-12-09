import test from "node:test";
import assert from "node:assert/strict";
import { TaskDuoClient } from "../dist/index.js";

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

function jsonResponse(body, status = 200, statusText = "OK") {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

test("normalizes trailing /mcp and slashes in baseUrl and sends auth headers", async () => {
  const calls = [];
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ status: "healthy" });
    },
    async () => {
      const client = new TaskDuoClient({
        baseUrl: "https://api.example.com/mcp/",
        apiKey: "key-123",
        token: "tok-456",
      });
      const health = await client.checkHealth();
      assert.deepEqual(health, { ok: true, status: "healthy" });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://api.example.com/health");
      assert.equal(calls[0].init.headers["x-api-key"], "key-123");
      assert.equal(calls[0].init.headers["Authorization"], "Bearer tok-456");
    },
  );
});

test("checkHealth returns ok: false on network or HTTP error", async () => {
  await withMockFetch(
    async () => jsonResponse({ error: "unavailable" }, 503, "Service Unavailable"),
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      const health = await client.checkHealth();
      assert.deepEqual(health, { ok: false });
    },
  );
});

test("listTasks builds query string and unwraps { tasks } or raw array", async () => {
  const urls = [];
  await withMockFetch(
    async (url) => {
      urls.push(url);
      if (urls.length === 1) {
        return jsonResponse({ tasks: [{ id: "t1", title: "One" }] });
      }
      return jsonResponse([{ id: "t2", title: "Two" }]);
    },
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      const first = await client.listTasks({
        status: "ai_todo",
        project: "Moderniser",
        limit: 10,
      });
      assert.equal(first.length, 1);
      assert.equal(first[0].id, "t1");
      assert.match(urls[0], /status=ai_todo/);
      assert.match(urls[0], /project=Moderniser/);
      assert.match(urls[0], /limit=10/);

      const second = await client.listTasks();
      assert.equal(second.length, 1);
      assert.equal(second[0].id, "t2");
      assert.equal(urls[1], "http://localhost:43000/api/tasks");
    },
  );
});

test("createTask and updateTask normalize priority 'urgent' to 'high'", async () => {
  const bodies = [];
  await withMockFetch(
    async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ id: "t1", title: "Task", priority: "high" });
    },
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      await client.createTask({
        title: "Urgent task",
        projectId: "proj-1",
        priority: "urgent",
      });
      await client.updateTask("t1", { priority: "urgent" });
      assert.equal(bodies[0].priority, "high");
      assert.equal(bodies[0].project, "proj-1");
      assert.equal(bodies[1].priority, "high");
    },
  );
});

test("deleteTask handles 204 No Content without JSON parse error", async () => {
  await withMockFetch(
    async (_url, init) => {
      assert.equal(init.method, "DELETE");
      return jsonResponse(null, 204, "No Content");
    },
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      const result = await client.deleteTask("t-del");
      assert.equal(result, undefined);
    },
  );
});

test("completeTask marks all existing DoDs completed and sets ai_confirming when requiresHumanReview is true", async () => {
  const payloads = [];
  await withMockFetch(
    async (url, init) => {
      if (!init?.method || init.method === "GET") {
        return jsonResponse({
          id: "t-comp",
          dods: [
            { text: "Step 1", completed: false },
            { text: "Step 2", completed: false },
          ],
        });
      }
      payloads.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({ id: "t-comp", status: "ai_confirming" });
    },
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      await client.completeTask("t-comp", "All done", undefined, {
        requiresHumanReview: true,
      });
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].body.status, "ai_confirming");
      assert.deepEqual(payloads[0].body.dods, [
        { text: "Step 1", completed: true },
        { text: "Step 2", completed: true },
      ]);
    },
  );
});

test("request includes JSON error message and plain-text fallback on HTTP errors", async () => {
  await withMockFetch(
    async () => jsonResponse({ message: "Quota exceeded" }, 429, "Too Many Requests"),
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      await assert.rejects(
        () => client.getTask("t1"),
        /\[TaskDuoClient\] Quota exceeded/,
      );
    },
  );

  await withMockFetch(
    async () =>
      new Response("upstream gateway timeout text", {
        status: 504,
        statusText: "Gateway Timeout",
        headers: { "Content-Type": "text/plain" },
      }),
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      await assert.rejects(
        () => client.getTask("t1"),
        /HTTP 504 Gateway Timeout: upstream gateway timeout text/,
      );
    },
  );
});

test("request aborts when timeoutMs is exceeded", async () => {
  await withMockFetch(
    async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }),
    async () => {
      const client = new TaskDuoClient({
        baseUrl: "http://localhost:43000",
        timeoutMs: 30,
      });
      await assert.rejects(() => client.getTask("slow-task"), /aborted/i);
    },
  );
});

test("rejects absolute URLs or protocol-relative paths in internal request", async () => {
  const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
  await assert.rejects(
    () => client.request("https://evil.example.com/steal"),
    /Invalid relative API path/,
  );
  await assert.rejects(
    () => client.request("//evil.example.com/steal"),
    /Invalid relative API path/,
  );
});
