import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Effect, Match } from "effect";
import * as Arbitrary from "effect/Arbitrary";

/**
 * Runs an Effect property check via `Arbitrary.checkEffect` and fails with the shrunk
 * counterexample and a copy-pasteable replay token on any non-passing outcome.
 */
export const checkProperty = Effect.fn("Testing.checkProperty")(
  function* checkProperty<A, E, R>(
    arbitrary: Arbitrary.Arbitrary<A>,
    property: (value: A) => Effect.Effect<void, E, R>,
    options?: Arbitrary.CheckOptions
  ) {
    const result = yield* Arbitrary.checkEffect(
      arbitrary,
      (value) => property(value).pipe(Effect.as(true)),
      options
    );

    Match.value(result).pipe(
      Match.tagsExhaustive({
        Passed: () => true,
        Falsified: (failure) => {
          assert.fail(
            [
              Arbitrary.formatCheckFailure(failure),
              `shrunkInput: ${inspect(failure.shrunkInput, { depth: 8 })}`,
              `replay: checkProperty(arbitrary, property, { seed: ${JSON.stringify(options?.seed ?? 0)}, replay: ${JSON.stringify(failure.replay)} })`,
            ].join("\n")
          );
        },
        Exhausted: (failure) =>
          assert.fail(Arbitrary.formatCheckFailure(failure)),
        ReplayMismatch: (failure) =>
          assert.fail(Arbitrary.formatCheckFailure(failure)),
      })
    );
  }
);
