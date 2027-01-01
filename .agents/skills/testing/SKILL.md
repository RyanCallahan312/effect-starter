---
name: testing
description: Design, write, debug or review Effect tests in this workspace. Use for reproductions, verification gates, timers, concurrency, schemas and capabilities. Do not use for copy edits or pure refactors with no test changes.
---

# Testing Effect

Reproduce bugs on unchanged code. Derive expectations independently. Check a plausible broken variant against the same assertion. Keep `expect` in tests; helpers return observations.

## Behavioral evidence

| Promise | Distinguishing case | Observe |
| --- | --- | --- |
| Values | Two unequal contributions to one bucket, removal and moves both ways | Every subtotal and the final result through the public entry with nonempty inputs |
| Bounds | Last valid and first invalid values. For capacity, vary the setting and fill all slots plus one. | Exact rejection and zero writes. Measure actual admissions at the public limit. |
| Order and undo | Keep two eligible items. Change every saved field before undo. Retype original text. | Winner and remainder, all restored fields, absence of a stale result |
| Concurrency | Hold one operation, witness a competing attempt. For HTTP, force contention and a storage fault through real requests. Commit between snapshot reads. | Both outcomes, release and continued progress |
| Delivery | Block output. Close during the final write. Disconnect readers in either order. | Use a round trip to detect early acknowledgement. Send again to the survivor. |
| Recovery | Fail after partial progress and at sync after a complete write. Retry in process and reopen. | Public error, cleanup and unchanged state. Count actual writes: a cached reply can hide a duplicate. |

See the [shared harness](./references/effect-native-and-concurrency.md#shared-test-harness), [barriers and timers](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers), [properties](./references/effect-native-and-concurrency.md#schemas-and-properties) and [fault cases](./references/high-rigor-harnesses.md).

Use [behavior probes](./references/effect-native-and-concurrency.md#behavior-probes) from `@starter/testing/behavior`: `whilePaused` holds a reply while a second action runs. `contendProcess` witnesses a child hitting a lock. `tailPair` changes only later bytes. See [executable controls](../../../packages/testing/test/interleavings.test.ts) and [retry, commit, cancellation and replay](../../../packages/testing/test/behavior.test.ts).

## Effect tools

- `it.effect` from `@effect/vitest` supplies Scope, TestClock and TestConsole. `it.live` for real I/O. Return the Effect. Close an inner `Effect.scoped` to observe release. `yield* Effect.flip(op)` exposes a typed failure; `Effect.exit(op)` retains defects and interruption.
- `const f = yield* Effect.forkChild(op, { startImmediately: true })`. `Fiber.join(f)` replays the result, `Fiber.await(f)` gives the Exit and `Fiber.interrupt(f)` waits for cleanup.
- From `@starter/testing/sync`: `const g = yield* (yield* checkpoints).gate("write")`. The worker waits on `g.enter.pipe(Effect.asVoid)`. In the test `yield* g.entered`, observe the competitor, then `yield* g.release`.
- `const sleeps = yield* sleepWitness()` from the same module. Fork `op.pipe(sleeps.provide)`, wait for `sleeps.awaitArmed(duration)` and use `TestClock.adjust` to check just before and at the deadline.

## Verification

`bun run check` and [applicable browser tests](../../../AGENTS.md#verification--completion-criteria) must pass without diagnostics or skipped tests.
