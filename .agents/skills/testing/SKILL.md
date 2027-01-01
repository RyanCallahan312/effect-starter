---
name: testing
description: Design, write, debug or review Effect tests in this workspace. Use for reproductions, verification gates, timers, concurrency, schemas and capabilities. Do not use for copy edits or pure refactors with no test changes.
---

# Testing Effect

Reproduce bugs on unchanged code. Derive expectations independently. What plausible mistake would still pass the happy path? Choose an input or ordering that exposes it at the public boundary. Helpers return observations; keep `expect` in tests.

## Behavioral evidence

| Promise | Distinguishing case | Observe |
| --- | --- | --- |
| Values | Unequal contributions to one bucket, removal, moves both ways | Each subtotal and the final result |
| Bounds | Last valid, first invalid, quantity fitting only the larger capacity | Actual admissions up to the limit, precise rejection and zero unintended writes |
| Encoding and chunks | Raw numeric tokens, suffix-only changes beyond one read, invalid UTF-8 inside a complete record | Exact interpretation, full input identity and rejection where required |
| Order and undo | Two eligible items. Change every saved field. Retype original text. | Winner, remainder, restored fields and absence of stale results |
| Concurrency | Hold a lock through the rival's busy result or retry. Commit between reads. Delay a success across a rejected retry. | Both outcomes, one coherent snapshot, fresh next read and continued progress |
| Delivery | Block output, then fail or cancel it. Disconnect readers in either order. | Peer trace through close, acknowledgement order and survivor progress |
| Before commit | Fault staging, sync or transactional readback. Reopen before retry. | For atomic writes: prior durable state, cleanup and reusable identity |
| After commit | Lose the acknowledgement or interrupt publication after rename. | Preserved commit, reader visibility and physical write counts across replay |

See the [shared harness](./references/effect-native-and-concurrency.md#shared-test-harness), [barriers and timers](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers), [properties](./references/effect-native-and-concurrency.md#schemas-and-properties) and [fault cases](./references/high-rigor-harnesses.md).

Choose a [behavior probe](./references/effect-native-and-concurrency.md#behavior-probes) by the evidence needed. Check the [commit boundary](./references/effect-native-and-concurrency.md#recovery) and [what the assertion could miss](./references/effect-native-and-concurrency.md#sensitivity).

## Effect tools

- `it.effect` from `@effect/vitest` supplies Scope, TestClock and TestConsole. `it.live` for real I/O. Return the Effect. Close an inner `Effect.scoped` to observe release.
- For fallible outcomes under test, including retries and replay, assert at the call site: `expect(yield* Effect.result(op)).toEqual(Result.fail(error))` and `expect(yield* Effect.result(retry)).toEqual(Result.succeed(value))`. Direct yields and `Effect.flip` can skip the assertion on the opposite outcome. Use `Effect.exit` for defects and interruption.
- `const f = yield* Effect.forkChild(op, { startImmediately: true })`. `Fiber.join(f)` replays the result, `Fiber.await(f)` gives the Exit and `Fiber.interrupt(f)` waits for cleanup.
- From `@starter/testing/sync`: `const g = yield* (yield* checkpoints).gate("write")`. Block on `Effect.asVoid(g.enter)`. Assert `yield* g.observe(f)` equals `{ entered: true }` before competing. Early exit gives `{ entered: false, exit }`. Release with `yield* g.release`.
- If either sequential hook can block the other, [race both labeled observations](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers) with `Effect.raceFirst`. Assert which entered first so reversed order fails without a timeout.
- From the same module: `onSleep(delay, notify)` observes a matching live delay. `const sleeps = yield* sleepWitness()` observes TestClock. Fork `op.pipe(sleeps.provide)`, wait for `sleeps.awaitArmed(duration)` and use `TestClock.adjust` to check just before and at the deadline.

## Verification

`bun run check` and [applicable browser tests](../../../AGENTS.md#verification--completion-criteria) must pass without diagnostics or skipped tests.
