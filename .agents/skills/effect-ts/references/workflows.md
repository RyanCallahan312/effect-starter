# Durable Workflows

Contents: [Signatures](#422-quick-signatures) · [In-memory proof](#minimal-422-pattern--in-memory-proof) · [Deadlines](#signal-deadlines) · [Rules](#rules)

Read this only for work that must survive suspension or process restart. Import from `effect/workflow` (unstable APIs are permitted by config).

## 4.2.2 Quick Signatures

- `Workflow.make(name, { payload, success, error, idempotencyKey })` -> `.toLayer(fn)`, `.execute(payload, { discard? })` (`discard: true` returns `executionId`), `.poll(executionId)`, `.resume(executionId)`, `.interrupt(executionId)`.
- `Workflow.withCompensation(effect, (value, cause) => Effect.Effect<void, never, R>)`: dual data-first or pipeable; top-level workflow steps only (not nested activities); runs LIFO on non-interrupted workflow failure—wrap compensating side effects in `Activity.make` so compensation is durable and replay-safe.
- `Activity.make({ name, success, error, execute })`, `Activity.retry({ times?, schedule?, while? })`, `Activity.CurrentAttempt` (1-based `Context.Reference<number>`), `Activity.idempotencyKey(name, { includeAttempt? })`.
- `DurableClock.sleep({ name, duration, inMemoryThreshold? })`: defaults to `60s` in-memory threshold (short sleeps run as in-memory activities advancing under `TestClock.adjust`; pass `inMemoryThreshold: Duration.zero` to force durable clock scheduling).
- `DurableDeferred.make(name, { success?, error? })`, `DurableDeferred.await(d)`, `DurableDeferred.token(d)`, `DurableDeferred.succeed(d, { token, value })`, `DurableDeferred.fail(d, { token, error })`.
- Engines: `WorkflowEngine.layerMemory` (self-contained unit tests); `ClusterWorkflowEngine.layer` from `effect/cluster` (requires `Sharding | MessageStorage`, pairs with `TestRunner.layer`).

## Minimal 4.2.2 Pattern & In-Memory Proof

Use a stable tag and business key. Count attempts outside the activity so a provider fake cannot hide duplicate calls.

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

## Signal deadlines

Persist a deadline once. Record the decision's trusted receipt time. Race the signal and the durable clock for a **wake-up**. Either can win on delayed replay. Before deciding timeout, await the engine's non-suspending read of the stored signal. A timestamp sampled before a delayed write is insufficient for a strict commit deadline; arbitrate atomically at the store in that case.

This example isolates the decision after wake-up. For a full workflow also pause the read, expire the clock and resume; assert which side effects run.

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

## Rules

- **Compensation:** use `() => port.release(id)` to preserve `this`. Scope finalizers can continue after a preceding failure. For strict LIFO, gate each undo on its predecessor's confirmed success. Set `times` even with backoff: `Schedule.min([Schedule.exponential("100 millis"), Schedule.spaced("10 seconds")])` caps the delay but runs forever. Persist remaining work and resume from the first unconfirmed undo. Test both blocked and exhausted retries. A perpetual retry strands the caller.
- **Signals:** export the typed deferred or a helper accepting the execution ID and explicit literal outcomes. Test both decisions from a separate caller.
- **External effects:** use stable business/activity keys. A provider may commit before its reply is lost. Reconcile by key or surface uncertainty after bounded retries. Releasing reservations on an unconfirmed payment failure can leave a customer charged.
- **Recovery:** version incompatible graphs, schemas and policies. Checkpoints belong in durable workflow/activity state. Interrupt, poll and resume through the engine. Use the memory engine for tests; compose durable sharding and storage in [deployment layers](./clustering.md).
