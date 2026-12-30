import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Arbitrary, Cause, Effect, Match, Schema } from "effect";
import type { Scope } from "effect";
import { TestClock } from "effect/testing";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface PropertyOptions extends Arbitrary.CheckOptions {
  readonly freshTestClock?: boolean;
}

const replayOptions = (options: PropertyOptions & Arbitrary.ArrayOptions) => {
  const fields: string[] = [];

  for (const name of [
    "seed",
    "minLength",
    "maxLength",
    "freshTestClock",
  ] as const) {
    const value = options[name];

    if (value !== undefined) {
      fields.push(`${name}: ${encodeJson(value)}`);
    }
  }

  return fields.length === 0 ? "" : `${fields.join(", ")}, `;
};

const runProperty = Effect.fnUntraced(function* runProperty<A, E, R>(
  arbitrary: Arbitrary.Arbitrary<A>,
  property: (value: A) => Effect.Effect<void, E, R>,
  options: PropertyOptions,
  registration: string
) {
  const result = yield* Arbitrary.checkEffect<
    A,
    E | Cause.Cause<E>,
    Exclude<R, Scope.Scope>
  >(
    arbitrary,
    (value) => {
      const attempt = Effect.scoped(Effect.suspend(() => property(value)));

      const isolated =
        options.freshTestClock === true
          ? Effect.provide(attempt, TestClock.layer())
          : attempt;

      return isolated.pipe(
        Effect.as(true),
        Effect.catchCause((cause): Effect.Effect<never, E | Cause.Cause<E>> =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.fail(cause)
        )
      );
    },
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
            `replay: ${registration}, { ${replayOptions(options)}replay: ${encodeJson(failure.replay)} })`,
          ].join("\n")
        );
      },
      Exhausted: (failure) =>
        assert.fail(Arbitrary.formatCheckFailure(failure)),
      ReplayMismatch: (failure) =>
        assert.fail(Arbitrary.formatCheckFailure(failure)),
    })
  );
});

/** Each generated value and each shrink has its own resource lifetime. */
export const checkProperty = Effect.fn("Testing.checkProperty")(
  function* checkProperty<A, E, R>(
    arbitrary: Arbitrary.Arbitrary<A>,
    property: (value: A) => Effect.Effect<void, E, R>,
    options: PropertyOptions = {}
  ) {
    yield* runProperty(
      arbitrary,
      property,
      options,
      "checkProperty(arbitrary, property"
    );
  }
);

export interface CommandScenario<Action, Model, System, E, R> {
  readonly initial: () => Model;
  readonly setup: Effect.Effect<System, E, R>;
  readonly transition: (model: Model, action: Action) => Model;
  readonly execute: (
    system: System,
    action: Action,
    expected: Model
  ) => Effect.Effect<void, E, R>;
}

export interface CommandOptions
  extends PropertyOptions, Arbitrary.ArrayOptions {
  readonly seed: number | string;
}

/** Rebuilds the system and independent reference model for every candidate history. */
export const checkCommands = Effect.fn("Testing.checkCommands")(
  function* checkCommands<
    S extends Schema.Constraint &
      Pick<Schema.TaggedUnion<Record<string, Schema.Constraint>>, "tag">,
    Model,
    System,
    E,
    R,
  >(
    action: S,
    scenario: CommandScenario<S["Type"], Model, System, E, R>,
    options: CommandOptions
  ) {
    const histories = Arbitrary.array(Arbitrary.schema(action), options);

    yield* runProperty(
      histories,
      (commands) =>
        Effect.gen(function* history() {
          let model = scenario.initial();
          const system = yield* scenario.setup;

          for (const [index, command] of commands.entries()) {
            const previous = model;

            model = yield* Effect.suspend(() => {
              const next = scenario.transition(previous, command);

              return Effect.as(scenario.execute(system, command, next), next);
            }).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterrupts(cause)) {
                  return Effect.failCause(cause);
                }

                return assert.fail(
                  `Failed at step ${index} (zero-based)\nCommand prefix: ${inspect(commands.slice(0, index + 1), { depth: 8 })}\n${Cause.pretty(cause)}`
                );
              })
            );
          }
        }),
      options,
      "checkCommands(action, scenario"
    );
  }
);
