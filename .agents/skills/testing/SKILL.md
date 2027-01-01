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
| Bounds | Last valid and first invalid values. Fill to capacity and try one more. Test quantities that fit only the larger capacity. | Exact rejection and zero writes. Measure actual admissions at the public limit. |
| Order and undo | Keep two eligible items. Change every saved field before undo. Retype original text. | Winner and remainder, all restored fields, absence of a stale result |
| Concurrency | Hold a lock until the competing request hits busy or schedules retry (`onSleep`). Commit between snapshot reads. Force a storage fault over HTTP. | Both outcomes, release and continued progress |
| Delivery | Fail blocked output. Close during the final write. Disconnect readers in either order. | Use a round trip to detect early acknowledgement. Send again to the survivor. |
| Recovery | Fault a partial write, sync or inserted row before readback. Interrupt the writer after rename (`interruptAt`). Try both live retry and reopening first. | Public error, cleanup and unchanged state. Count actual writes: a cached reply can hide a duplicate. |

See the [shared harness](./references/effect-native-and-concurrency.md#shared-test-harness), [barriers and timers](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers), [properties](./references/effect-native-and-concurrency.md#schemas-and-properties) and [fault cases](./references/high-rigor-harnesses.md).

Use [behavior probes](./references/effect-native-and-concurrency.md#behavior-probes) from `@starter/testing/behavior`: `interruptAt` signals cancellation inside the existing mask. `whilePaused` delays a success across a competing retry, including a rejected retry. `contendWrite` checks a typed busy failure; `contendProcess` coordinates a retrying child. `tailPair` changes only later bytes in each input. `observeRestart` reopens immediately. See [executable controls](../../../packages/testing/test/interleavings.test.ts) and [retry, commit, cancellation and replay](../../../packages/testing/test/behavior.test.ts).

## Effect tools

- `it.effect` from `@effect/vitest` supplies Scope, TestClock and TestConsole. `it.live` for real I/O. Return the Effect. Close an inner `Effect.scoped` to observe release.
- Assert both outcomes at the call site: `expect(yield* Effect.result(op)).toEqual(Result.fail(error))` and `expect(yield* Effect.result(retry)).toEqual(Result.succeed(value))`. Direct yields and `Effect.flip` can skip the assertion on the opposite outcome. Use `Effect.exit` for defects and interruption.
- `const f = yield* Effect.forkChild(op, { startImmediately: true })`. `Fiber.join(f)` replays the result, `Fiber.await(f)` gives the Exit and `Fiber.interrupt(f)` waits for cleanup.
- From `@starter/testing/sync`: `const g = yield* (yield* checkpoints).gate("write")`. The worker waits on `g.enter.pipe(Effect.asVoid)`. Use `expect(yield* g.observe(f)).toEqual({ entered: true })` before competing or interrupting. Early completion returns `{ entered: false, exit }`. Release with `yield* g.release`.
- From the same module: `onSleep(delay, notify)` observes a matching live delay. `const sleeps = yield* sleepWitness()` observes TestClock. Fork `op.pipe(sleeps.provide)`, wait for `sleeps.awaitArmed(duration)` and use `TestClock.adjust` to check just before and at the deadline.

## Verification

`bun run check` and [applicable browser tests](../../../AGENTS.md#verification--completion-criteria) must pass without diagnostics or skipped tests.
