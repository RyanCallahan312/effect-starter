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
| `@starter/testing/sync` | `checkpoints`, `sleepWitness`, `onSleep`, bounded watchdogs (`HarnessWatchdogError`). |
| `@starter/testing/memory-fs` | `memoryFileSystemLayer` (UTF-8, `w`/`wx`/`a`/`ax`, dirs, copy, rename, stat, realPath, temp files/dirs). |
| `@starter/testing/logs` | `createLogCapture()` (`capture.expectWarnings(/re/)`, `capture.provide`, `capture.verify()`) and `scopedLogCapture`. |
| `@starter/testing/schema-coverage` | `checkProperty` (wraps `Arbitrary.checkEffect` with shrunk counterexample + replay token). |
| `@starter/testing/env` | `scopedTestDir`, `isolatedTestEnv`, `makeTestDir`. |
| `@starter/testing/architecture` | `assertAcyclicModules`, `assertSliceBoundaries`. |

## Behavior probes

Use plain `it.effect` and `Effect.result` for ordinary service outcomes. Use `Effect.exit` for defects and interruption. The following probes come from `@starter/testing/behavior` unless otherwise indicated.

| What must the test distinguish? | Probe and observation | What can still pass a weaker test? |
| --- | --- | --- |
| [Real contention](../../../../packages/testing/test/storage.test.ts) | Hold a scoped writer. Use `contendWrite(holder, write, Schema.is(Busy))` on the rival; assert `witnessed`, inspect `exit`, then retry. Require `witnessed: false` without the holder. | Two forked writers can serialize. A third connection seeing a lock says little about the rival. |
| [Retry under a lock](../../../../packages/testing/test/interleavings.test.ts) | `contend(holder, blocked => write.pipe(Effect.tapErrorTag("Busy", () => blocked), Effect.retry({ times: 2 })), { parkOn: 2 })`. Check `observations`, `witnessed`, `exit` and rows. | A tap outside retry sees only the terminal failure. The helper adds no retries. |
| [Snapshot or delayed reply](../../../../packages/testing/test/conflicts.test.ts) | `whilePaused(pause => run(pause), competingWrite)` after a materialized read or a successful write, before the next read or publication. Check `paused`, `observation`, `exit` and the next public read. | A mixed snapshot can have the right total. A late reply can repopulate an empty cache with a rejected version. |
| [Active interruption](../../../../packages/testing/test/journal.test.ts) | `interruptAt(pause => run(pause))` immediately after the real side effect, inside the existing mask. Assert `entered`, `Exit.hasInterrupts(exit)` where expected, durable state and any promised wake-up. | `whilePaused` makes its pause interruptible. `interruptAt` preserves the mask and signals before release. |
| [Queued cancellation](../../../../packages/testing/test/behavior.test.ts) | `const p = yield* cancellationProbe<string>()`. Signal `p.admit(id)` after enqueue, await `p.beforeExecution` before checking cancellation, tap `p.transmit(id)` at send. `p.cancel(send("drop"), drain, send("keep"))` should yield `afterDrain: []`, `afterProgress: ["keep"]`. | Caller interruption alone can leave work in flight. Drain through completion. |
| [Acknowledgement order](../../../../packages/testing/test/delivery.test.ts) | `webSocketPeer({ initial, replies })` from `@starter/testing/peer` uses one Bun loopback connection with exact frame replies. Use `it.live` and `BunServices.layer`. Order an independent round trip while blocked, fail output, close the client scope, then inspect `peer.finish` (`received`, `code`, `stderr`). | The peer might not have run yet when the trace first looks empty. |

**Live boundaries.** Hold a competing transaction through a real HTTP request. In a test server, wrap the provided server effect with `onSleep("20 millis", Console.error("retry"))` from `@starter/testing/sync`. It signals every matching delay before delegating to the clock. Isolate the retry from unrelated sleeps; race the marker against request completion. Commit the competing change, then assert response and fresh reads. Separately inject a storage fault through the same route.

For a retrying child, `contendProcess(holder, command, "busy:second")` needs piped stdin, stdout and stderr. Emit the exact marker on stderr only after a real busy result, then wait for `resume` on stdin. The holder closes before resume. Check `witnessed`, child code, output and reopened rows. A one-shot driver can translate a dedicated busy exit into `Busy` for `contendWrite`.

## Recovery

Locate the physical commit. Check the caller's outcome separately from what readers, storage and peers observe.

| Fault boundary | Evidence to collect |
| --- | --- |
| Private staging or transactional readback | For atomic writes, verify the prior record survives and the failed one is absent. Remove the fault and reuse the same identity where promised. |
| Write and compensation both fail | Inspect residual bytes before repair. Verify the specified fallback, restart recovery or explicit refusal to proceed. |
| Commit succeeds, reply is lost | Preserve committed data. If replay is safe, count actual commits and deliveries independently of the returned receipt. |
| Rename succeeds, publication is interrupted | Observe an already waiting reader, live state, replay, a subsequent commit and both records after reopen. |
| Remote outcome unknown | Check the [dispatch policy](./high-rigor-harnesses.md) against the operation's idempotency and reconciliation guarantees. |

