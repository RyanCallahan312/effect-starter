# Resources and Concurrency

See [scheduling](./scheduling.md) for retry, repeat and time policy.

## Ownership

- `Effect.acquireRelease` registers in the owning Scope. Use `Effect.acquireUseRelease` for a local bracket, `Effect.scoped` to close early, `Effect.ensuring` for unconditional cleanup. `Layer.effect` owns a service for its Layer lifetime. Use `Layer.effectDiscard` for scoped background work.
- Cover success, failure, cancellation and early end. Keep permit/connection waits interruptible. Mask only the handoff to the owner; cancellation during a queued write must never publish it later.

## Fibers and synchronization

`yield* Effect.forkChild(task)` links interruption to the parent; `Effect.forkScoped(task)` links it to Scope closure. Neither joins automatically. Use `Effect.forkDetach` only with an explicit supervisor. `yield* Fiber.join(f)` replays the result. `yield* Fiber.interrupt(f)` waits for termination; inspect the exit with `yield* Fiber.await(f)`. Signal startup inside the operation. See [timers and barriers](../../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers).

## Coordination primitives

- One result: `Deferred.succeed(d, value)` wins once. `Deferred.await(d)` waits. `Deferred.poll(d)` returns an optional completion Effect.
- Atomic process-local updates: `Ref.modify` returns `[result, next]`; never block in the update. For several transactional collections use `Effect.tx`. Persist durable checkpoints and leases.
- Backpressure: bounded `Queue.offer` waits for capacity. `Queue.end` drains, `Queue.shutdown` discards. A reply dispatcher must never need a permit held by a waiting request. [Drain inbound messages](./subprocess-protocols.md) before failing pending callers.
- Global limit: share `yield* Semaphore.make(limit)` across batches. Acquire via `sem.withPermit(task)` before any provider call. At capacity, start another batch and check entry counts before releasing each provider in turn.

## Bounded parallelism

Always pass `concurrency` to `Effect.forEach` and `Effect.all` (`1` sequential; choose a finite budget). `Effect.zip` and `Effect.zipWith` take `{ concurrent: true }`. `Effect.all(tasks, { concurrency: 4 })` fails fast; add `mode: "result"` for independent outcomes, use `Effect.validate` for accumulated failures.

### Supervising failures

- Join fallible fibers or report via a named supervisor. Prefer `Effect.catchTag` for typed errors. `Effect.onError` receives a Cause, `Effect.onExit` an Exit.
- `Effect.result` and `Effect.partition` can recover a `Fail` combined with interruption. Before classifying rejections inspect `Effect.exit(task)`. If `Cause.hasInterrupts(cause)` or `Cause.hasDies(cause)`, propagate `Effect.failCause(cause)`. `Cause.hasInterruptsOnly` misses mixed causes. Test `Cause.combine(Cause.fail(error), Cause.interrupt())` with concurrency 1 and assert later work never starts.
- Suspend observer construction with `Effect.suspend(() => observer(cause))`. If it fails or dies, combine its cause with the original. Verify both reasons survive a throwing hook.

## State and time

Use `Clock` for time and sleep, `DateTime` for domain timestamps. Avoid global timers and `Date.now` which bypass `TestClock`.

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
