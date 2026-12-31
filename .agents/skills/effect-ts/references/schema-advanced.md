# Advanced Schema

Contents: [Classes](#model-domain-concepts-as-schema-classes) · [Codecs](#codecs-and-recursion) · [Variants](#variants-and-errors) · [Evolution](#evolution-and-derivation)

## Model Domain Concepts as Schema Classes

Branded `Schema.Class` for named records, `Schema.Struct` for anonymous shapes, `Schema.Opaque` for nominal plain objects, `Schema.Literals` for finite names. Use [variants](#variants-and-errors) for lifecycle phases with different legal operations, even if the fields coincide. Apply constraints before branding. `.make` throws on invalid fields: use `.makeEffect` or check `Schema.is(Schema.Finite)(x) && x > 0` before writes. Negative guards can admit `NaN`. Test overflow too.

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

Decode an aggregate once. `Schema.UniqueArray` checks Effect equality; enforce derived key uniqueness separately before indexing.

## Codecs and Recursion

Keep free text intact while rejecting blanks and unpaired surrogates. Reject padding on opaque keys. Decode a raw secret with `Schema.RedactedFromValue`; use `Schema.Redacted` for an already wrapped value. Never return decoder details containing the input.

```ts test
import { it } from "@effect/vitest";
import { Effect, Redacted, Schema, String } from "effect";
import { expect } from "vitest";

const Label = Schema.String.check(
  Schema.isPattern(/\S/u),
  Schema.makeFilter(String.isWellFormed)
);

const Key = Schema.NonEmptyString.check(Schema.isTrimmed());
const Token = Schema.RedactedFromValue(Schema.String, { disallowEncode: true });

it.effect(
  "preserves labels, rejects padded keys and blocks secret encoding",
  () =>
    Effect.gen(function* validate() {
      expect(yield* Schema.decodeEffect(Label)(" A ")).toBe(" A ");
      expect(Schema.is(Label)("\t ")).toBe(false);
      expect(Schema.is(Label)("\uD800")).toBe(false);
      expect(Schema.is(Label)("\u{1F4E6}")).toBe(true);
      expect(Schema.is(Key)(" A ")).toBe(false);
      expect(Schema.is(Key)("A")).toBe(true);
      const token = yield* Schema.decodeEffect(Token)("synthetic");
      expect(Redacted.value(token)).toBe("synthetic");
      expect(Schema.is(Schema.Redacted(Schema.String))(token)).toBe(true);
      expect(
        yield* Effect.flip(Schema.encodeEffect(Token)(token))
      ).toBeInstanceOf(Schema.SchemaError);
    })
);
```

- `Schema.decodeTo(to, SchemaTransformation.transform({ decode, encode }))` for total maps; `SchemaTransformation.transformEffect` for fallible ones. Return `Effect` with `SchemaIssue.Issue` errors, e.g. `new SchemaIssue.InvalidValue({ message: "..." }, input)`. Check bounds in both directions.
- `const V = VariantSchema.make({ variants: ["select", "public"], defaultVariant: "select" })` provides `V.Struct`, `V.FieldOnly(["select"])(s)`, `V.FieldExcept(["public"])(s)` and `V.extract(schema, "public")`. Verify secret fields are absent at runtime.
- `Schema.suspend((): Schema.Codec<Node> => NodeSchema)` for recursion. Test malformed nested input and finite valid values.

## Variants and Errors

Model states with distinct invariants as branded `Schema.TaggedClass` variants in `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))`. Use `Union.isAnyOf(["Tag"])(value)` on decoded variants, `Union.guards.Tag` on unknowns and `Union.match(value, cases)` for exhaustive branching. Built-in `Option`, `Exit`, `Cause` and `Result` have dedicated guards.

For typed failures use `Schema.TaggedError<Self, { readonly brand: unique symbol }>()("Tag", fields)` and `Effect.catchTag` or `Effect.catchTags`.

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
