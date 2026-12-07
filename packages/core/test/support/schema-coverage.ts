import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Effect, Match, Option, Predicate, Schema, SchemaAST } from "effect";
import * as Arbitrary from "effect/Arbitrary";

const isJsonObject = (
  value: Schema.Json
): value is Readonly<Record<string, Schema.Json>> =>
  Predicate.isObject(value) && !Array.isArray(value);

const isJsonArray = (value: Schema.Json): value is readonly Schema.Json[] =>
  Array.isArray(value);

/**
 * Walks `SchemaAST.toEncoded(schema.ast)` and returns every encoded field path or
 * shape-changing union branch not exercised by the supplied JSON corpus.
 */
export const missingPaths = (
  encoded: SchemaAST.AST,
  corpus: readonly Schema.Json[]
): readonly string[] => {
  const missing: string[] = [];

  const check = (
    ast: SchemaAST.AST,
    path: string,
    examples: readonly (Schema.Json | undefined)[]
  ) => {
    const present = examples.filter((value) => value !== undefined);

    if (present.length === 0) {
      missing.push(path);
    } else {
      walk(ast, path, present);
    }
  };

  const walk = (
    ast: SchemaAST.AST,
    path: string,
    examples: readonly Schema.Json[]
  ) => {
    if (SchemaAST.isObjects(ast)) {
      const objects = examples.filter(isJsonObject);

      for (const { name, type } of ast.propertySignatures) {
        const key = String(name);
        check(
          type,
          `${path}.${key}`,
          objects.map((value) =>
            Object.hasOwn(value, key) ? value[key] : undefined
          )
        );
      }

      for (const { parameter, type } of ast.indexSignatures) {
        const matches = Schema.is(Schema.make(parameter));
        check(
          type,
          `${path}.*`,
          objects.flatMap((value) =>
            Object.entries(value).flatMap(([key, child]) =>
              matches(key) ? [child] : []
            )
          )
        );
      }
    } else if (SchemaAST.isArrays(ast)) {
      const arrays = examples.filter(isJsonArray);

      for (const [index, element] of ast.elements.entries()) {
        check(
          element,
          `${path}[${index}]`,
          arrays.map((value) => value[index])
        );
      }

      const [rest, ...tail] = ast.rest;

      if (rest) {
        check(
          rest,
          `${path}[]`,
          arrays.flatMap((value) =>
            value.slice(ast.elements.length, value.length - tail.length)
          )
        );
      }

      for (const [index, element] of tail.entries()) {
        const fromEnd = tail.length - index;
        check(
          element,
          `${path}[-${fromEnd}]`,
          arrays.map((value) => value.at(-fromEnd))
        );
      }
    } else if (SchemaAST.isUnion(ast)) {
      const members = ast.types.filter((type) => !SchemaAST.isUndefined(type));

      if (members.every(SchemaAST.isLiteral)) {
        return;
      }

      for (const [index, member] of members.entries()) {
        const decode = Schema.decodeUnknownOption(
          Schema.make<Schema.Codec<unknown>>(member),
          { onExcessProperty: "error" }
        );

        const at = members.length > 1 ? `${path || "$"} member ${index}` : path;

        check(
          member,
          at,
          examples.filter((value) => Option.isSome(decode(value)))
        );
      }
    }
  };

  walk(encoded, "", corpus);

  return missing;
};

/**
 * Runs an Effect property check via `Arbitrary.checkEffect` and fails with the shrunk
 * counterexample and a copy-pasteable replay token on any non-passing outcome.
 */
export const checkProperty = Effect.fnUntraced(function* checkProperty<A, E, R>(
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
    Match.tag("Passed", () => true),
    Match.tag("Falsified", (failure) => {
      assert.fail(
        [
          Arbitrary.formatCheckFailure(failure),
          `shrunkInput: ${inspect(failure.shrunkInput, { depth: 8 })}`,
          `replay: checkProperty(arbitrary, property, { replay: ${JSON.stringify(failure.replay)} })`,
        ].join("\n")
      );
    }),
    Match.orElse((other) => {
      assert.fail(
        `Property check did not pass: ${inspect(other, { depth: 8 })}`
      );
    })
  );
});
