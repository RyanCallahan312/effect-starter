# Durable Workflows

Contents: [Signatures](#422-quick-signatures) · [In-memory proof](#minimal-422-pattern--in-memory-proof) · [Rules](#rules)

Read this only for work that must survive suspension or process restart. Import from `effect/workflow` (unstable APIs are permitted by config).

## 4.2.2 Quick Signatures

- `Workflow.make(name, { payload, success, error, idempotencyKey })` -> `.toLayer(fn)`, `.execute(payload, { discard? })` (`discard: true` returns `executionId`), `.poll(executionId)`, `.resume(executionId)`, `.interrupt(executionId)`.
- `Workflow.withCompensation(effect, (value, cause) => Effect.Effect<void, never, R>)`: dual data-first or pipeable; top-level workflow steps only (not nested activities); runs LIFO on non-interrupted workflow failure—wrap compensating side effects in `Activity.make` so compensation is durable and replay-safe.
- `Activity.make({ name, success, error, execute })`, `Activity.retry({ times?, schedule?, while? })`, `Activity.CurrentAttempt` (1-based `Context.Reference<number>`), `Activity.idempotencyKey(name, { includeAttempt? })`.
- `DurableClock.sleep({ name, duration, inMemoryThreshold? })`: defaults to `60s` in-memory threshold (short sleeps run as in-memory activities advancing under `TestClock.adjust`; pass `inMemoryThreshold: Duration.zero` to force durable clock scheduling).
- `DurableDeferred.make(name, { success?, error? })`, `DurableDeferred.await(d)`, `DurableDeferred.token(d)`, `DurableDeferred.succeed(d, { token, value })`, `DurableDeferred.fail(d, { token, error })`.
- Engines: `WorkflowEngine.layerMemory` (self-contained unit tests); `ClusterWorkflowEngine.layer` from `effect/cluster` (requires `Sharding | MessageStorage`, pairs with `TestRunner.layer`).

## Minimal 4.2.2 Pattern & In-Memory Proof

Define `Workflow.make` with a stable tag, schemas, and a deterministic business `idempotencyKey`. Wrap replayable external steps in `Activity.make` and test replay, idempotency, and transient retry with `WorkflowEngine.layerMemory`.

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

const makeDispatchLayer = (
  attempts: Ref.Ref<number>,
  dispatches: Ref.Ref<ReadonlyMap<string, string>>
) =>
  DispatchOrder.toLayer(
    Effect.fn("DispatchOrder.execute")(function* execute(payload) {
      const receipt = yield* Activity.make({
        name: "DispatchCarrier",
        success: Schema.String,
        error: CarrierTransient,
        execute: Effect.gen(function* dispatchCarrier() {
          const existing = (yield* Ref.get(dispatches)).get(payload.orderId);

          if (existing !== undefined) {
            return existing;
          }

          const attempt = yield* Ref.updateAndGet(attempts, Num.increment);

          if (attempt === 1) {
            return yield* CarrierTransient.make({ attempt });
          }

          const nextReceipt = `rcpt-${payload.orderId}`;
          yield* Ref.update(
            dispatches,
            (map) => new Map([...map, [payload.orderId, nextReceipt]])
          );

          return nextReceipt;
        }),
      }).pipe(
        Activity.retry({
          times: 2,
          while: Schema.is(CarrierTransient),
        })
      );

      return receipt;
    })
  );

it.effect("replays idempotently and retries transient activity failures", () =>
  Effect.gen(function* testDispatchWorkflow() {
    const attempts = yield* Ref.make(0);
    const dispatches = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    const layer = makeDispatchLayer(attempts, dispatches).pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory)
    );

    const result = yield* Effect.gen(function* runTwice() {
      const first = yield* DispatchOrder.execute({ orderId: "ord-1" });
      const second = yield* DispatchOrder.execute({ orderId: "ord-1" });

      return { first, second };
    }).pipe(Effect.provide(layer));

    expect(result.first).toBe("rcpt-ord-1");
    expect(result.second).toBe("rcpt-ord-1");
    expect((yield* Ref.get(dispatches)).size).toBe(1);
  })
);
```

## Rules

- **Reverse compensation:** call methods through their service (`() => port.release(id)`) to preserve `this`. If strict rollback order matters, await durable completion of each undo before the next; queuing a failed undo alone cannot establish that order. Scope unwinding can run other finalizers after one dies. Bound retries; persist outstanding work and resume the remaining reverse sequence from the first unconfirmed undo. Test a blocked retry and sustained outage: no hanging caller, skipped predecessor or premature next undo.
- **External signals:** expose a decision helper accepting explicit literal outcomes or a typed deferred from the package entry, keyed by execution ID. Exercise both decisions through that public API from a separate caller.

- **Idempotent external effects & ambiguous outcomes:** activities can rerun after an external call or DB commit—key every external write by business/activity idempotency key; never claim exactly-once delivery or use random request IDs as `idempotencyKey`. Distinguish uncertain/lost-reply failures on side-effecting calls (e.g., payment charges) from confirmed no-write rejections: after bounded retries, reconcile the uncertain outcome durably by key (or surface an indeterminate/reconciliation state rather than compensating a possibly committed charge) before releasing upstream reservations.
- **Durable deadline arbitration:** Effect 4.2.2 caches a `DurableDeferred` vs `DurableClock` race only when a branch wins on a run, not when the clock completes while suspended—so a late signal arriving before replay can overtake an already-fired deadline. Persist the deadline and decision timestamp (or arbitrate completion through a single durable state/activity) and test delayed replay after both clock expiry and late arrival.
- **Versioning & recovery:** bump workflow tag/revision for incompatible activity graphs, schemas, or policies; compose revision-sensitive policy before defining the workflow/activity; keep recovery checkpoints in durable workflow/activity state (projections are observability only).
- **Interruption & deployment:** callers can interrupt, poll, and resume executions—never use `WorkflowEngine.layerMemory` as production durability, and keep sharding/storage wiring in deployment layers ([clustering.md](./clustering.md)).
