# Collections, Order, and Time

Contents: [Deterministic orders](#deterministic-orders-and-tie-breaks) · [DateTime cutoffs](#datetimeorder-and-exact-point-in-time-cutoffs) · [Unique arrays & indexes](#unique-arrays-and-indexed-lookups) · [Bounded randomness](#bounded-randomness)

## Deterministic orders and tie-breaks

Compose multi-key orders from most to least significant with `Order.combineAll([Order.mapInput(Order.Number, ...), Order.mapInput(Order.String, (x) => x.id)])`, ending with a unique tie-breaker so `Array.sort(items, order)` is deterministic across inputs. Also available: `Order.combine`, `Order.Struct`, `Order.Tuple`, `Order.flip`.

## DateTime.Order and exact point-in-time cutoffs

`DateTime.Order` compares instants at epoch-millisecond resolution (sub-millisecond fractions are truncated). For exact nanosecond cutoffs, validate a canonical fixed-width 9-digit UTC string (round-tripping the whole second to reject impossible dates) and compare lexically with `Order.isLessThan(Order.String)`, or convert with `BigInt` nanoseconds without floating-point rounding.

```ts test
import { it } from "@effect/vitest";
import { DateTime, Effect, Option, Order, Schema } from "effect";
import { expect } from "vitest";

const ExactInstant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/u),
  Schema.makeFilter((text: string) => {
    const whole = `${text.slice(0, 19)}.000Z`;

    return Option.exists(
      DateTime.make(whole),
      (date) => DateTime.formatIso(date) === whole
    );
  })
).pipe(Schema.brand("ExactInstant"));

const parse = Schema.decodeUnknownEffect(ExactInstant);
const before = Order.isLessThan(Order.String);

it.effect("excludes the cutoff and later events in the same millisecond", () =>
  Effect.gen(function* checkCutoff() {
    const earlier = yield* parse("2026-03-01T10:00:00.123400000Z");
    const cutoff = yield* parse("2026-03-01T10:00:00.123500000Z");
    const later = yield* parse("2026-03-01T10:00:00.123999000Z");
    expect(
      DateTime.Order(DateTime.makeUnsafe(earlier), DateTime.makeUnsafe(later))
    ).toBe(0);
    expect(
      [later, cutoff, earlier].filter((value) => before(value, cutoff))
    ).toEqual([earlier]);
    expect(Schema.is(ExactInstant)("2026-02-30T10:00:00.123999000Z")).toBe(
      false
    );
  })
);
```

## Unique arrays and indexed lookups

- `Schema.UniqueArray(item)` checks uniqueness by Effect equality.
- For keyed lookups, decode `Schema.Array(Schema.Tuple([KeySchema, ValueClass])).check(Schema.isUniqueKey<Key, Value>())` at ingress and index once with `HashMap.fromIterable(rows)` (`HashMap.get` returns `Option`).

## Bounded randomness

Use `Random.nextIntBetween(min, max)` (inclusive; pass `{ halfOpen: true }` to exclude `max`) and `Random.shuffle(...)`, seeded deterministically in tests with `Random.withSeed("seed")`. For security-sensitive tokens/keys/IDs, use `SecureRandom` from `effect/crypto` instead of `Random`.
