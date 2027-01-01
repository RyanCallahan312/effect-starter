# Effect-Native, Concurrency & Capability Testing

## Runner and enforcement

Workspace Vitest configs load `@starter/testing/setup` (`addEqualityTesters()` + fail on unexpected Effect `Warn`/`Error`/`Fatal` logs via default logger). Package `test` scripts run [`strict-vitest`](../../../../tooling/src/commands/run-vitest.ts), which fails on stderr, stray console output, skipped/todo tests, or `--reporter`/`--watch` bypasses.

- **Runner & scopes:** Use `it.effect` by default (`Scope`, `TestClock`, `TestConsole`), `it.live` only when real OS/process/fs/git I/O is under test, and plain `it`/`test` for sync pure logic. Both `it.effect` and `it.live` already provide `Scope`; use inner `Effect.scoped` only when mid-test close is observed. Use `it.layer(..., { buildPerTest: true })` for per-test layers.
- **Test lint rules (`@rc312/oxlint-rules/configs/effect-tests` in [oxlint.config.ts](../../../../oxlint.config.ts)):** No `vi` patching/mocks/spies, no `process.env` mutation, no manual `Effect`/`ManagedRuntime` runners (`runPromise`, etc.) outside `*.oracle.ts`, no redundant outer `Effect.scoped`, and pass explicit static seeds (`{ arbitrary: { seed: 42 } }` as 4th arg to `it.effect.prop`/`it.live.prop`, `{ seed: 42 }` as 3rd arg to `checkProperty`/`Arbitrary.checkEffect` or 2nd arg to `Arbitrary.sampleEffect`).
- **Typed outcomes:** Use `expect(yield* Effect.result(write)).toEqual(Result.fail(Busy.make()))` and `expect(yield* Effect.result(retry)).toEqual(Result.succeed(receipt))`. Apply this to competing calls and post-restart operations too. Unexpected success or failure should be visible in the assertion. A defect or interruption still propagates; inspect `Effect.exit` when either is the behavior under test.
- **Error assertions:** Assert specific tagged error (`Predicate.isTagged` / `Schema.is`), structured fields, and `Redacted.isRedacted(error.cause)` (not `.message`).

## Shared test harness

