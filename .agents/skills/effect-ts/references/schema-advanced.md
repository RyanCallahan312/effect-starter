# Advanced Schema

Contents: [Schema Classes & Aggregates](#model-domain-concepts-as-schema-classes) · [Codecs & Recursion](#codecs-and-recursion) · [Variants & Errors](#variants-and-errors) · [Evolution](#evolution-and-derivation)

## Model Domain Concepts as Schema Classes

Default named domain concepts to branded `Schema.Class` (`Schema.Struct` for anonymous shapes, `Schema.Opaque` for nominal plain objects, `Schema.Literals` for closed name sets). Apply constraints before `Schema.brand(...)`. Always construct with `.make(...)` (never `new`, enforced by `newSchemaClass: "error"`). Because `.make(...)` throws a synchronous defect on constraint violations (such as overflowing `Schema.Finite`), guard numeric inputs and computed sums positively (`Schema.is(Schema.Finite)(x) && x > 0`, never `if (x <= 0)` or `if (available < x)` which let `NaN` through) or use `.makeEffect(...)` before state writes and map rejections into a typed domain error; test `NaN`, negative, and overflow inputs.

```ts
import { Schema } from "effect";

export const UserIdSchema = Schema.Int.pipe(Schema.brand("UserId"));

export type UserId = typeof UserIdSchema.Type;

export class User extends Schema.Class<User, { readonly brand: unique symbol }>(
  "app/User"
)({
  id: UserIdSchema,
  name: Schema.NonEmptyString,
}) {}

export const renameUser = (user: User, name: string) =>
  User.make({ id: user.id, name });
```

**Decode aggregates once:** Decode the aggregate schema once at ingress (`Schema.decodeUnknownEffect`); do not re-decode nested `Schema.Class` or `Schema.UniqueArray` children. `Schema.UniqueArray` rejects duplicates by Effect equality; for derived-key uniqueness (e.g. by `id`), enforce uniqueness explicitly before indexing.

## Codecs and Recursion

- Use `Schema.decodeTo` with `SchemaTransformation.transform` (infallible) or `SchemaTransformation.transformEffect` (fallible/effectful, returning `SchemaIssue.Issue`); enforce domain bounds (e.g., `Schema.isGreaterThanOrEqualTo(0)` / non-negative patterns for money and quantities) and test both decode and encode directions.
- Use `Schema.suspend` for recursive contracts and test malformed deep input alongside finite valid values.
- **4.2.2 Quick Signatures:**
  - `Schema.decodeTo(toSchema, SchemaTransformation.transformEffect({ decode: (e, opts) => Effect<T, SchemaIssue.Issue>, encode: (t, opts) => Effect<E, SchemaIssue.Issue> }))`
  - `new SchemaIssue.InvalidValue({ message: "..." }, input)` — `annotations` is the **first** argument, `input` is the second.
  - `const V = VariantSchema.make({ variants: ["select", "public"], defaultVariant: "select" })` -> `V.Struct(...)`, `V.FieldOnly(["select"])(s)`, `V.FieldExcept(["public"])(s)`, `V.extract(schema, "public")`.
  - `Schema.suspend((): Schema.Codec<Node> => NodeSchema)` for recursive codecs.

## Variants and Errors

Model single-shape domain records and value objects as branded `Schema.Class`, and model multi-state lifecycle entities or events—where states carry distinct invariants or allowed transitions—as branded `Schema.TaggedClass` variants in `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))` (or `Schema.TaggedUnion({ ... })`) so illegal states and transitions are unrepresentable. Never inspect, compare, switch on, or destructure `_tag` at runtime—use generated matchers/predicates:

| Need | Preferred API |
| --- | --- |
| Check decoded variant membership | `Union.isAnyOf(["Tag", ...])(value)` |
| Exhaustive branch | `Union.match(value, cases)` or `Match.value` + `Match.tag` + `Match.exhaustive` |
| Validate unknown input as variant | `Union.guards.Tag(value)` |
| Typed Effect errors | `Effect.catchTag` / `Effect.catchTags` |
| `Cause`/`Option`/`Exit`/`Result` | Built-in `is*` / `match` helpers |

In `src/`, `preferSchemaTaggedError: "error"` requires branded `Schema.TaggedError<Self, { readonly brand: unique symbol }>()("Tag", fields)` for domain failures.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

class Pending extends Schema.TaggedClass<
  Pending,
  { readonly brand: unique symbol }
>()("Pending", { id: Schema.NonEmptyString }) {}

class Shipped extends Schema.TaggedClass<
  Shipped,
  { readonly brand: unique symbol }
>()("Shipped", {
  id: Schema.NonEmptyString,
  trackingCode: Schema.NonEmptyString,
}) {}

const ShipmentSchema = Schema.Union([Pending, Shipped]).pipe(
  Schema.toTaggedUnion("_tag")
);

const isShipped = ShipmentSchema.isAnyOf(["Shipped"]);

it.effect("matches tagged unions and constructs instances via .make(...)", () =>
  Effect.sync(() => {
    const pending = Pending.make({ id: "s1" });

    const next = ShipmentSchema.match(pending, {
      Pending: (p) => Shipped.make({ id: p.id, trackingCode: "TRK-1" }),
      Shipped: (s) => s,
    });

    expect(isShipped(pending)).toBe(false);
    expect(isShipped(next)).toBe(true);
  })
);
```

## Evolution and Derivation

Treat persisted/remote schemas as compatibility contracts with explicit versions/migrations. Add annotations only when a consumer needs JSON Schema/OpenAPI/RPC metadata; avoid inspecting `SchemaAST` for ordinary modeling.
