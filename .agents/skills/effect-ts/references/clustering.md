# Clustering and Entities

Read this only for distributed entities, sharding, or cluster-backed workflows. Use `effect/cluster`; inspect installed 4.2.2 source before implementation.

## Choose

- Define Schema-backed RPC payload, success, and typed-error contracts first.
- Define an addressable entity with `Entity.make`, then register handlers with the returned entity's `.toLayer` method.
- Use an entity client for requests addressed by entity id. Handlers are sequential by default; opt into concurrent execution only when state and ordering make it safe.
- Use `TestRunner.layer` for in-memory cluster tests.

## Rules

- Treat entity type, entity id, and RPC schemas as durable routing contracts.
- Keep entity-domain handlers independent of transport and storage. Compose socket/HTTP transport, Sharding, and message storage in deployment Layers.
- Choose persistence, deduplication, retry, and external-effect idempotency as separate policies. Persisted messaging does not make an external side effect exactly once.
- Choose local, SQL, or caller-provided storage from deployment needs; SQL is not an inherent cluster requirement.

## Example

Define an addressable entity with `Entity.make`, register its per-entity state with `.toLayer`, and exercise isolated entity ids in-memory via `Entity.makeTestClient` (or `TestRunner.layer` when testing full sharding):

```ts test
import { it } from "@effect/vitest";
import { Effect, Number as Num, Ref, Schema } from "effect";
import { Entity, ShardingConfig } from "effect/cluster";
import { Rpc } from "effect/rpc";
import { expect } from "vitest";

const Counter = Entity.make("Counter", [
  Rpc.make("Increment", { success: Schema.Int }),
]);

const CounterLive = Counter.toLayer(
  Effect.gen(function* makeCounter() {
    const count = yield* Ref.make(0);

    return {
      Increment: () => Ref.updateAndGet(count, Num.increment),
    };
  })
);

it.effect("isolates state per addressable entity id", () =>
  Effect.gen(function* checkEntity() {
    const makeClient = yield* Entity.makeTestClient(Counter, CounterLive);
    const alpha = yield* makeClient("alpha");
    const beta = yield* makeClient("beta");
    expect(yield* alpha.Increment()).toBe(1);
    expect(yield* alpha.Increment()).toBe(2);
    expect(yield* beta.Increment()).toBe(1);
  }).pipe(Effect.provide(ShardingConfig.layer()))
);
```

## Do not

- Do not put transport sockets, storage clients, or deployment credentials in entity behavior.
- Do not assume volatile messages survive failure, or that persisted messages eliminate duplicate delivery and recovery work.
- Do not fork entity handlers merely to improve throughput without defining ordering, mailbox, and concurrent-state safety.

Pinned starting points:

- `node_modules/effect/src/cluster/Entity.ts`
- `node_modules/effect/src/cluster/TestRunner.ts`
- A version-compatible platform transport package, only when installed.
