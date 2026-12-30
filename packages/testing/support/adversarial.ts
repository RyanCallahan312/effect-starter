import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Cause, Effect, Predicate, Redacted, Schema } from "effect";

const encodeJsonString = Schema.encodeSync(
  Schema.fromJsonString(Schema.String)
);

/** Property names inherited from `Object.prototype` that trigger prototype-lookup bugs. */
export const ADVERSARIAL_KEYS = [
  "__proto__",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "prototype",
  "toLocaleString",
  "toString",
  "valueOf",
] as const;

/** BigInt boundaries exceeding IEEE-754 double-precision safe integer range (`2^53 - 1`). */
export const ADVERSARIAL_BIGINTS = [
  9_007_199_254_740_993n,
  -9_007_199_254_740_993n,
  18_446_744_073_709_551_615n,
  -9_223_372_036_854_775_808n,
] as const;

/** Multi-byte UTF-8, combining marks, control characters, and boundary strings. */
export const ADVERSARIAL_STRINGS = [
  "",
  " ",
  "\0",
  "e\u0301",
  "日本語",
  "🚀",
  "👩\u200D💻",
  "\u202Ertl",
] as const;

/** Non-finite and signed-zero IEEE-754 numbers that break naive validators or JSON codecs. */
export const ADVERSARIAL_NUMBERS = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
] as const;

/** Creates a null-prototype dictionary storing even `__proto__` as an own data property. */
export const nullPrototypeObject = <T>(
  entries: Iterable<readonly [string, T]> = []
) => {
  const target: Record<string, T> = {};
  Object.setPrototypeOf(target, null);

  for (const [key, value] of entries) {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }

  return target;
};

/** Creates an object whose getter throws when accessed, testing fault-tolerant inspection. */
export const throwingGetterObject = (
  key = "value",
  error: Error = new Error(`Exploding getter for ${key}`)
) =>
  Object.defineProperty({}, key, {
    configurable: true,
    enumerable: true,
    get() {
      throw error;
    },
  });

/** Attaches a secret on a non-enumerable own property to verify deep secret-leak inspection. */
export const withNonEnumerableSecret = <T extends object>(
  target: T,
  secret: string,
  key = "secret"
): T => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: false,
    value: secret,
    writable: false,
  });

  return target;
};

/** Checks public diagnostics without revealing the matched secret in the assertion. */
export const assertNoSecretLeak = (
  cause: unknown,
  secrets: readonly string[]
): void => {
  const check = (text: string) => {
    for (const [index, secret] of secrets.entries()) {
      if (secret.length > 0 && text.includes(secret)) {
        assert.fail(`Secret at index ${index} appears in diagnostics`);
      }
    }
  };

  check(
    inspect(cause, {
      depth: Infinity,
      showHidden: true,
      maxStringLength: null,
      maxArrayLength: null,
    })
  );
  const pending = [cause];
  const seen = new Set<object>();

  while (pending.length > 0) {
    const item = pending.pop();

    if (Predicate.isString(item)) {
      check(item);
    }

    if (
      !Predicate.isObjectKeyword(item) ||
      seen.has(item) ||
      Redacted.isRedacted(item)
    ) {
      continue;
    }

    seen.add(item);

    if (Cause.isCause(item)) {
      check(Cause.pretty(item));
    }

    if (Predicate.isError(item)) {
      pending.push(item.message, item.stack, item.cause);
    }

    for (const key of Object.getOwnPropertyNames(item)) {
      check(key);
      const property = Object.getOwnPropertyDescriptor(item, key);

      if (property !== undefined && "value" in property) {
        pending.push(property.value);
      }
    }
  }
};

const snapshotObjectPrototype = () =>
  new Map(
    Object.getOwnPropertyNames(Object.prototype).map((name) => [
      name,
      Object.getOwnPropertyDescriptor(Object.prototype, name),
    ])
  );

const assertPrototypeIntact = (
  before: ReadonlyMap<string, PropertyDescriptor | undefined>,
  key: string
) => {
  const afterNames = Object.getOwnPropertyNames(Object.prototype);
  assert.deepEqual(
    afterNames,
    [...before.keys()],
    `Object.prototype own properties mutated while handling key ${encodeJsonString(key)}`
  );

  for (const [name, previous] of before) {
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(Object.prototype, name),
      previous,
      `Object.prototype.${name} changed while handling key ${encodeJsonString(key)}`
    );
  }
};

const assertNotInheritedPrototypeValue = <A>(value: A, key: string): A => {
  if (key === "__proto__") {
    assert.notEqual(
      value,
      Object.prototype,
      `Lookup for ${encodeJsonString(key)} leaked Object.prototype`
    );

    return value;
  }

  const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key);

  if (descriptor !== undefined && "value" in descriptor) {
    assert.notEqual(
      value,
      descriptor.value,
      `Lookup for ${encodeJsonString(key)} leaked inherited Object.prototype value`
    );
  }

  return value;
};

/** Verifies a synchronous lookup/handler does not leak `Object.prototype` members or pollute it. */
export const assertPrototypeKeySafe = <A>(
  fn: (key: string) => A,
  keys: readonly string[] = ADVERSARIAL_KEYS
): readonly A[] => {
  const before = snapshotObjectPrototype();

  return keys.map((key) => {
    const result = assertNotInheritedPrototypeValue(fn(key), key);
    assertPrototypeIntact(before, key);

    return result;
  });
};

/** Effect-native counterpart to `assertPrototypeKeySafe`. */
export const assertPrototypeKeySafeEffect = Effect.fn(
  "Testing.assertPrototypeKeySafeEffect"
)(function* assertPrototypeKeySafeEffect<A, E, R>(
  fn: (key: string) => Effect.Effect<A, E, R>,
  keys: readonly string[] = ADVERSARIAL_KEYS
) {
  const before = snapshotObjectPrototype();

  return yield* Effect.forEach(
    keys,
    (key) =>
      Effect.map(fn(key), (result) => {
        const checked = assertNotInheritedPrototypeValue(result, key);
        assertPrototypeIntact(before, key);

        return checked;
      }),
    { concurrency: 1 }
  );
});
