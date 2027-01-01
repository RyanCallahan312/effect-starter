import { it } from "@effect/vitest";
import { BigDecimal, Effect, Option, Result, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { expect } from "vitest";

const units = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }));
const order = Schema.Struct({ units });

const exact = Schema.fromJsonString(order, {
  reviver(
    key: string,
    value: Schema.Json,
    context?: { readonly source?: string }
  ) {
    if (key !== "units" || !Schema.is(Schema.Finite)(value)) {
      return value;
    }

    const token = context?.source;

    if (
      token === undefined ||
      token.length > 64 ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      return null;
    }

    const decimal = BigDecimal.fromString(token);

    return Option.isSome(decimal) && BigDecimal.isInteger(decimal.value)
      ? value
      : null;
  },
});

const decodeBody = (literal: string) => {
  const request = HttpServerRequest.fromWeb(
    new Request("http://localhost/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"units":${literal}}`,
    })
  );

  return request.text.pipe(Effect.flatMap(Schema.decodeEffect(exact)));
};

it.live(
  "checks the token before JSON rounding can turn a fraction into a valid order",
  () =>
    Effect.gen(function* quantities() {
      const rounded = yield* Schema.decodeEffect(Schema.fromJsonString(order))(
        '{"units":1.00000000000000001}'
      );

      expect(rounded).toEqual({ units: 1 });

      for (const input of [
        "1.00000000000000001",
        "0.99999999999999999",
        "1e-400",
        "0",
        "13",
        '"2"',
      ]) {
        const decoded = yield* Effect.result(decodeBody(input));
        expect(
          Option.getOrUndefined(Result.getFailure(decoded))
        ).toBeInstanceOf(Schema.SchemaError);
      }

      expect(yield* Effect.result(decodeBody("1.00"))).toEqual(
        Result.succeed({ units: 1 })
      );
      expect(yield* Effect.result(decodeBody("120e-1"))).toEqual(
        Result.succeed({ units: 12 })
      );
    })
);
