# Durable workflows

Contents: [Activities](#activities-and-replay) · [Rollback](#rollback) · [Signals](#signal-deadlines)

## Activities and replay

Import from `effect/workflow`. `Workflow.make(name, { payload, success, error, idempotencyKey })` provides `.toLayer(fn)` and `.execute(payload)`. With `{ discard: true }` execution returns the ID for `.interrupt(id)`, `.resume(id)` and `.poll(id)` (an Option of `Workflow.Complete` with `exit`, or `Workflow.Suspended`).

- `Activity.make({ name, success, error, execute })`; `Activity.retry({ times, schedule, while })`. `Activity.CurrentAttempt` starts at 1. Keep `Activity.idempotencyKey(name)` stable across retries. Count actual provider calls, including retries and replay.
- Reuse provider schemas in activity and final results. For a new receipt expose the stable IDs as named top-level fields; keep internal records private. Replay with unusual valid IDs and assert the complete public receipt. A stricter final constructor can fail **after** a charge.
- `WorkflowEngine.layerMemory` for tests. `ClusterWorkflowEngine.layer` from `effect/cluster` needs `Sharding` and `MessageStorage`; pair with `TestRunner.layer` or [durable storage](./clustering.md). Version incompatible graphs, schemas and policy changes.

```ts test
import { it } from "@effect/vitest";
import { Effect, Layer, Number as Num, Ref, Schema } from "effect";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
import { expect } from "vitest";

export class CarrierTransient extends Schema.TaggedError<
  CarrierTransient,
  { readonly brand: unique symbol }
>()("CarrierTransient", { attempt: Schema.Int }) {}

export const DispatchOrder = Workflow.make("DispatchOrder", {
  payload: { orderId: Schema.NonEmptyString },
  success: Schema.String,
  error: CarrierTransient,
  idempotencyKey: ({ orderId }) => orderId,
});

const dispatchLayer = (attempts: Ref.Ref<number>, failures: number) =>
  DispatchOrder.toLayer(
    Effect.fn("DispatchOrder.execute")(function* execute({ orderId }) {
      return yield* Activity.make({
        name: "DispatchCarrier",
        success: Schema.String,
        error: CarrierTransient,
        execute: Effect.gen(function* dispatch() {
          const attempt = yield* Ref.updateAndGet(attempts, Num.increment);

          if (attempt <= failures) {
            return yield* CarrierTransient.make({ attempt });
          }

          return `rcpt-${orderId}`;
        }),
      }).pipe(Activity.retry({ times: 2, while: Schema.is(CarrierTransient) }));
    })
  );

it.effect("retries once and replays without another provider call", () =>
  Effect.gen(function* replay() {
    const attempts = yield* Ref.make(0);

    const layer = dispatchLayer(attempts, 1).pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory)
    );

    const dispatch = DispatchOrder.execute({ orderId: "ord-1" });

    const results = yield* Effect.all([dispatch, dispatch], {
      concurrency: 1,
    }).pipe(Effect.provide(layer));

    expect(results).toEqual(["rcpt-ord-1", "rcpt-ord-1"]);
    expect(yield* Ref.get(attempts)).toBe(2);
  })
);

it.effect("returns a typed failure when every attempt fails", () =>
  Effect.gen(function* exhaust() {
    const attempts = yield* Ref.make(0);

    const layer = dispatchLayer(attempts, 5).pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory)
    );

    const failure = yield* DispatchOrder.execute({ orderId: "ord-2" }).pipe(
      Effect.provide(layer),
      Effect.flip
    );

    expect(failure.attempt).toBe(3);
    expect(yield* Ref.get(attempts)).toBe(3);
  })
);
```

## Rollback

`Workflow.withCompensation(step, (value, cause) => undo)` registers an `Effect.Effect<void, never, R>` undo at workflow level, outside nested activities. On non-interrupted failure, undo runs in reverse order. Wrap external undo in an `Activity` with its own stable key. Preserve the receiver via `() => port.release(id)`.

- For strict ordering, gate each undo on confirmed success of its predecessor. A dying finalizer alone cannot stop later finalizers. Bound attempts with `times` or `Schedule.upTo({ times: n })`. Capping the delay with `Schedule.min` alone can retry forever.
- Test a blocked release and exhausted retries. Retain remaining work and resume at the first unconfirmed undo. A lost payment reply can still mean a charge. Reconcile by key or report uncertainty before releasing holds.

## Signal deadlines

`DurableDeferred.make(name, { success, error })`: use `DurableDeferred.await(d)` and `DurableDeferred.token(d)` in the workflow. Send `DurableDeferred.succeed(d, { token, value })` or `DurableDeferred.fail(d, { token, error })` from a separate caller. Expose typed outcomes. Test both decisions. `DurableClock.sleep({ name, duration, inMemoryThreshold })` uses an in-memory threshold of 60s by default; `Duration.zero` forces durable scheduling.

Persist one deadline and the trusted receipt time. The race only wakes the workflow. Before a timeout, read the stored signal via `engine.deferredResult(d)`; either wake-up can win on delayed replay. If the deadline concerns commit time, arbitrate atomically in the store. Pause the read, advance past the deadline, resume and assert effects. This test isolates the decision.

```ts test
import { it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { expect } from "vitest";

const received = DurableDeferred.make("ReceivedAt", { success: Schema.Int });

const WindowCheck = Workflow.make("WindowCheck", {
  payload: { id: Schema.String, deadline: Schema.Int },
  success: Schema.Boolean,
  idempotencyKey: ({ id }) => id,
});

const windowLayer = WindowCheck.toLayer(
  Effect.fn("WindowCheck.execute")(function* execute({ deadline }) {
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const stored = yield* engine.deferredResult(received);

    return Option.isSome(stored) && (yield* stored.value) < deadline;
  })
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

    expect(yield* check("early", 9)).toBe(true);
    expect(yield* check("boundary", 10)).toBe(false);
    expect(yield* check("late", 11)).toBe(false);
    expect(yield* WindowCheck.execute({ id: "missing", deadline: 10 })).toBe(
      false
    );
  }).pipe(Effect.provide(windowLayer))
);
```