- `const fault = yield* failOnCall(2, Effect.fail(error))` wraps one operation with `fault.wrap(op)`. Assert `yield* fault.calls`. Use independent faults for persistence and compensation. `commitFault("afterCommit", Effect.fail(lostAck))` injects once after successful `fault.wrap(commit)`; inspect `fault.snapshot` for attempts and commits. Use `"beforeCommit"` for staging.
- **Immediate restart:** `observeRestart(open, submit, read)` captures `initial`, typed `result`, `after` and `reopened` before any retry can hide damage.
- **Live retry:** On a fresh fixture, `observeRecovery(open, submit, read, event => event.kind + ":" + event.id)` retries **before** reopening. Return cloneable `{ state, events }` with cumulative physical events across opens. Check each `result`, `first.snapshot`, `retry.snapshot`, `reopened` and `replay.snapshot`, including `duplicates` where prohibited. Both recovery helpers propagate defects and interruption.

## Sensitivity

What wrong implementation would give the same answer? Try the smallest distinguishing case through the public operation.

- Change just one input after a common prefix. `tailPair(chunkBytes, row, left, right)` repeats a valid UTF-8 fragment and appends distinct equal-byte tails. Test each input independently. Supply malformed bytes directly inside a terminated record; a torn suffix may be discarded before decoding. Send [exact numeric tokens](../../../../packages/testing/test/numbers.test.ts) before JSON rounding.
- Keep the visible answer constant while changing history: replay after another commit, change a value and change it back, or delay a successful reply across a second rejection. Inspect physical writes or outbound requests as well as results.
- A single-query snapshot may complete without reaching a second-read gate. Allow equivalent correct implementations. For split reads, commit between materializations and compare the entire result with the allowed snapshots.
- When checking a broken variant, keep the assertion fixed. Verify it passes on the original correct implementation and fails for the intended observation. A timeout, crash or earlier failed Effect leaves that observation unproven. Keep deliberate broken variants in isolated checks or harness tests.

## Schemas and properties

- Pair `TestSchema.Asserts` (`verifyRoundTripEffect`, `arbitrary().verifyGeneration`, `decoding().failEffect`) with explicit optional-field and union-branch cases.
- Build cross-field inputs constructively with `Arbitrary.all`/`map`/`flatMap` instead of strict filters; verify distributions with `Arbitrary.sampleEffect`.
- Model command-sequence tests with `Schema.TaggedUnion` + `Arbitrary.array(Arbitrary.schema(Action), ...)` against a minimal independent reference state. Construct models/harnesses inside tests or per-test layers, not at module top-level.

## Deterministic concurrency and timers

Invariants in [sync.ts](../../../../packages/testing/support/sync.ts):

- **Witness timers (`sleepWitness`):** `const sleeps = yield* sleepWitness()`, fork with `Effect.forkChild(op.pipe(sleeps.provide), { startImmediately: true })`, wait `yield* sleeps.awaitArmed(duration)` before `TestClock.adjust`, check before deadline, advance final ms, then join ([harness.test.ts](../../../../packages/testing/test/harness.test.ts)).
- **Independent registrations & instances:** `sleepWitness.awaitArmed(expected)` preserves other pending durations; gates/semaphores identify by instance (not label), so duplicate labels never share waiters or diagnostics.
- **Force overlap (`checkpoints.gate`):** Block one worker per gate on `Effect.asVoid(gate.enter)`. Assert `expect(yield* gate.observe(worker)).toEqual({ entered: true })` before starting a rival. A skipped callback returns `{ entered: false, exit }` with the actual worker exit. Inspect intermediate state before release or interruption. Release before joining.
- **Which callback entered first?** If a worker calls two blocking hooks in sequence, give each its own gate. Race the observations with `Effect.raceFirst`, keeping both gates closed. Label each result and preserve `entered` and any early `exit`. Assert the expected label and entry together, release that gate, observe the second, then release it and check completion. A reversed worker now fails at the first assertion. See [both orders](../../../../packages/testing/test/harness.test.ts).
- **If callbacks can overlap**, both gates may already be entered when observation starts. Record order at the callbacks themselves (a shared first-event checkpoint or event log); racing two ready observations can report either one.

## Capability boundaries

- Inject failures at real dependency seams (`FileSystem`, `HttpClient`, test `Layer`). Prefer `memoryFileSystemLayer` for unit tests; use `BunServices.layer` + `yield* scopedTestDir()` for real OS/POSIX semantics.
- Pass `yield* isolatedTestEnv(root, extra)` explicitly to child processes; use [ConfigProvider.fromUnknown](../../effect-ts/references/config.md#install-providers-at-the-boundary) for config tests.
- **Parallel loopback listeners:** Bind ephemeral `port: 0` (or `BunHttpServer.layerTest`), read the actual bound address, close servers/clients in test scope across success/failure/interruption, and test disconnect/error paths ([ephemeral-port proof](../../effect-ts/references/rpc-http.md#ephemeral-port-proof)).

## Module graph tests

Use `@starter/testing/architecture` in `test/architecture.test.ts` with `{ rootDir, tsconfigPath }` (resolves relative and `#` imports):

- `assertAcyclicModules` checks eager runtime imports (`import type` removes runtime edges; `import { type T }` may emit empty imports).
- `assertSliceBoundaries` checks type-only and dynamic imports too; configure `allowedDirectImports`, `rootEntryFiles: ["index.ts"]`, and `orchestratorDirs: ["services/run"]` ([architecture.test.ts](../../../../packages/testing/test/architecture.test.ts)).
