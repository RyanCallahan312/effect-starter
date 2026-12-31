# Domain and Slice Design

Contents: [Graduation Ladder](#graduation-ladder) · [Slice Anatomy](#slice-anatomy) · [Guarded Records](#guarded-records-and-owned-field-groups) · [Ports & Anti-Patterns](#ports-and-anti-patterns)

Use alongside [Workspace architecture](./architecture.md) for multi-module slices, shared models, or multi-writer records. An established repository layout always takes precedence.

## Graduation Ladder

Stop at the lowest rung that fits:

| Rung | Shape | Move up only when |
| --- | --- | --- |
| 0 | One file: schemas, pure functions, run at the edge | The capability owns state or I/O that other code calls |
| 1 | One domain module: schemas, errors, `make`, `Context.Service`, `layer` | Another feature/bundle needs models without host code, or the file outgrows one concern |
| 2 | Vertical slice dir: primitives, selective `<slice>/<slice>.ts` entry, internals | Two slices need each other, workflows compose features, or one record has multiple writers |
| 3 | Ordered dependency bands + thin composition root (`index.ts`) | — |

Not yet: a single-file folder is just a file; one writer needs no guarded door; downward imports need no port; <3 slices need no bands.

## Slice Anatomy

- **Primitives (`model.ts`, `ids.ts`, `error.ts`):** schemas, tagged errors, value objects, named transitions, pure predicates. Import **only `effect` and other primitives** (no `Layer`, no host packages). Keep kind-level rules/copy on concrete `Schema.Class` instances in one `Schema.Record(IdSchema, Class).make(...)` registry instead of `switch` blocks.
- **Entry (`<slice>/<slice>.ts`):** selective named re-exports of `Context.Service`, `Layer`, and public workflows. Never `export *`.
- **Internal subdomains:** when a slice mixes distinct internal subdomains, pair `<subdomain>.ts` (owning real service/Layer code—never a pass-through facade) with `<subdomain>/`, nest strictly owned sub-lifecycles under their owner, extract pure vocabularies into dependency-free leaves, and fold single-caller micro-files into their caller.

For a lifecycle, pair the branded record with a [tagged union](./schema-advanced.md#variants-and-errors) of states. Match on state in each transition. Exercise every state/operation pair and reread after rejection. For `Ref.modify` branches returning success or failure, annotate the callback result as `readonly [Result.Result<Value, DomainError>, State]` to keep inference from choosing only the first branch.

## Guarded Records and Owned Field Groups

- Route multi-writer mutations through **one guarded door** (`Semaphore.make(1)` + `lock.withPermit`) that accepts a domain verb or named transition—never open `patch(Partial<T>)` or public `save(record)`.
- Default to **nested schema field groups** so refinements stay intact and only the owning transition rebuilds that group. Compose transitions synchronously under one lock inside a boundary; events cross _between_ boundaries. If an existing flat persisted schema spreads `...Group.fields`, re-apply outer `.check(...)` refinements and use `import type` to avoid value cycles.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

class Seats extends Schema.Class<Seats, { readonly brand: unique symbol }>(
  "app/Seats"
)({
  available: Count,
  reserved: Count,
}) {}

const reserveOne = (seats: Seats) =>
  seats.available === 0
    ? undefined
    : Seats.make({
        available: seats.available - 1,
        reserved: seats.reserved + 1,
      });

it.effect("rebuilds owned field groups through validated transitions", () =>
  Effect.sync(() => {
    const initial = Seats.make({ available: 1, reserved: 0 });
    const afterFirst = reserveOne(initial);
    expect(afterFirst).toEqual(Seats.make({ available: 0, reserved: 1 }));
    expect(
      afterFirst === undefined ? undefined : reserveOne(afterFirst)
    ).toBeUndefined();
  })
);
```

## Ports and Anti-Patterns

- **Ports point up, imports point down:** when a lower slice needs a higher/sibling capability, declare a consumer-owned `Context.Service` port low, provide its `Layer.effect` from the owner high, and wire both in the thin composition root (`index.ts`). A single registration seam needs only a typed callback parameter.
- **Avoid:** horizontal kind buckets (`types.ts`, `utils.ts`, `constants.ts`, `globals.ts`, `shared/`, `schemas/`, `services/`, `layers/`), nested `<subdomain>/<subdomain>.ts` pseudo-entries, pass-through facades (`strict/no-incidental-facade`), pattern-word identifiers (`*Aggregate`, `*ValueObject`), spreading another slice's fields, and mixing structural moves with behavior changes. Enforce slice boundaries with [`@starter/testing/architecture`](../../testing/references/effect-native-and-concurrency.md#module-graph-tests).
