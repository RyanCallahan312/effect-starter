# Effect-Native, Concurrency & Capability Testing

## Runner and enforcement

Workspace package Vitest configs and `tooling/vitest.config.ts` load `packages/testing/support/setup.ts` (exported as `@starter/testing/setup`), which registers `addEqualityTesters()` and fails on unexpected `Warn`/`Error`/`Fatal` logs through Effect’s default logger only across tests (`aroundEach`) and suite hooks (`aroundAll`). Package `test` scripts run through [`strict-vitest`](../../../../tooling/src/commands/run-vitest.ts) (`StrictReporter`), which fails on stderr, stray console output, skipped/todo tests, or `--reporter`/`--watch` bypasses.

- **Runner choice:** Use `it.effect` by default (provides `Scope.Scope`, `TestClock`, and `TestConsole`), `it.live` only when real OS/process/filesystem/git I/O is the contract under test, and plain `it` / `test` for synchronous pure logic.
- **Built-in scopes:** Both `it.effect` and `it.live` already provide `Scope.Scope`; open an inner `Effect.scoped` only when closing that narrower lifetime mid-test is itself an observed event (such as proving temp-file cleanup or handle teardown before test exit).
- **Per-test layers:** Use `it.layer(..., { buildPerTest: true })` instead of repeating `.pipe(Effect.provide(runtime))` in every test.
- **Package test rules:** `@rc312/oxlint-rules/configs/effect-tests` in [oxlint.config.ts](../../../../oxlint.config.ts) covers `apps/*/test/**` and `packages/*/test/**`, including helpers. Avoid `vi` patching (spies, mocks, hoisting, environment stubs, timer controls) and writes to `process.env`, including in `*.oracle.ts`.
- **Runner and scope:** Outside `*.oracle.ts`, return effects to the runner. Manual `Effect` and `ManagedRuntime` runners, including aliases and `run*With` variants, and redundant outer `Effect.scoped` or `Effect.scopedWith` are rejected.
- **Replayable properties:** Outside `*.oracle.ts`, supply a static `{ arbitrary: { seed: 42 } }` as the fourth argument to Vitest property registrations (including `it.effect.prop` and `it.live.prop`), or `{ seed: 42 }` as the third argument to `checkProperty` or `Arbitrary.checkEffect`. For reproducible samples, pass `{ seed: 42 }` as the second argument to `Arbitrary.sampleEffect`.
- **Error-channel assertions:** Assert the specific tagged error class/tag (`Predicate.isTagged`), structured fields, and `Redacted.isRedacted(error.cause)` for sensitive causes rather than generic failure or `.message` checks.

## Shared test harness

