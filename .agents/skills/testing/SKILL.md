---
name: testing
description: Design, write, debug or review Effect tests in this workspace. Use for reproductions, verification gates, timers, concurrency, schemas and capabilities. Do not use for copy edits or pure refactors with no test changes.
---

# Testing Methodology

Prove caller-visible behavior. Reproduce bugs on unchanged code. Derive expectations independently. Force the interleaving that breaks a plausible alternative. Return observations from helpers; keep `expect` inside the test.

- `it.effect` supplies Scope, TestClock and TestConsole. Use `it.live` for real I/O. Reuse the test Scope; use `Effect.scoped` only to observe an earlier close. `yield* Effect.flip(op)` exposes typed errors; check tags and fields. Use `Effect.exit` for defects, interruption and mixed `Cause.combine(Fail, Interrupt)`.
- Signal once with `yield* Deferred.make<undefined>()` and `yield* Deferred.succeed(signal, undefined)` (`void` fails lint). For a barrier, `const sync = yield* checkpoints; const gate = yield* sync.gate("step")` from `@starter/testing/sync`. Block **inside** the operation via `gate.enter.pipe(Effect.asVoid)`, await `gate.entered`, assert the competing state, then `yield* gate.release` or interrupt and prove progress.
- `const sleeps = yield* sleepWitness()`; fork `op.pipe(sleeps.provide)` and await `sleeps.awaitArmed(duration)` before `TestClock.adjust`. Check two settings and just-outside values for configurable bounds. For multiple resources test each one independently.

## Proof-Layer Router

- [Runner, warnings, harness, schema properties, races, capability layers and module boundaries](./references/effect-native-and-concurrency.md). Use `TestSchema.Asserts`, `memoryFileSystemLayer`, `scopedTestDir`, `isolatedTestEnv` or real loopback on `port: 0` as appropriate.
- [Client parity, mutation controls, recovery matrices and cassettes](./references/high-rigor-harnesses.md).

## Verification Boundaries

Start narrow. Check every result; keep cached `bun run check` as the final gate. [Workspace checks and browser coverage](../../../AGENTS.md#verification--completion-criteria).
