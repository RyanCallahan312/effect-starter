---
name: testing
description: Design, write, debug or review Effect tests in this workspace. Use for reproductions, verification gates, timers, concurrency, schemas and capabilities. Do not use for copy edits or pure refactors with no test changes.
---

# Testing Effect

Reproduce bugs on unchanged code. Derive expected results independently. A useful test fails on a specific plausible mistake, even when both versions return success. Put `expect` in the test and return observations from helpers.

- `it.effect` from `@effect/vitest` supplies Scope, TestClock and TestConsole; `it.live` for real I/O. Return the Effect. Close an inner `Effect.scoped` to observe cleanup. `yield* Effect.flip(op)` exposes typed failures; assert fields and check redaction with synthetic secrets. `Effect.exit(op)` preserves defects and interruption.
- `const f = yield* Effect.forkChild(op, { startImmediately: true })`; `Fiber.join(f)` replays the result. `yield* Fiber.interrupt(f)` waits for cleanup. `yield* Fiber.await(f)` gives the Exit. `Effect.forkScoped` lives until scope close.
- Signal: `yield* Deferred.make<undefined>()`, `Deferred.succeed(d, undefined)`, `Deferred.await(d)`. Block inside the operation with `gate.enter.pipe(Effect.asVoid)` from `const gate = yield* (yield* checkpoints).gate("write")`. Await `gate.entered`, witness the competing action, then `yield* gate.release`.
- `checkpoints` and `sleepWitness` come from `@starter/testing/sync`. Fork `op.pipe(sleeps.provide)` with `const sleeps = yield* sleepWitness()`; wait for `sleeps.awaitArmed(duration)` before `TestClock.adjust`. Check just before and at the deadline.

## Behavioral evidence

| Risk | What would expose a bug |
| --- | --- |
| Bound | Two settings. Fill all slots and start one extra. Count entries at the promised boundary: a downstream semaphore can hide unbounded job starts. |
| Contention | Two independent clients. Hold the first write, witness the second attempt, check both outcomes and reopen. Race conflicting and identical requests. |
| Ordering | Leave two distinct items eligible at once. Check which wins and which remains. Disconnect the earlier subscriber and deliver again to the survivor. |
| Delivery | Block persistence or output. Observe the receiver while blocked, release, then assert delivery or acknowledgement. |
| Recovery | Fail after partial progress through the public adapter. Assert status, unchanged state, same-process retry and fresh-scope replay. |

[Barriers and timers](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers) · [Shared harness](./references/effect-native-and-concurrency.md#shared-test-harness) · [Properties](./references/effect-native-and-concurrency.md#schemas-and-properties) · [Fault cases](./references/high-rigor-harnesses.md)

## Verification

`bun run check` and [applicable browser tests](../../../AGENTS.md#verification--completion-criteria) must pass without diagnostics or skipped tests.
