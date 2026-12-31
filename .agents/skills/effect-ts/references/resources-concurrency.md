# Resources and Concurrency

Contents: [Ownership](#ownership) · [Fibers](#fibers-and-synchronization) · [Coordination](#coordination-primitives) · [Parallelism](#bounded-parallelism) · [Failures](#supervising-failures) · [Time](#state-and-time)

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

Observe every fallible fiber. `Effect.onError` receives a Cause, `Effect.onExit` an Exit.

- When `E` is preserved, forward `Effect.failCause(cause)` unchanged. For a defect-only observer, pass `Cause.fromReasons<never>(cause.reasons.filter(Cause.isDieReason))` only when `Cause.hasDies(cause)`. If recovery succeeds, propagate all unhandled reasons. Suspend hook construction (`Effect.suspend(() => observer(defects))`); if it fails, combine its cause with the original.
- When a batch consumes `E` as data, partition only pure typed failures. A mixed cause can conceal interruption or turn a rejection into a defect. Keep every non-Fail reason. Test combinations on **one item**, including cleanup failure, then check the reporter and whether later work started.

```ts test
import { it } from "@effect/vitest";
import { Cause, Effect } from "effect";
import { expect } from "vitest";

const protect = <A, E, R>(task: Effect.Effect<A, E, R>) =>
  Effect.catchCauseIf(
    task,
    (cause) => Cause.hasInterrupts(cause) || Cause.hasDies(cause),
    (cause) =>
      Effect.failCause(
        Cause.fromReasons<never>(
          cause.reasons.filter((r) => !Cause.isFailReason(r))
        )
      )
  );

it.effect("keeps only the fatal reasons when partitioning rejections", () =>
  Effect.gen(function* classify() {
    const rejected = Cause.fail("conflict");

    for (const fatal of [Cause.die("cleanup"), Cause.interrupt(1)]) {
      const mixed = Effect.failCause(Cause.combine(rejected, fatal));

      const exit = yield* Effect.exit(
        Effect.partition([mixed], protect, { concurrency: 1 })
      );

      expect(exit).toMatchObject({ cause: { reasons: fatal.reasons } });
    }
  })
);
```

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
