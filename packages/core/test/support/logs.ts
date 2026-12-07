import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Cause, Effect, LogLevel, Logger, Predicate } from "effect";
import { onTestFinished } from "vitest";

export interface RecordedLog {
  readonly level: LogLevel.LogLevel;
  readonly text: string;
}

/**
 * Runs multiple cleanup or verification checks and surfaces every failure,
 * aggregating multiple errors into an `AggregateError` instead of short-circuiting.
 */
export const runChecks = (...checks: readonly (() => void)[]): void => {
  const failures: unknown[] = [];

  for (const check of checks) {
    try {
      check();
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length === 1) {
    throw failures[0];
  }

  if (failures.length > 1) {
    throw new AggregateError(failures, `${failures.length} test checks failed`);
  }
};

/**
 * Captures Effect logs in memory for one test and verifies on test exit that:
 * 1. No unexpected `Warn`/`Error`/`Fatal` log was emitted.
 * 2. Every pattern registered via `expectWarnings(...)` actually matched.
 */
export const createLogCapture = () => {
  const recorded: RecordedLog[] = [];
  const expected: RegExp[] = [];

  const memoryLogger = Logger.make(({ cause, logLevel, message }) => {
    const parts: unknown[] = Array.isArray(message) ? message : [message];
    recorded.push({
      level: logLevel,
      text: [
        ...parts.map((part) =>
          Predicate.isString(part) ? part : inspect(part, { depth: 8 })
        ),
        ...(cause.reasons.length > 0 ? [Cause.pretty(cause)] : []),
      ].join(" "),
    });
  });

  const layer = Logger.layer([memoryLogger]);

  const expectWarnings = (...patterns: readonly RegExp[]) => {
    expected.push(...patterns);
  };

  const verify = () => {
    const warnings = recorded
      .splice(0)
      .filter(({ level }) => LogLevel.isGreaterThanOrEqualTo(level, "Warn"))
      .map(({ text }) => text);

    const patterns = expected.splice(0);

    assert.deepEqual(
      {
        missing: patterns
          .filter((pattern) => !warnings.some((entry) => pattern.test(entry)))
          .map(String),
        unexpected: warnings.filter(
          (entry) => !patterns.some((pattern) => pattern.test(entry))
        ),
      },
      { missing: [], unexpected: [] },
      "test logged an unexpected warning/error or missed an expected warning"
    );
  };

  return {
    expectWarnings,
    layer,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(layer)),
    verify,
    verifyOnFinished: () => {
      onTestFinished(verify);
    },
  };
};