| Import | Purpose |
| --- | --- |
| `@starter/testing/setup` | Default logger `AsyncLocalStorage` guard (custom loggers not intercepted). |
| `@starter/testing/behavior` | [Contention, commit faults, cancellation and recovery](#behavior-probes). |
| `@starter/testing/sync` | `checkpoints`, `sleepWitness`, bounded watchdogs (`HarnessWatchdogError`). |
| `@starter/testing/memory-fs` | `memoryFileSystemLayer` (UTF-8, `w`/`wx`/`a`/`ax`, dirs, copy, rename, stat, realPath, temp files/dirs). |
| `@starter/testing/logs` | `createLogCapture()` (`capture.expectWarnings(/re/)`, `capture.provide`, `capture.verify()`) and `scopedLogCapture`. |
| `@starter/testing/schema-coverage` | `checkProperty` (wraps `Arbitrary.checkEffect` with shrunk counterexample + replay token). |
| `@starter/testing/env` | `scopedTestDir`, `isolatedTestEnv`, `makeTestDir`. |
| `@starter/testing/architecture` | `assertAcyclicModules`, `assertSliceBoundaries`. |

## Behavior probes

Import from `@starter/testing/behavior`. The [behavior tests](../../../../packages/testing/test/behavior.test.ts) include real SQLite contention and controls that transmit cancelled work or duplicate writes.

- [SQLite and RPC](../../../../packages/testing/test/storage.test.ts): `yield* contendWrite(holder, write, Schema.is(Busy))` checks a **single typed write**. The failure must come from the competing writer. Assert `witnessed`, inspect `exit`, then retry explicitly. For a synchronous child, translate a dedicated busy exit into `Busy` in a test driver. A failed read on a third connection proves only that one writer is pending. Repeat without the holder and require `witnessed: false`.
- [Exact inputs](../../../../packages/testing/test/numbers.test.ts) and [conflicting replies](../../../../packages/testing/test/conflicts.test.ts): send raw numeric tokens; pause a successful reply across another conflict and observe the retry version and next read.
- [Active cancellation](../../../../packages/testing/test/journal.test.ts): `const r = yield* interruptAt(pause => commitWithHook(pause))`. Inject the hook immediately **after** the real side effect, inside the existing mask. Assert `r.entered`, `Exit.hasInterrupts(r.exit)`, the pending reader's wake-up and durable state. The helper signals interruption before release and preserves the worker's interruptibility. An early exit returns `entered: false`.
- [Live retry](../../../../packages/testing/test/storage.test.ts): `onSleep("20 millis", Console.error("retry"))` from `@starter/testing/sync` wraps the test server effect outside `Effect.provide(serverLayer)`. It signals every matching delay before delegating to the supplied clock. Isolate the retry from other sleeps of that duration. Wait for the marker or request completion; only the marker witnesses a retry. Commit the competing change, then assert the response and fresh reads.
- [Recovery before retry](../../../../packages/testing/test/journal.test.ts): `const fault = yield* failOnCall(2, Effect.fail(error))` wraps one operation with `fault.wrap(op)`. Check `yield* fault.calls`. Use separate faults for persistence and compensation. `yield* observeRestart(open, submit, read)` returns `initial`, the typed `result`, `after` and `reopened` snapshots of cloneable data. Close and reopen before any retry can hide damage. Use a fresh fixture for the in-process retry scenario.
- [Peer and output](../../../../packages/testing/test/delivery.test.ts): `webSocketPeer` from `@starter/testing/peer` runs one Bun loopback text connection with `initial` frames and `replies` by exact incoming frame. Use `it.live` and `BunServices.layer`. Close the client scope before `yield* peer.finish`; check `received`, `code` and `stderr`. Order an independent round trip while the sink is blocked, then reject or cancel the write.
- `yield* whilePaused(pause => sendWithReplyGate(pause), competingWrite)` from `@starter/testing/behavior` holds a reply or blocked output while the competitor runs. Inject the pause **after** the first write, before publishing its result. Check `paused`, `observation`, `exit` and the next public read. An early exit reports `paused: false`.
- `yield* contendProcess(writer, command, "busy:second")` takes an Effect `ChildProcess.make` command with piped stdin, stdout and stderr. In a test driver, emit the exact marker line on stderr only after observing a real busy result. Wait for `resume` on stdin before retry. The scoped writer closes before resume. Assert `witnessed`, the child's exit code, output and reopened rows. For a live server, route the test observer through the driver and send real HTTP requests. Keep instrumentation out of user output.
- `tailPair(chunkBytes, row, left, right)` repeats a valid UTF-8 row through the read boundary and appends distinct equal-byte tails. Choose a repeatable row (or quoted field fragment); add a shared header. Test identical replay, then change only the suffix in each input independently.
- [Executable controls](../../../../packages/testing/test/interleavings.test.ts) exercise lost updates, rollback, compensation and transport close. Change one guard in a local test double; the same assertion should reject the broken result. An example passing in the harness does not prove the application.
- `yield* contend(writer, blocked => write.pipe(Effect.tapErrorTag("Busy", () => blocked), Effect.retry({ times: 2 })), { parkOn: 2 })`. Acquire the lock in `writer` with scoped release. Tap actual busy failures inside retry. The second tap waits for release; check `witnessed`, `observations`, `exit` and rows. Compare with one retry. The helper adds no retries.
- `const fault = yield* commitFault("afterCommit", Effect.fail(lostAck))`. Run `yield* fault.wrap(commit)` at the physical boundary. Check `yield* fault.snapshot` for attempts and completed commits. The fault fires once, after success; use `"beforeCommit"` for private staging.
- `const p = yield* cancellationProbe<string>()` in the test scope. Signal `p.admit(id)` after enqueue, wait on `p.beforeExecution` before checking cancellation and tap `p.transmit(id)` at send. `yield* p.cancel(send("drop"), drain, send("keep"))` should show interruption, `afterDrain: []` and `afterProgress: ["keep"]`. Each drain waits for in-flight work too.
- `yield* observeRecovery(open, submit, read, event => event.kind + ":" + event.id)` opens separate scopes for live work and replay. Return structured-cloneable `{ state, events }` from `read`, with cumulative physical writes and deliveries across opens. Key by operation and stable ID. Compare `initial`, `first.snapshot`, `retry.snapshot`, `reopened` and `replay.snapshot` including `duplicates`. Check each command’s `result` for success or typed failure; defects and interruption propagate.

## Schemas and properties

- Pair `TestSchema.Asserts` (`verifyRoundTripEffect`, `arbitrary().verifyGeneration`, `decoding().failEffect`) with explicit optional-field and union-branch cases.
- Build cross-field inputs constructively with `Arbitrary.all`/`map`/`flatMap` instead of strict filters; verify distributions with `Arbitrary.sampleEffect`.
- Model command-sequence tests with `Schema.TaggedUnion` + `Arbitrary.array(Arbitrary.schema(Action), ...)` against a minimal independent reference state. Construct models/harnesses inside tests or per-test layers, not at module top-level.

## Deterministic concurrency and timers

Invariants in [sync.ts](../../../../packages/testing/support/sync.ts):

- **Witness timers (`sleepWitness`):** `const sleeps = yield* sleepWitness()`, fork with `Effect.forkChild(op.pipe(sleeps.provide), { startImmediately: true })`, wait `yield* sleeps.awaitArmed(duration)` before `TestClock.adjust`, check before deadline, advance final ms, then join ([harness.test.ts](../../../../packages/testing/test/harness.test.ts)).
- **Independent registrations & instances:** `sleepWitness.awaitArmed(expected)` preserves other pending durations; gates/semaphores identify by instance (not label), so duplicate labels never share waiters or diagnostics.
- **Force overlap (`checkpoints.gate`):** Block worker on `gate.enter` (pipe `Effect.asVoid` for `void` hooks), use one gate per worker and `expect(yield* gate.observe(worker)).toEqual({ entered: true })` before starting a rival. A skipped callback returns `{ entered: false, exit }` with the actual worker exit. Inspect intermediate state before release or interruption. For two possible blocking callbacks, signal the first action through one checkpoint and race it against worker completion. Release the barrier before joining. See [gate controls](../../../../packages/testing/test/harness.test.ts).

## Capability boundaries

- Inject failures at real dependency seams (`FileSystem`, `HttpClient`, test `Layer`). Prefer `memoryFileSystemLayer` for unit tests; use `BunServices.layer` + `yield* scopedTestDir()` for real OS/POSIX semantics.
- Pass `yield* isolatedTestEnv(root, extra)` explicitly to child processes; use [ConfigProvider.fromUnknown](../../effect-ts/references/config.md#install-providers-at-the-boundary) for config tests.
- **Parallel loopback listeners:** Bind ephemeral `port: 0` (or `BunHttpServer.layerTest`), read the actual bound address, close servers/clients in test scope across success/failure/interruption, and test disconnect/error paths ([ephemeral-port proof](../../effect-ts/references/rpc-http.md#ephemeral-port-proof)).

## Module graph tests

Use `@starter/testing/architecture` in `test/architecture.test.ts` with `{ rootDir, tsconfigPath }` (resolves relative and `#` imports):

- `assertAcyclicModules` checks eager runtime imports (`import type` removes runtime edges; `import { type T }` may emit empty imports).
- `assertSliceBoundaries` checks type-only and dynamic imports too; configure `allowedDirectImports`, `rootEntryFiles: ["index.ts"]`, and `orchestratorDirs: ["services/run"]` ([architecture.test.ts](../../../../packages/testing/test/architecture.test.ts)).
