import test from "node:test";
import assert from "node:assert/strict";
import * as sdk from "../dist/index.js";

const { TaskDuoClient, TaskDuoHttpError } = sdk;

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

test("attempt context is inherited from the runner and supports an explicit override", async (t) => {
  const key = "TASKDUO_ATTEMPT_ID";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });

  const requests = [];
  await withMockFetch(async (_url, init) => {
    requests.push([init.method, new Headers(init.headers).get("X-TaskDuo-Attempt-Id")]);
    return jsonResponse({ id: "task-1" });
  }, async () => {
    delete process.env[key];
    await new TaskDuoClient().getTask("task-1");
    process.env[key] = "inherited-attempt";
    await new TaskDuoClient().updateTask("task-1", { status: "ai_done" });
    await new TaskDuoClient({ attemptId: "explicit-attempt" }).getTask("task-1");
  });
  assert.deepEqual(requests, [[undefined, null], ["PUT", "inherited-attempt"], [undefined, "explicit-attempt"]]);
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

test("completeTask leaves existing DoDs alone and passes an explicit list unchanged", async () => {
  const payloads = [];
  await withMockFetch(
    async (url, init) => {
      assert.equal(init.method, "PUT");
      assert.match(url, /\/api\/tasks\/t-comp$/);
      payloads.push(JSON.parse(init.body));
      return jsonResponse({ id: "t-comp", status: "ai_confirming" });
    },
    async () => {
      const client = new TaskDuoClient({ baseUrl: "http://localhost:43000" });
      await client.completeTask("t-comp", "All done", undefined, {
        requiresHumanReview: true,
      });
      const dods = [{ text: "Step 1", completed: false }];
      await client.completeTask("t-comp", "Verified", dods);
      assert.deepEqual(payloads, [
        { status: "ai_confirming", result: "All done" },
        { status: "ai_done", result: "Verified", dods },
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

test("task and project requests propagate caller cancellation to fetch", async (t) => {
  const client = new TaskDuoClient({ baseUrl: "https://example.test" });
  const fetchSignals = [];
  t.mock.method(globalThis, "fetch", (_url, init) => {
    fetchSignals.push(init.signal);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  });

  const controller = new AbortController();
  const reason = new Error("caller stopped");
  const options = { signal: controller.signal };
  const pending = [
    client.getTask("task-1", options),
    client.listProjects(options),
    client.updateTask("task-1", { status: "ai_todo" }, options),
  ];
  const allRejected = Promise.all(pending.map((request) => assert.rejects(request, reason)));
  controller.abort(reason);
  assert.equal(fetchSignals.length, 3);
  assert.ok(fetchSignals.every((signal) => signal.aborted && signal.reason === reason));
  await allRejected;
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

test("SDK exports the worker protocol constants", () => {
  assert.equal(sdk.WORKER_PROTOCOL_VERSION_V1, 1);
  assert.equal(sdk.WORKER_PROTOCOL_VERSION_V2, 2);
  assert.equal(sdk.DEFAULT_V2_WORKER_CAPABILITIES.attemptLease, true);
});

test("worker polling sends protocol capabilities and returns leases unchanged", async () => {
  const client = new TaskDuoClient({ baseUrl: "https://api.example.com" });
  const pollPayload = {
    name: "worker",
    status: "idle",
    protocolVersion: sdk.WORKER_PROTOCOL_VERSION_V2,
    capabilities: sdk.DEFAULT_V2_WORKER_CAPABILITIES,
    claimRequestId: "claim-1",
  };
  const pollResponse = {
    protocolVersion: 2,
    tasks: [{ id: "task-1" }],
    attempts: [{ attemptId: "attempt-1", taskId: "task-1" }],
  };
  await withMockFetch(async (url, init) => {
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), pollPayload);
    if (url.endsWith("/api/workers/heartbeat")) return jsonResponse({ protocolVersion: 2, refreshQuota: true });
    assert.match(url, /\/api\/workers\/tasks$/);
    return jsonResponse(pollResponse);
  }, async () => {
    assert.deepEqual(await client.pollWorkerTasks(pollPayload), pollResponse);
    assert.deepEqual(await client.sendHeartbeat(pollPayload), { protocolVersion: 2, refreshQuota: true });
  });
});

test("legacy claim release sends the explicit null worker assignment", async () => {
  await withMockFetch(async (_url, init) => {
    assert.equal(init.method, "PUT");
    assert.deepEqual(JSON.parse(init.body), { status: "ai_todo", worker: null });
    return jsonResponse({ id: "task-1", worker: null });
  }, async () => {
    const released = await new TaskDuoClient().updateTask("task-1", { status: "ai_todo", worker: null });
    assert.equal(released.worker, null);
  });
});

test("TaskDuoHttpError preserves response details and parses Retry-After", async () => {
  const client = new TaskDuoClient({ baseUrl: "https://api.example.com" });
  const retryAt = new Date(Date.now() + 60_000);
  const cases = [
    { header: "2", expected: 2_000 },
    { header: retryAt.toUTCString(), expected: Date.parse(retryAt.toUTCString()) },
    { header: "invalid", expected: undefined },
    { header: new Date(0).toUTCString(), expected: 0 },
  ];
  for (const { header, expected } of cases) {
    const rawBody = JSON.stringify({ message: "Quota exceeded" });
    await withMockFetch(
      async () => new Response(rawBody, {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "Retry-After": header },
      }),
      async () => {
        await assert.rejects(() => client.getTask("t1"), (error) => {
          assert.ok(error instanceof TaskDuoHttpError);
          assert.equal(error.status, 429);
          assert.equal(error.statusText, "Too Many Requests");
          assert.equal(error.url, "https://api.example.com/api/tasks/t1");
          assert.equal(error.responseBody, rawBody);
          assert.equal(error.message, `[TaskDuoClient] Quota exceeded (${error.url})`);
          if (header === retryAt.toUTCString()) {
            assert.ok(Math.abs(error.retryAfterMs - (expected - Date.now())) < 1_000);
          } else {
            assert.equal(error.retryAfterMs, expected);
          }
          return true;
        });
      },
    );
  }
});

const leaseFields = { workerName: "worker", leaseToken: "fixture-lease", fenceVersion: 2 };
const finishPayload = {
  ...leaseFields,
  finishRequestId: "finish-1",
  exitCode: 0,
  signal: null,
  stopReason: "normal",
  finishedAt: "2026-12-11T00:00:00Z",
  outputLog: "done",
  streamEvents: [],
  observedFailure: { failed: false, category: null },
};

test("heartbeatAttempt and finishAttempt post their payloads with an encoded attempt ID", async () => {
  const client = new TaskDuoClient({ baseUrl: "https://api.example.com" });
  const calls = [];
  const result = { ok: true, attemptId: "run/1 ?" };
  await withMockFetch(async (url, init) => {
    calls.push([url, init.method, JSON.parse(init.body)]);
    return jsonResponse(result);
  }, async () => {
    assert.deepEqual(await client.heartbeatAttempt("run/1 ?", leaseFields), result);
    assert.deepEqual(await client.finishAttempt("run/1 ?", finishPayload), result);
  });
  const endpoint = "https://api.example.com/api/workers/attempts/run%2F1%20%3F";
  assert.deepEqual(calls, [
    [`${endpoint}/heartbeat`, "POST", leaseFields],
    [`${endpoint}/finish`, "POST", finishPayload],
  ]);
});

test("finishAttemptWithRetry backs off for transient failures and preserves the finish payload", async () => {
  const client = new TaskDuoClient();
  const result = { ok: true, attemptStatus: "succeeded", idempotentReplay: true };
  const outcomes = [
    () => jsonResponse({ error: "Unavailable" }, 503),
    () => { throw new TypeError("fetch failed"); },
    () => new Response(null, { status: 429, headers: { "Retry-After": "2" } }),
    () => { throw new DOMException("The operation was aborted.", "AbortError"); },
    () => jsonResponse({ error: "Timed out" }, 408),
    () => jsonResponse(result),
  ];
  const payloads = [];
  const delays = [];
  await withMockFetch(async (_url, init) => {
    payloads.push(init.body);
    return outcomes.shift()();
  }, async () => {
    assert.deepEqual(await client.finishAttemptWithRetry("run-1", finishPayload, {
      maxAttempts: 6,
      baseDelayMs: 10,
      maxDelayMs: 50,
      sleep: async (ms) => delays.push(ms),
    }), result);
  });
  assert.equal(payloads.length, 6);
  assert.ok(payloads.every((payload) => payload === JSON.stringify(finishPayload)));
  assert.deepEqual(delays, [10, 20, 50, 50, 50]);
});

test("finishAttemptWithRetry limits Retry-After to the total deadline", async () => {
  let calls = 0;
  let requestedDelay;
  await withMockFetch(async () => {
    calls++;
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }, async () => {
    await assert.rejects(new TaskDuoClient().finishAttemptWithRetry("run-1", finishPayload, {
      maxTotalMs: 80,
      maxDelayMs: 2_000,
      sleep: (ms) => {
        requestedDelay = ms;
        return new Promise(() => {});
      },
    }), { name: "TimeoutError" });
  });
  assert.equal(calls, 1);
  assert.ok(requestedDelay >= 0 && requestedDelay <= 80, `scheduled delay ${requestedDelay}`);
});

test("finishAttemptWithRetry aborts an in-flight finish when the total deadline expires", async () => {
  let fetchSignal;
  await withMockFetch(async (_url, init) => {
    fetchSignal = init.signal;
    return new Promise(() => {});
  }, async () => {
    await assert.rejects(new TaskDuoClient().finishAttemptWithRetry("run-1", finishPayload, {
      maxTotalMs: 30,
    }), { name: "TimeoutError" });
  });
  assert.equal(fetchSignal.aborted, true);
});

test("finishAttemptWithRetry aborts retry sleeps and skips a pre-aborted request", async () => {
  const controller = new AbortController();
  const reason = new Error("worker shutdown");
  const client = new TaskDuoClient();
  let calls = 0;
  await withMockFetch(async () => {
    calls++;
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }, async () => {
    const pending = client.finishAttemptWithRetry("run-1", finishPayload, {
      signal: controller.signal,
      sleep: async () => {
        controller.abort(reason);
        await new Promise(() => {});
      },
    });
    await assert.rejects(pending, (error) => error === reason);
    await assert.rejects(client.finishAttemptWithRetry("run-1", finishPayload, {
      signal: controller.signal,
    }), (error) => error === reason);
  });
  assert.equal(calls, 1);
});

test("finishAttemptWithRetry clears its default backoff on cancellation", async () => {
  const controller = new AbortController();
  const reason = new Error("retry interrupted");
  let calls = 0;
  await withMockFetch(async () => {
    calls++;
    setImmediate(() => controller.abort(reason));
    return new Response(null, { status: 503, headers: { "Retry-After": "120" } });
  }, async () => {
    await assert.rejects(new TaskDuoClient().finishAttemptWithRetry("run-1", finishPayload, {
      signal: controller.signal,
    }), (error) => error === reason);
  });
  assert.equal(calls, 1);
});

test("finishAttemptWithRetry immediately rejects client errors and stops at its retry limit", async () => {
  const client = new TaskDuoClient();
  for (const [status, expectedCalls] of [[400, 1], [401, 1], [403, 1], [404, 1], [409, 1], [422, 1], [503, 2]]) {
    let calls = 0;
    const delays = [];
    await withMockFetch(async () => {
      calls++;
      return jsonResponse({ error: "Attempt rejected" }, status);
    }, async () => {
      await assert.rejects(
        () => client.finishAttemptWithRetry("run-1", finishPayload, {
          maxAttempts: 2,
          sleep: async (ms) => delays.push(ms),
        }),
        (error) => error instanceof TaskDuoHttpError && error.status === status,
      );
    });
    assert.equal(calls, expectedCalls);
    assert.equal(delays.length, expectedCalls - 1);
  }
});

test("finishAttemptWithRetry propagates malformed responses without retrying", async () => {
  const client = new TaskDuoClient();
  await withMockFetch(async () => new Response("invalid JSON"), async () => {
    await assert.rejects(
      () => client.finishAttemptWithRetry("run-1", finishPayload, {
        sleep: async () => assert.fail("unexpected retry"),
      }),
      SyntaxError,
    );
  });
});

test("retryTransientRequest retries transport error codes and validates retry options", async () => {
  const whenRequested = [];
  const networkError = new TypeError("terminated", {
    cause: Object.assign(new Error("closed socket"), { code: "UND_ERR_SOCKET" }),
  });
  await assert.rejects(() => sdk.retryTransientRequest(async () => {}, {
    maxAttempts: 0,
  }), RangeError);
  await assert.rejects(() => sdk.retryTransientRequest(async () => {}, {
    maxDelayMs: -1,
  }), RangeError);

  let calls = 0;
  const result = await sdk.retryTransientRequest(async () => {
    if (++calls === 1) throw networkError;
    return "finished";
  }, {
    baseDelayMs: 0,
    sleep: async (ms) => whenRequested.push(ms),
  });
  assert.equal(result, "finished");
  assert.deepEqual(whenRequested, [0]);
});

test("attempt token headers use explicit options or the runner environment", async (t) => {
  const key = "TASKDUO_ATTEMPT_TOKEN";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  const headers = [];
  await withMockFetch(async (_url, init) => {
    headers.push(new Headers(init.headers).get("X-TaskDuo-Attempt-Token"));
    return jsonResponse({ id: "task-1" });
  }, async () => {
    delete process.env[key];
    await new TaskDuoClient().getTask("task-1");
    process.env[key] = "scope-env-fixture";
    await new TaskDuoClient().getTask("task-1");
    await new TaskDuoClient({ attemptToken: "scope-option-fixture" }).getTask("task-1");
    await new TaskDuoClient({ attemptToken: "" }).getTask("task-1");
    process.env[key] = "";
    await new TaskDuoClient().getTask("task-1");
  });
  assert.deepEqual(headers, [null, "scope-env-fixture", "scope-option-fixture", null, null]);
});


test("task timeout minutes survive create, update, and response round trips", async () => {
  await withMockFetch(async (_url, init) => {
    const payload = JSON.parse(init.body);
    assert.ok(Object.hasOwn(payload, "timeoutMinutes"));
    return jsonResponse({ id: "timeout-task", ...payload });
  }, async () => {
    const client = new TaskDuoClient({ baseUrl: "https://api.example.test" });
    for (const timeoutMinutes of [1, 240, null]) {
      assert.equal((await client.createTask({ title: "Timeout", timeoutMinutes })).timeoutMinutes, timeoutMinutes);
      assert.equal((await client.updateTask("timeout-task", { timeoutMinutes })).timeoutMinutes, timeoutMinutes);
    }
  });
});
