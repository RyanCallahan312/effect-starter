# Clustering and Entities

Read this only for distributed entities, sharding, or cluster-backed workflows. Import from `effect/cluster` (unstable APIs are permitted by config).

## Minimal 4.2.2 Entity & Deterministic Test Proof

Define `Rpc.make` methods, group them with `Entity.make`, register state and handlers with `.toLayer` + the entity's `.of(...)`, and exercise addressed entity IDs deterministically under `it.effect` with `Entity.makeTestClient` (plus `ShardingConfig.layer()`). When using full `TestRunner.layer` under `it.effect`'s frozen `TestClock`, note that `Sharding`'s shard-assignment loop waits on `Clock` — use `Entity.makeTestClient` for fast unit tests, or provide `TestRunner.layer` with `TestClock.adjust` / live clock in integration tests.

```ts test
import { it } from "@effect/vitest";
import { Effect, Ref, Schema } from "effect";
import { Entity, ShardingConfig } from "effect/cluster";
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

it.effect("addresses distinct entity IDs and deduplicates repeated steps", () =>
  Effect.gen(function* testOrderEntity() {
    const makeClient = yield* Entity.makeTestClient(
      OrderEntity,
      OrderEntityLayer
    );

    const orderA = yield* makeClient("ord-a");
    const orderB = yield* makeClient("ord-b");

    yield* orderA.RecordStep({ step: "reserved" });
    yield* orderA.RecordStep({ step: "reserved" });
    yield* orderB.RecordStep({ step: "picked" });

    expect(yield* orderA.GetSteps()).toEqual(["reserved"]);
    expect(yield* orderB.GetSteps()).toEqual(["picked"]);
  }).pipe(Effect.provide(ShardingConfig.layer()))
);
```

## Choose

- Define Schema-backed RPC payload, success, and typed-error contracts first.
- Define an addressable entity with `Entity.make`, then register handlers with the returned entity's `.toLayer` and `.of(...)` methods.
- Access entity clients via `yield* MyEntity.client` and address by entity id. Handlers run sequentially per entity by default; opt into concurrent reads with `Rpc.fork` only when state and ordering make it safe.
- Use `TestRunner.layer` for in-memory cluster tests.

## Rules

- Treat entity type, entity id, and RPC schemas as durable routing contracts. Enforce bounded ID lengths at ingress and case-exact/binary key equality (or canonical encoding) when persisting entity state in SQL so case-insensitive SQL collations never merge distinct entity IDs (`ord-A` vs `ord-a`) or exceed column limits.
- Keep entity-domain handlers independent of transport and storage. Compose socket/HTTP transport, Sharding, and message storage in deployment Layers.
- Choose persistence, deduplication, retry, and external-effect idempotency as separate policies. Persisted messaging does not make an external side effect exactly once.
- Choose local, SQL, or caller-provided storage from deployment needs; SQL is not an inherent cluster requirement. When shipping a SQL-backed entity or workflow layer, test recovery by reopening the layer in a disjoint scope against the same database, and test overlapping writes to verify mailbox serialization preserves every step.

## Do not

- Do not put transport sockets, storage clients, or deployment credentials in entity behavior.
- Do not assume volatile messages survive failure, or that persisted messages eliminate duplicate delivery and recovery work.
- Do not fork entity handlers merely to improve throughput without defining ordering, mailbox, and concurrent-state safety.

For advanced options (sharding, message storage, `ClusterWorkflowEngine`), run: `bun run lookup-api --module effect/cluster <Symbol>`.
