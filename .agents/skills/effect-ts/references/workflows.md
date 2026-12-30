# Durable Workflows

Read this only for work that must survive suspension or process restart. Use `effect/workflow`; verify every constructor, Layer, and storage requirement against installed 4.2.2 source.

## Choose

- Define `Workflow.make` with a stable tag plus payload, success, and typed error schemas. Derive its idempotency key from stable business identity.
- Register an implementation with the returned workflow's `.toLayer` method.
- Put replayable durable steps in `Activity.make`; retry only classified transient typed failures.
- Use `DurableClock` and `DurableDeferred` for durable waiting and signaling.
- Use `Workflow.withCompensation` only at the supported top-level workflow scope, not in arbitrary nested activities.

## Rules

- Treat interruption as a normal lifecycle: callers can interrupt, poll, and resume executions. Make cleanup, compensation, and operator recovery paths deliberate.
- An activity can rerun after an external effect or database commit. Make every external write idempotent or reconcilable; activity replay is not exactly-once delivery.
- Change the workflow tag/revision when a durable activity graph, schema, or persisted policy is incompatible with existing executions. Recover stopped or interrupted work through an explicit restart path.
- Compose revision-sensitive policy before defining the workflow or activity; do not expose it as per-execution mutation.
- Keep workflow correctness checkpoints in durable workflow/activity state; operational projections are observability, not the recovery authority.

## Example

Define the workflow with a business idempotency key and wrap replayable work in `Activity.make`. Under `WorkflowEngine.layerMemory`, a second execution with the same idempotency key replays the recorded result without rerunning the activity:

```ts test
import { it } from "@effect/vitest";
import { Effect, Layer, Number as Num, Ref, Schema } from "effect";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
import { expect } from "vitest";

const ChargeOrder = Workflow.make("ChargeOrder", {
  payload: { orderId: Schema.NonEmptyString },
  success: Schema.String,
  idempotencyKey: ({ orderId }) => orderId,
});

it.effect(
  "deduplicates executions and memoizes activities by idempotency key",
  () =>
    Effect.gen(function* checkWorkflow() {
      const attempts = yield* Ref.make(0);

      const workflowLayer = ChargeOrder.toLayer(({ orderId }) =>
        Activity.make({
          name: "charge-order",
          success: Schema.String,
          execute: Ref.updateAndGet(attempts, Num.increment).pipe(
            Effect.map((count) => `${orderId}:${count}`)
          ),
        })
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory));

      const [first, second] = yield* Effect.gen(function* runTwice() {
        const one = yield* ChargeOrder.execute({ orderId: "ord-1" });
        const two = yield* ChargeOrder.execute({ orderId: "ord-1" });

        return [one, two] as const;
      }).pipe(Effect.provide(workflowLayer));

      expect(first).toBe("ord-1:1");
      expect(second).toBe("ord-1:1");
      expect(yield* Ref.get(attempts)).toBe(1);
    })
);
```

## Do not

- Do not use `WorkflowEngine.layerMemory` as production durability.
- Do not use random request IDs as an idempotency key or claim external effects are exactly once.
- Do not put deployment-specific sharding or message storage in workflow domain logic; read [clustering.md](./clustering.md) when cluster wiring is required.

Pinned starting points:

- `node_modules/effect/src/workflow/Workflow.ts`
- `node_modules/effect/src/workflow/Activity.ts`
- `node_modules/effect/src/workflow/WorkflowEngine.ts`
