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

`Workflow.withCompensation(step, (value, cause) => undo)` registers an `Effect.Effect<void, never, R>` undo at workflow level, outside nested activities. For ordinary failures, undo runs in reverse registration order. Wrap external undo in an `Activity` with its own stable key. Preserve the receiver via `() => port.release(id)`.

- For strict ordering, gate each undo on confirmed success of its predecessor. A dying finalizer alone cannot stop later finalizers. Bound attempts with `times` or `Schedule.upTo({ times: n })`. Capping the delay with `Schedule.min` alone can retry forever.
- Test a blocked release and exhausted retries. Keep the provider down beyond the last delay and verify the foreground call settles. Retain remaining work and resume at the first unconfirmed undo.
- A lost reply can still mean a completed charge. Record each attempt's outcome under a durable key. A later interrupt can hide the earlier ambiguous result from compensation. Reconstruct uncertainty from journaled results on replay; release holds only after confirming no charge. Test interruption during retry backoff against SQL with a provider that records the charge before losing its reply.

## Signal deadlines

Use `DurableDeferred` for decisions and `DurableClock.sleep` for durable timers. Persist an absolute deadline; on replay request only the remaining delay. Even if the timer wins, check the stored receipt time. See [late registration and timeout tests](./workflow-deadlines.md).