| Import | Purpose |
| --- | --- |
| `@starter/testing/setup` | [Runner setup](#runner-and-enforcement) wraps the default logger with `AsyncLocalStorage`; custom loggers are not intercepted. |
| `@starter/testing/sync` | [Scoped gates and timer registration](#deterministic-concurrency-and-timers), plus bounded watchdogs (`HarnessWatchdogError`). |
| `@starter/testing/memory-fs` | `memoryFileSystemLayer` supports file reads and writes (including UTF-8 and `w`/`wx`/`a`/`ax`), basic directories, `copyFile`, `rename`, `stat`, `realPath`, and temporary files and directories. |
| `@starter/testing/logs` | `const capture = createLogCapture()` auto-verifies at test completion or, when hoisted under `@starter/testing/setup`, at suite exit. Call `capture.expectWarnings(/pattern/)` and wrap the operation with `capture.provide`. Call `capture.verify()` to assert earlier or outside Vitest. `yield* scopedLogCapture` verifies on successful scope closure, or at test/suite exit if the scope fails and the failure is caught. |
| `@starter/testing/schema-coverage` | `checkProperty` (wraps `Arbitrary.checkEffect` with shrunk counterexample + replay token). |
| `@starter/testing/env` | `scopedTestDir`, `isolatedTestEnv`, and Vitest-managed `makeTestDir`. |
| `@starter/testing/architecture` | `assertAcyclicModules` and `assertSliceBoundaries` for resolved package imports. |

## Schemas and properties

- **Schema codecs:** Pair `TestSchema.Asserts` (`verifyRoundTripEffect`, `arbitrary().verifyGeneration`, `decoding().failEffect`) with explicit cases covering optional fields and each union branch.
- **Cross-field filter pitfall:** Strict cross-field filters can exhaust generation. Build valid inputs constructively with `effect/Arbitrary`: combine independent fields with `Arbitrary.all`, derive correlated fields with `Arbitrary.map` (for example, end = start + positive duration), or choose a dependent generator with `Arbitrary.flatMap`. Inspect the distribution with `Arbitrary.sampleEffect` before relying on the property.
- **Command-sequence models:** Model actions with `Schema.TaggedUnion`, generate histories with `Arbitrary.array(Arbitrary.schema(Action), ...)`, maintain a minimal independent reference state, and assert agreement after every step without reading production state to plan moves.
- **Keep module top-level light:** Construct models and harnesses inside tests or per-test layers rather than at module import time; module-level construction triggers unnecessary setup work and static mutation overhead.

## Deterministic concurrency and timers

Guard these invariants in [sync.ts](../../../../packages/testing/support/sync.ts) at the public helper boundary:

- **Witness timer registration:** Acquire `const sleeps = yield* sleepWitness()`, then `yield* Effect.forkChild(operation.pipe(sleeps.provide), { startImmediately: true })` and retain the fiber. Wait for `yield* sleeps.awaitArmed(duration)` before `TestClock.adjust`. Check just before the deadline, advance the final millisecond, then join. See [the harness example](../../../../packages/testing/test/harness.test.ts).
- **Preserve unrelated registrations:** `sleepWitness.awaitArmed(expected)` must leave different pending sleep durations observable. Register two different sleeps concurrently and await them in either order; awaiting one must not consume, drop, or mask the other's registration.
- **Identify gates and semaphores by instance:** Concurrency gates and semaphores are identified per instance, never by diagnostic label. Two instances created with the same label must release, cancel, close, and report open or held state independently; releasing or closing one must not settle the other's waiters or merge their diagnostics. Test duplicate labels with competing waiters and verify waiter and permit cleanup.
- **Force overlap with `Deferred` / `checkpoints.gate`:** With `const sync = yield* checkpoints` and `const gate = yield* sync.gate("work")`, block the worker on `gate.enter`. Wait for `yield* gate.entered`, start the rival fiber or `Fiber.interrupt`, confirm the rival blocks or settles as promised, then `yield* gate.release` and verify final state plus resource/permit cleanup.
- **Sample status before `Fiber.interrupt`:** Scope teardown runs finalizers (closing handles, clearing refs) that mask leaks if inspected only after interruption.

## Capability boundaries

- Inject failures at the real operation's dependency: a `FileSystem` stage wrapper, an `HttpClient` fixture or a test `Layer`. Observe the public failure, cleanup and any state that must survive it.
- Prefer the [in-memory filesystem](#shared-test-harness) for unit tests. For POSIX metadata, streams, handles, links, watchers or other OS semantics, provide live `BunServices.layer` and use `yield* scopedTestDir()`; the test scope removes it on every exit.
- Pass `yield* isolatedTestEnv(root, extra)` explicitly to child processes. For configuration tests, supply the same values via [ConfigProvider.fromUnknown](../../effect-ts/references/config.md#install-providers-at-the-boundary) instead of reading the ambient environment.
- **Isolate parallel listener tests:** Give each real client/server test its own ephemeral loopback port (`port: 0` or a test server layer such as `BunHttpServer.layerTest`), and read the assigned port from the bound server address; never use a fixed port or share a server, mutable module state, or scratch directory across parallel tests. Stop the server and close clients in the test scope so ports and sockets release on success, failure, and interruption; cover disconnect and failure paths. Run the Bun server in a child process under Node Vitest; decode readiness and use the [actual bound address](../../effect-ts/references/rpc-http.md#ephemeral-port-proof).

## Module graph tests

Use `@starter/testing/architecture` in `test/architecture.test.ts`. The helpers own the TypeScript project lifetime. Pass `{ rootDir, tsconfigPath }` from the package under test; both relative and `#` imports are resolved.

- `assertAcyclicModules` checks eager module imports. `import type` removes a runtime edge; `import { type T }` can still emit an empty import.
- `assertSliceBoundaries` also checks type-only and dynamic references. List shared root-relative modules in `allowedDirectImports` and allow consumers of `<slice>/<slice>.ts` with `rootEntryFiles: ["index.ts"]` and `orchestratorDirs: ["services/run"]`. Avoid `orchestratorDirs: ["index.ts", ...]`: directory prefixes do not match root files. See [the harness fixtures](../../../../packages/testing/test/architecture.test.ts).
