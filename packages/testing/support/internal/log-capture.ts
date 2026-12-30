import assert from "node:assert/strict";
import { inspect } from "node:util";

import {
  Cause,
  Deferred,
  Effect,
  Logger,
  LogLevel,
  Predicate,
  References,
} from "effect";
import type { Duration } from "effect";

import { assertNoSecretLeak } from "#adversarial";

const key = Symbol.for("@starter/testing/suiteChecks");

const registry: typeof Logger.defaultLogger & { [key]?: Set<() => void> } =
  Logger.defaultLogger;

registry[key] ??= new Set<() => void>();

export const suiteChecks = registry[key];

export interface LogEntry {
  readonly level: LogLevel.LogLevel;
  readonly message: unknown;
  readonly annotations: ReturnType<
    typeof References.CurrentLogAnnotations.defaultValue
  >;
  readonly cause: Cause.Cause<unknown>;
  readonly text: string;
}

// Why: An overlapping pattern may need to relinquish a match to a narrower one.
const verifyWarnings = (
  entries: readonly LogEntry[],
  patterns: readonly RegExp[]
) => {
  const assigned = new Map<LogEntry, RegExp>();

  const assign = (pattern: RegExp, visited: Set<LogEntry>): boolean =>
    entries.some((entry) => {
      pattern.lastIndex = 0;

      if (
        entry.level !== "Warn" ||
        visited.has(entry) ||
        !pattern.test(entry.text)
      ) {
        return false;
      }

      visited.add(entry);
      const previous = assigned.get(entry);

      if (previous && !assign(previous, visited)) {
        return false;
      }

      assigned.set(entry, pattern);

      return true;
    });

  const missing = patterns.flatMap((pattern) =>
    assign(pattern, new Set()) ? [] : [String(pattern)]
  );

  const unexpected = entries.flatMap((entry) =>
    assigned.has(entry) ? [] : [`${entry.level}: ${entry.text}`]
  );

  assert.deepEqual({ missing, unexpected }, { missing: [], unexpected: [] });
};

export const newLogCapture = () => {
  const entries: LogEntry[] = [];
  const expected: RegExp[] = [];
  let changed = Deferred.makeUnsafe<undefined>();

  const logger = Logger.make(({ cause, fiber, logLevel, message }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    const parts: unknown[] = Array.isArray(message) ? message : [message];

    const text = parts.map((part) =>
      Predicate.isString(part) ? part : inspect(part, { depth: 8 })
    );

    if (cause.reasons.length > 0) {
      text.push(Cause.pretty(cause));
    }

    if (Object.keys(annotations).length > 0) {
      text.push(inspect(annotations, { depth: 8 }));
    }

    entries.push({
      level: logLevel,
      message,
      cause,
      annotations,
      text: text.join(" "),
    });
    const signal = changed;
    changed = Deferred.makeUnsafe<undefined>();
    Deferred.doneUnsafe(signal, Effect.undefined);
  });

  const layer = Logger.layer([logger, Logger.tracerLogger]);

  const verify = () => {
    verifyWarnings(
      entries
        .splice(0)
        .filter((entry) => !LogLevel.isLessThan(entry.level, "Warn")),
      expected.splice(0)
    );
  };

  const findMatchingEntry = Effect.fnUntraced(function* findEntry(
    predicate: (entry: LogEntry) => boolean
  ) {
    while (true) {
      const entry = entries.find(predicate);

      if (entry) {
        return entry;
      }

      yield* Deferred.await(changed);
    }
  });

  const awaitEntry = Effect.fn("LogCapture.awaitEntry")(function* awaitEntry(
    predicate: (entry: LogEntry) => boolean,
    timeout: Duration.Input = "5 seconds"
  ) {
    return yield* findMatchingEntry(predicate).pipe(Effect.timeout(timeout));
  });

  function expectWarnings(
    pattern: RegExp,
    options: { readonly count: number }
  ): void;
  function expectWarnings(...patterns: readonly RegExp[]): void;
  function expectWarnings(
    ...args: readonly (RegExp | { readonly count: number })[]
  ) {
    const options = args.at(-1);
    const count = options && !Predicate.isRegExp(options) ? options.count : 1;
    assert.ok(
      Number.isSafeInteger(count) && count >= 0,
      "Expected a non-negative integer count"
    );

    for (const pattern of args) {
      if (Predicate.isRegExp(pattern)) {
        for (let index = 0; index < count; index += 1) {
          expected.push(pattern);
        }
      }
    }
  }

  return {
    log: (entry: Logger.Options<unknown>) => {
      logger.log(entry);
    },
    capture: {
      get entries(): readonly LogEntry[] {
        return [...entries];
      },
      assertNoSecrets: (secrets: readonly string[]) => {
        assertNoSecretLeak(entries, secrets);
      },
      awaitEntry,
      expectWarnings,
      layer,
      provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provide(effect, layer),
      verify,
    },
  };
};
