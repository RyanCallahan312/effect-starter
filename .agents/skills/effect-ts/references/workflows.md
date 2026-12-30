# Durable Workflows

Read this only for work that must survive suspension or process restart. Import from `effect/workflow` (unstable APIs are permitted by config).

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

## Choose

- Define `Workflow.make` with a stable tag plus payload, success, and typed error schemas. Derive its idempotency key from stable business identity.
- Register an implementation with the returned workflow's `.toLayer` method.
- Put replayable durable steps in `Activity.make`; retry only classified transient typed failures via `Activity.retry` (read `Activity.CurrentAttempt` if you need the current attempt number).
- `WorkflowEngine.layerMemory` is self-contained for unit tests — you do not need `ClusterWorkflowEngine` unless testing cluster-backed execution.
- Use `DurableClock` and `DurableDeferred` for durable waiting and signaling.
- Use `Workflow.withCompensation` only at the supported top-level workflow scope, not in arbitrary nested activities.

## Rules

- Treat interruption as a normal lifecycle: callers can interrupt, poll, and resume executions. Make cleanup, compensation, and operator recovery paths deliberate.
- An activity can rerun after an external effect or database commit. Make every external write idempotent or reconcilable by business key; activity replay is not exactly-once delivery.
- Change the workflow tag/revision when a durable activity graph, schema, or persisted policy is incompatible with existing executions. Recover stopped or interrupted work through an explicit restart path.
- Compose revision-sensitive policy before defining the workflow or activity; do not expose it as per-execution mutation.
- Keep workflow correctness checkpoints in durable workflow/activity state; operational projections are observability, not the recovery authority.

## Do not

- Do not use `WorkflowEngine.layerMemory` as production durability.
- Do not use random request IDs as an idempotency key or claim external effects are exactly once.
- Do not put deployment-specific sharding or message storage in workflow domain logic; read [clustering.md](./clustering.md) when cluster wiring is required.

For advanced options (compensation, durable clocks, cluster workflow engine), run: `bun run lookup-api --module effect/workflow <Symbol>`.
