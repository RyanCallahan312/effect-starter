# Services, layers and modules

Contents: [Service](#colocate-a-capability) · [Ports](#pure-models-and-ports) · [Layers](#build-and-compose-layers)

## Colocate a capability

[Generate a slice](./architecture.md#generated-slice) for a new capability. Keep pure models outside services. Use `Context.Service` for owned I/O, mutable state and swappable dependencies. Expose `make` and `layer` as static members. Infer operations via `Effect.Success<typeof make>`; yield dependencies during construction so methods have `R = never`.

```ts test
import { it } from "@effect/vitest";
import { Context, Effect, Layer, Option, Ref, Schema } from "effect";
import { expect } from "vitest";

class Draft extends Schema.Class<Draft, { readonly brand: unique symbol }>(
  "app/Draft"
)({ title: Schema.NonEmptyString }) {}

class NoDraft extends Schema.TaggedError<
  NoDraft,
  { readonly brand: unique symbol }
>()("NoDraft", {}) {}

const make = Effect.gen(function* makeDraftSlot() {
  const current = yield* Ref.make(Option.none<Draft>());

  return {
    save: Effect.fn("DraftSlot.save")(function* save(draft: Draft) {
      yield* Ref.set(current, Option.some(draft));
    }),
    read: Effect.fn("DraftSlot.read")(function* read() {
      return yield* Effect.fromOption(yield* Ref.get(current), () =>
        NoDraft.make({})
      );
    }),
  };
});

class DraftSlot extends Context.Service<
  DraftSlot,
  Effect.Success<typeof make>
>()("app/DraftSlot") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}

it.effect(
  "keeps service method requirements empty and fails with typed NoDraft",
  () =>
    Effect.gen(function* checkDraftSlot() {
      const slot = yield* DraftSlot;
      expect(yield* Effect.flip(slot.read())).toBeInstanceOf(NoDraft);
      const draft = Draft.make({ title: "First" });
      yield* slot.save(draft);
      expect(yield* slot.read()).toEqual(draft);
    }).pipe(Effect.provide(DraftSlot.layer))
);
```

## Pure models and ports

- Check alternate implementations with `Self.of(...)`. Use `Effect.fn("Namespace.method")` for exported generators and effectful operations.
- Keys follow package and source path: `@scope/pkg/slice/service/DraftSlot`. Omit `src/`, `index` and duplicate final name.

## Build and compose layers

- Construction: `Layer.effect` (including scoped), `Layer.succeed` (existing value), `Layer.sync` (lazy), `Layer.effectDiscard` (lifecycle only), `Layer.unwrap` (select via config).
- Compose: `Layer.provide` hides dependencies; `Layer.provideMerge` also exposes them. `Layer.mergeAll` combines peers. Reuse the same layer value in one graph for sharing.
- Acquisition: `Effect.acquireRelease` once per layer. An inner `Effect.scoped` would close the client early. Start [background work](./resources-concurrency.md#ownership) with `Effect.forkScoped`.
- Errors: map with `Effect.mapError` and `Redacted.make` inside `make`. Export every error class and branded schema in public signatures to avoid declaration failures (`TS2883`, `TS2527`, `TS4023`).

```ts
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import type { SqlError } from "effect/sql";

export class QueryFailed extends Schema.TaggedError<
  QueryFailed,
  { readonly brand: unique symbol }
>()("QueryFailed", { cause: Schema.Redacted(Schema.Unknown) }) {}

const ConnectionId = Schema.String.pipe(Schema.brand("ConnectionId"));

declare const openConnection: Effect.Effect<
  typeof ConnectionId.Type,
  QueryFailed
>;

declare const closeConnection: (
  id: typeof ConnectionId.Type
) => Effect.Effect<void>;

declare const executeQuery: (
  id: typeof ConnectionId.Type,
  sql: string
) => Effect.Effect<readonly Schema.Json[], SqlError.SqlError>;

const make = Effect.gen(function* makeDatabase() {
  const conn = yield* Effect.acquireRelease(openConnection, closeConnection);

  return {
    query: Effect.fn("Database.query")(function* query(sql: string) {
      return yield* executeQuery(conn, sql).pipe(
        Effect.mapError((cause) =>
          QueryFailed.make({ cause: Redacted.make(cause) })
        )
      );
    }),
  };
});

export class Database extends Context.Service<
  Database,
  Effect.Success<typeof make>
>()("app/Database") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
```
