# Resources and Concurrency

See [scheduling](./scheduling.md) for retry, repeat, and time policy.

## Ownership

- `Effect.acquireRelease` creates a reusable scoped resource; its finalizer runs when the owning Scope closes.
- `Effect.acquireUseRelease` is the local acquire/use/release bracket.
- `Effect.scoped` closes a local Scope when its effect completes.
- `Layer.effect` acquires a service for the Layer lifetime.
- `Layer.effectDiscard` with `Effect.forkScoped` owns lifecycle work without a service.

Use `Effect.ensuring` for unconditional follow-up, not as the default resource constructor. Readers, subscriptions, sockets, and child fibers must have an explicit owner; normal completion, failure, interruption, and early termination must all release them.

## Fibers and synchronization

- `forkChild` is interrupted with its parent but is not automatically joined.
- `forkScoped` is interrupted when its Scope closes; prefer it for owned background work.
- `forkDetach` deliberately outlives its parent; use only with an explicit supervisor.

Starting a fiber does not prove it reached meaningful work. Coordinate startup with `Deferred`, `Queue`, `Latch`, or another explicit signal. See [deterministic tests](../../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers).

## Coordination primitives

| Need | Primitive | Wait and ownership |
| --- | --- | --- |
| One result or startup signal shared by many fibers | `Deferred` | `Deferred.await` waits. First completion wins; duplicates return `false`. |
| Observe completion without waiting | `Deferred.poll` | Returns an optional completion effect. Avoid a second boolean for the same turn. |
| Counter, latest snapshot or pending map | `Ref` | `Ref.modify` computes a result and new state atomically; never block inside the update. |
| Many messages with backpressure | `Queue` | A bounded offer waits for capacity. `Queue.end` allows draining; `Queue.shutdown` discards buffered items. |
| Maximum concurrent users of a resource | `Semaphore` | The caller's `withPermit` owns both acquisition and release, including interruption. |

A reply dispatcher never needs a permit from a waiting request. A duplicate could otherwise block the only reader. [Drain inbound messages](./subprocess-protocols.md) before failing pending callers or closing the supervisor.

## Bounded parallelism

The workspace sets `missingConcurrencyOption: "error"` globally in `tsconfig.base.json`. Every `Effect.all` and `Effect.forEach` call must pass `concurrency` explicitly. Use `{ concurrency: 1 }` for sequential work or choose a finite bound based on connection, memory, and rate limits. `zip` / `zipWith` use `{ concurrent: true }` instead.

For a service-wide limit, share a semaphore across calls. Acquire **before** any provider starts. Block each provider in turn with all permits held; start a second batch and assert its entry count before release.

- Fail fast: `Effect.all(tasks, { concurrency: 4 })`.
- Preserve independent outcomes: `Effect.all(tasks, { concurrency: 4, mode: "result" })`.
- Separate outcomes: `Effect.partition`.
- Accumulate validation failures: `Effect.validate`.

Join fallible fibers or have a named supervisor report failures. Recover expected errors with `catchTag`, `catch`, or `catchIf`; reserve `catchCauseIf` for a true supervision boundary that must inspect defects or interruption. Do not turn interruption into a successful worker pass.

**Mixed `Fail + Interrupt` causes & supervision hooks:** `Effect.result` and `Effect.partition` recover a `Fail` reason even when `Cause.hasInterrupts(cause)` is true (unless a `Die` is present). In cancellation-sensitive batch loops, preserve interruption before partitioning (e.g., inspect `Cause.hasInterrupts(cause)` with `Effect.catchCause` / `Effect.exit` and re-fail with `Effect.failCause(cause)` instead of recording a rejection), and test `Cause.combine(Cause.fail(...), Cause.interrupt(...))` under `{ concurrency: 1 }` to verify later items never start. When running an observer/reporter hook (`onDefect`) on a failing cause, suspend hook construction (`Effect.suspend`) and preserve/combine remaining task failure and interruption reasons even if the hook itself fails or dies—never let a defecting reporter drop the original cause.

## State and time

Use `Ref` for process-local atomic state. Use transactional collections and `Effect.tx` when several in-memory changes must commit atomically. Neither is durable across process loss: persist checkpoints and leases.

Use `Clock` for now/sleeping and `DateTime` for domain timestamps. Global `Date`, `Date.now`, and timers bypass `TestClock` and make tests nondeterministic.

```ts test
import { it } from "@effect/vitest";
import { Deferred, Effect, Number as Num, Ref } from "effect";
import { expect } from "vitest";

it.effect(
  "coordinates fiber startup with Deferred and releases scoped resources",
  () =>
    Effect.gen(function* checkConcurrency() {
      const started = yield* Deferred.make<undefined>();
      const released = yield* Ref.make(0);

      yield* Effect.scoped(
        Effect.gen(function* runWorker() {
          yield* Effect.acquireRelease(Effect.void, () =>
            Ref.update(released, Num.increment)
          );

          yield* Effect.forkScoped(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never)
            )
          );

          yield* Deferred.await(started);
          expect(yield* Ref.get(released)).toBe(0);
        })
      );

      expect(yield* Ref.get(released)).toBe(1);

      const doubled = yield* Effect.forEach(
        [1, 2, 3],
        (n) => Effect.succeed(n * 2),
        {
          concurrency: 2,
        }
      );

      expect(doubled).toEqual([2, 4, 6]);
    })
);
```
