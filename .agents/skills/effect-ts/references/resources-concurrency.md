# Resources and concurrency

Contents: [Ownership](#ownership) · [Fibers](#fibers-and-synchronization) · [Coordination](#coordination-primitives) · [Parallelism](#bounded-parallelism) · [Failures](#supervising-failures) · [Time](#state-and-time)

## Ownership

`Effect.acquireRelease` registers cleanup in the owning Scope. `Effect.acquireUseRelease` brackets one use; `Effect.scoped` closes early. `Layer.effect` owns service lifetime; `Layer.effectDiscard` owns background work. Keep permit and connection waits interruptible.

For a handoff, register cleanup **at acquisition**. Keep the resource private until commit succeeds. Mask commit and the change of ownership together. `Effect.onInterrupt` alone misses preparation failures and defects. A lost external acknowledgement needs [reconciliation](./journals.md#commit-point). See [handoff test](./handoffs.md).

## Fibers and synchronization

- `yield* Effect.forkChild(task)` links to the parent; `yield* Effect.forkScoped(task)` to Scope closure. Neither joins. Reserve `Effect.forkDetach` for supervised work.
- `yield* Fiber.join(f)` replays the result. `yield* Fiber.interrupt(f)` waits for termination. For a nonblocking request, `f.interruptUnsafe()` signals immediately; `f.pollUnsafe()` gives `Exit | undefined`. Observe termination with `const exit = yield* Fiber.await(f)`.
- `Exit.hasInterrupts(exit)` includes mixed causes. For pure interruption use `Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)`.

## Coordination primitives

- One result: `Deferred.succeed(d, value)` wins once. `Deferred.await(d)` waits. `Deferred.poll(d)` returns an optional completion Effect.
- One state: `Ref.modify(ref, s => [out, next])`. Multiple cells: `yield* TxRef.make(initial)`, then `TxRef.get(cell)` / `TxRef.set(cell, next)` inside `Effect.tx(operation)`. Put the checks, reads and writes in one transaction and each snapshot in its own. Keep external effects out: the body can rerun. Race opposing writes across shared sources and sample totals during contention.
- Bounded `Queue.offer` waits for space. `Queue.end` drains; `Queue.shutdown` discards. [Reply dispatch](./subprocess-protocols.md) must never need the caller's permit.

## Bounded parallelism

- `Effect.forEach(items, run, { concurrency: n })` limits active jobs in one traversal. A shared `yield* Semaphore.make(n)` with `sem.withPermit(task)` caps work across calls. Distinguish job slots, provider calls and [cache misses](./caching.md). Test each bound where work enters. Hold `n` distinct jobs and count starts before release with one extra queued. A cached or duplicate job may bypass a provider gate.
- `Effect.zip` and `Effect.zipWith` use `{ concurrent: true }`. `Effect.all` fails fast; add `mode: "result"` for independent outcomes. `Effect.validate` accumulates failures. `Effect.partition(items, run, { concurrency })` and `Array.partition(items, toResult)` return `[passes, fails]`.

### Supervising failures

`Effect.onError` receives a Cause; `Effect.onExit` an Exit. Guard each item **before** `Effect.partition`: a Fail alongside a Die can surface as another defect. For a batch consuming rejections, rethrow all non-Fail reasons when **either** a defect or interruption is present. A failed reporter must preserve all original reasons. [Mixed cause examples](./supervision.md) cover partitioning and defect-only recovery.

## State and time

`yield* Clock.currentTimeMillis` for an instant. Use `Clock` for time and sleep, `DateTime` for domain timestamps. Global timers and `Date.now` bypass `TestClock`. See [timers and barriers](../../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers) and [scheduling](./scheduling.md).

```ts test
import { it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Number as Num,
  Ref,
  Semaphore,
} from "effect";
import { expect } from "vitest";

it.effect("cancels a waiting writer before the owner releases its permit", () =>
  Effect.gen(function* cancelWriter() {
    const sem = yield* Semaphore.make(1);
    const entered = yield* Deferred.make<undefined>();
    const writes = yield* Ref.make(0);

    const write = sem.withPermit(Ref.updateAndGet(writes, Num.increment));

    yield* Effect.scoped(
      Effect.gen(function* holdPermit() {
        yield* Effect.forkScoped(
          sem.withPermit(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never)
            )
          )
        );

        yield* Deferred.await(entered);

        const waiting = yield* Effect.forkChild(write, {
          startImmediately: true,
        });

        yield* Fiber.interrupt(waiting);
        expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
      })
    );

    expect(yield* write).toBe(1);
  })
);
```
