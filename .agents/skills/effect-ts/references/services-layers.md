# Services, Layers, and Modules

Contents: [Colocate a Capability](#colocate-a-capability) · [Pure Models and Ports](#pure-models-and-ports) · [Build and Compose Layers](#build-and-compose-layers)

## Colocate a Capability

Use `bun run gen slice` for new slices (`src/<slice>/model.ts`, `service.ts`, `<slice>.ts`). Import via `#<slice>/model` inside `src/` and `../src/<slice>/<slice>.ts` from `test/`.

Expose `make` and `layer` as static members on `Context.Service` and derive the contract with `Effect.Success<typeof make>` (no duplicate handwritten interface). Yield dependency services inside `make` so methods have `R = never`:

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

## Pure Models and Ports

- Use `Context.Service` only for owned I/O, state, or swappable runtime seams—keep pure domain models and functions outside services (in a sibling primitive module if light clients need them without layers).
- For multi-implementation ports, check alternate implementations with `Self.of(...)` and provide with `Layer.succeed`.
- Give services deterministic package+path keys (`@scope/pkg/slice/service/DraftSlot`; omit `src/` and `index`, deduplicate matching filename/class). Wrap every Effect-returning service operation and exported generator in `Effect.fn("Namespace.method")`.

## Build and Compose Layers

| Need                                              | Layer API             |
| ------------------------------------------------- | --------------------- |
| `make` factory, effectful, or scoped construction | `Layer.effect`        |
| Existing implementation or test double            | `Layer.succeed`       |
| Lazy synchronous construction                     | `Layer.sync`          |
| Lifecycle work with no service                    | `Layer.effectDiscard` |
| Config/discovery selects a layer                  | `Layer.unwrap`        |

- Use `Layer.provide` to satisfy and hide dependencies, `Layer.provideMerge` only when callers also need them, and `Layer.mergeAll` for independent peers. Provide one merged runtime layer near the entrypoint; reuse the same layer value to share scoped resources.
- **Acquisition errors & `.d.ts` hygiene:** Effect 4.2.2 has no layer-level mapError/fail helper—translate failures inside `make` / `Layer.effect` with `Effect.mapError` + `Redacted.make(cause)`. Export every error class and branded schema referenced by an exported layer/service signature to prevent `TS2883`/`TS2527`/`TS4023` on `bun run build`.
- **Lifetime & background fibers:** Acquire shared clients (DB, HTTP pools) once per `Layer.effect` scope via `Effect.acquireRelease`—never per call, and never wrap acquisition in an inner `Effect.scoped`. Fork long-lived workers/streams with `Effect.forkScoped` so layer acquisition completes ([resource ownership](./resources-concurrency.md#ownership)).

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
