# Clustering and entities

Import from `effect/cluster`. The entity type, ID, and RPC schemas are durable routing keys. Validate ID lengths and preserve exact equality in SQL.

## 4.2.2 quick signatures

- `Entity.make(type, rpcs)` provides `.toLayer(build)`, `.of(handlers)` and `.client`. Default per-address handling is sequential. Use `Rpc.fork` only for independent work.
- `Entity.makeTestClient(entity, layer)` with `ShardingConfig.layer()` isolates handlers under `it.effect`. `TestRunner.layer` supplies live in-memory sharding and message storage for integration tests. Use `it.live` so shard assignment can advance.

## Minimal 4.2.2 entity & deterministic test proof

```ts test
import { it } from "@effect/vitest";
import { Effect, Layer, Ref, Schema } from "effect";
import { Entity, TestRunner } from "effect/cluster";
import { Rpc } from "effect/rpc";
import { expect } from "vitest";

export const RecordStep = Rpc.make("RecordStep", {
  payload: { step: Schema.NonEmptyString },
  success: Schema.Array(Schema.String),
});

export const GetSteps = Rpc.make("GetSteps", {
  success: Schema.Array(Schema.String),
});

export const OrderEntity = Entity.make("OrderEntity", [RecordStep, GetSteps]);

export const OrderEntityLayer = OrderEntity.toLayer(
  Effect.gen(function* makeOrderEntity() {
    const steps = yield* Ref.make<readonly string[]>([]);

    return OrderEntity.of({
      RecordStep: ({ payload }) =>
        Ref.updateAndGet(steps, (current) =>
          current.includes(payload.step) ? current : [...current, payload.step]
        ),
      GetSteps: () => Ref.get(steps),
    });
  })
);

it.live(
  "addresses distinct entity IDs and deduplicates repeated steps via TestRunner.layer",
  () =>
    Effect.gen(function* testOrderEntity() {
      const makeClient = yield* OrderEntity.client;
      const orderA = makeClient("ord-a");
      const orderB = makeClient("ord-b");

      yield* orderA.RecordStep({ step: "reserved" });
      yield* orderA.RecordStep({ step: "reserved" });
      yield* orderB.RecordStep({ step: "picked" });

      expect(yield* orderA.GetSteps()).toEqual(["reserved"]);
      expect(yield* orderB.GetSteps()).toEqual(["picked"]);
    }).pipe(
      Effect.provide(
        OrderEntityLayer.pipe(Layer.provideMerge(TestRunner.layer))
      )
    )
);
```

## Durable storage

`SingleRunner.layer({ runnerStorage: "sql" })` needs `SqlClient.SqlClient` and `Digest.Digest` (`Digest.layerWebCrypto` from `effect/crypto`). Share one runner with `ClusterWorkflowEngine.layer` and the entity layer. Persist domain transitions independently of message delivery. Deduplicate external writes by a stable provider key.

Use an independent handler test with `Entity.makeTestClient` or `TestRunner.layer` to isolate address routing. Exercise the real SQL graph separately via `yield* MyEntity.client`. Overlap two commands to one ID and send a distinct command to another. Close the graph; reopen on the same file in a disjoint scope. Read every step through the client and resume the [workflow](./workflows.md) after a lost provider reply. Count actual dispatches.
