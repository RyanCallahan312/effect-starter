import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Cause, Effect, LogLevel, Logger, Predicate } from "effect";

const matches = (pattern: RegExp, entry: string) => {
  pattern.lastIndex = 0;

  return pattern.test(entry);
};

export const suiteChecks = new Set<() => void>();

export const newLogCapture = () => {
  const warnings: string[] = [];
  const expected: RegExp[] = [];

  const logger = Logger.make(({ cause, logLevel, message }) => {
    if (LogLevel.isLessThan(logLevel, "Warn")) {
      return;
    }

    const parts: unknown[] = Array.isArray(message) ? message : [message];

    const text = parts.map((part) =>
      Predicate.isString(part) ? part : inspect(part, { depth: 8 })
    );

    if (cause.reasons.length > 0) {
      text.push(Cause.pretty(cause));
    }

    warnings.push(text.join(" "));
  });

  const layer = Logger.layer([logger]);

  const verify = () => {
    const entries = warnings.splice(0);
    const patterns = expected.splice(0);

    const missing = patterns.filter(
      (pattern) => !entries.some((entry) => matches(pattern, entry))
    );

    const unexpected = entries.filter(
      (entry) => !patterns.some((pattern) => matches(pattern, entry))
    );

    assert.deepEqual(
      { missing: missing.map(String), unexpected },
      { missing: [], unexpected: [] }
    );
  };

  return {
    log: (entry: Logger.Options<unknown>) => {
      logger.log(entry);
    },
    capture: {
      expectWarnings: (...patterns: readonly RegExp[]) => {
        expected.push(...patterns);
      },
      layer,
      provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provide(effect, layer),
      verify,
    },
  };
};
