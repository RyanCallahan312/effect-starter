# Durable workflow deadlines

Contents: [Receipt time](#receipt-time) · [Late registration](#late-registration)

## Receipt time

`DurableDeferred.make(name, { success, error })`: use `DurableDeferred.await(d)` and `DurableDeferred.token(d)` in the workflow. Send `DurableDeferred.succeed(d, { token, value })` or `DurableDeferred.fail(d, { token, error })` from a separate caller. Expose typed outcomes. Test both decisions. `DurableClock.sleep({ name, duration, inMemoryThreshold })` uses an in-memory threshold of 60s by default; `Duration.zero` forces durable scheduling.

Persist one absolute deadline and a trusted receipt time. On replay, request only the time remaining. If the deadline passed, skip scheduling. A race only wakes the workflow: read `engine.deferredResult(d)` even after a timeout. If commit time decides eligibility, arbitrate in the store.

## Late registration

This test observes the requested delay on a late start and checks receipts on both sides of the deadline after expiry.

```ts test
import { it } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import {
  DurableClock,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
} from "effect/workflow";
import { expect } from "vitest";

const received = DurableDeferred.make("ReceivedAt", { success: Schema.Int });

const WindowCheck = Workflow.make("WindowCheck", {
  payload: { id: Schema.String, deadline: Schema.Int },
  success: Schema.Boolean,
  idempotencyKey: ({ id }) => id,
});

const expiration = (duration: number) =>
  DurableClock.sleep({
    name: "Deadline",
    duration,
    inMemoryThreshold: Duration.zero,
  });

const register = (sleep: typeof expiration) =>
  WindowCheck.toLayer(
    Effect.fn("WindowCheck.execute")(function* execute({ deadline }) {
      const now = yield* Clock.currentTimeMillis;

      if (now < deadline) {
        yield* DurableDeferred.raceAll({
          name: "ApprovalWindow",
          success: Schema.Void,
          error: Schema.Never,
          effects: [
            DurableDeferred.await(received).pipe(Effect.asVoid),
            sleep(deadline - now),
          ],
        });
      }

      const engine = yield* WorkflowEngine.WorkflowEngine;
      const stored = yield* engine.deferredResult(received);

      return Option.isSome(stored) && (yield* stored.value) < deadline;
    })
  );

const windowLayer = (requested: Deferred.Deferred<number>) =>
  register((delay) =>
    Deferred.succeed(requested, delay).pipe(Effect.andThen(expiration(delay)))
  ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory));

it.effect("checks persisted receipt time against the exclusive deadline", () =>
  Effect.gen(function* checkWindow() {
    const check = Effect.fn("WindowCheck.test")(function* check(
      id: string,
      at: number
    ) {
      const payload = { id, deadline: 10 };
      const executionId = yield* WindowCheck.executionId(payload);

      const token = DurableDeferred.tokenFromExecutionId(received, {
        workflow: WindowCheck,
        executionId,
      });

      yield* DurableDeferred.succeed(received, { token, value: at });

      return yield* WindowCheck.execute(payload);
    });

    yield* TestClock.adjust(6);
    const requested = yield* Deferred.make<number>();
    yield* Effect.gen(function* delayed() {
      const active = yield* Effect.forkChild(
        WindowCheck.execute({ id: "delayed", deadline: 10 })
      );

      expect(yield* Deferred.await(requested)).toBe(4);
      yield* TestClock.adjust(0);
      yield* TestClock.adjust(3);
      expect(active.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(active)).toBe(false);
    }).pipe(Effect.provide(windowLayer(requested)));

    yield* TestClock.adjust(1);
    const late = yield* Deferred.make<number>();
    const afterDeadline = windowLayer(late);
    yield* Effect.gen(function* expired() {
      expect(yield* check("early", 9)).toBe(true);
      expect(yield* check("boundary", 10)).toBe(false);
      expect(yield* check("late", 11)).toBe(false);
      expect(
        yield* Effect.raceFirst(
          WindowCheck.execute({ id: "missing", deadline: 10 }),
          Deferred.await(late)
        )
      ).toBe(false);
      expect(yield* Deferred.isDone(late)).toBe(false);
    }).pipe(Effect.provide(afterDeadline));
  })
);
```
