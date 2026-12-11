# @taskduo/runner-core

Zero-dependency Node.js ESM helpers for TaskDuo runners. The package exports the public worker protocol v2 DTOs, stream events, observed failure facts, built-in CLI argument specs, and child process lifecycle helpers. The caller owns execution and outcome decisions.

## Parse runner output

```ts
import { extractObservedFailureFacts, parseStreamText } from "@taskduo/runner-core";

const output = '{"event":"result","result":{"status":"SUCCESS","text":"Done"}}\n';
const parsed = parseStreamText("antigravity", output);

const facts = extractObservedFailureFacts({
  output,
  exitCode: 0,
  streamEvents: parsed.events,
  streamErrorDetected: parsed.hasExecutionError,
});
```

For incremental parsing, call `StructuredStreamParser.push(chunk)` and then `flush()` at end of input. Use the formatted text for display and the structured events and error flag for failure detection. Set `collectEvents: false` to disable event retention. Event retention is capped at 500 entries and gives priority to errors and results.

## Build and supervise a command

```ts
import { buildBuiltInCommandSpec } from "@taskduo/runner-core";

const spec = buildBuiltInCommandSpec({
  runnerId: "codex",
  prompt: "Summarize the changes in this repository.",
  preferStdin: true,
});
```

Resolve a binary from `binaryCandidates` and write `stdinInput` to the child's stdin when present. For a Windows shell wrapper, the caller must quote arguments for the shell and use trusted CLI configuration. Prefer resolving a direct executable and setting `directExecutable: true`.

On POSIX, spawn the runner as a detached process group so `observeChildProcessExit(child, { onExit })` can terminate its descendants. Call the returned `requestStop(reason)` to signal the tree and escalate after the grace period.

Licensed under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0).
