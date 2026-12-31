---
name: testing
description: Design, write, debug or review Effect tests in this workspace. Use for reproductions, verification gates, timers, concurrency, schemas and capabilities. Do not use for copy edits or pure refactors with no test changes.
---

# Testing Effect

Reproduce bugs on unchanged code. Derive expectations independently. Tests should distinguish a plausible broken implementation from the right behavior. Return observations from helpers; keep `expect` in the test.

- `it.effect` supplies Scope, TestClock and TestConsole. `it.live` is for real I/O. `Effect.scoped` closes an inner scope early. `yield* Effect.flip(op)` exposes typed failures; check fields. `Effect.exit` preserves defects, interruption and mixed causes.
- A one-shot signal is `yield* Deferred.make<undefined>()` then `yield* Deferred.succeed(signal, undefined)`. For a barrier, `const sync = yield* checkpoints; const gate = yield* sync.gate("step")` from `@starter/testing/sync`. Block inside the operation with `gate.enter.pipe(Effect.asVoid)`, await `gate.entered`, observe the competitor, then `yield* gate.release` or interrupt and prove progress.
- For timers, `const sleeps = yield* sleepWitness()`; fork `op.pipe(sleeps.provide)` and await `sleeps.awaitArmed(duration)` before `TestClock.adjust`. Exercise two settings and both sides of each bound.

## Behavioral evidence

| Risk | What the test observes | Reference |
| --- | --- | --- |
| Concurrent writes | Two independent clients contend for the same version. Prove overlap, both replies and durable state. | [Races](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers) |
| Recovery | Fail after partial progress. Check cleanup, retry, restart and the last externally visible write or acknowledgement. | [Fault cases](./references/high-rigor-harnesses.md) |
| Stateful behavior | Repeat with distinct inputs. Check identities, ordering and exact state, including after rejection. | [Properties](./references/effect-native-and-concurrency.md#schemas-and-properties) |

See the [shared harness](./references/effect-native-and-concurrency.md#shared-test-harness) for log capture, scoped files, environments and module checks.

## Verification

`bun run check` and [applicable browser tests](../../../AGENTS.md#verification--completion-criteria) must pass without diagnostics or skipped tests.
