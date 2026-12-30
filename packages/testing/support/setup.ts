import { AsyncLocalStorage } from "node:async_hooks";
import type { ProcessEventMap } from "node:process";

import { addEqualityTesters } from "@effect/vitest";
import { Logger, LogLevel, Predicate } from "effect";
import { aroundAll, aroundEach } from "vitest";

import { sanitizeAmbientCloudEnv } from "#env";
import { newLogCapture, suiteChecks } from "#internal/log-capture";

addEqualityTesters();

sanitizeAmbientCloudEnv(process.env);

const captures = new AsyncLocalStorage<{
  active: boolean;
  readonly log: typeof Logger.defaultLogger.log;
  readonly escapes: Error[];
}>();

const checkAll = (errors: Error[], checks: Iterable<() => void>) => {
  for (const verify of checks) {
    try {
      verify();
    } catch (error) {
      errors.push(Predicate.isError(error) ? error : new Error(String(error)));
    }
  }

  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      errors.map((error) => error.message).join("\n")
    );
  }
};

const current = () => {
  const store = captures.getStore();

  return store?.active === true ? store : undefined;
};

aroundAll(async (...args) => {
  const [runSuite, , task] = args;
  const original = Object.getOwnPropertyDescriptors(Logger.defaultLogger).log;
  const forward = Logger.defaultLogger.log.bind(Logger.defaultLogger);
  const suite = newLogCapture();
  const escapes: Error[] = [];

  const rejection = (reason: ProcessEventMap["unhandledRejection"][0]) => {
    (current()?.escapes ?? escapes).push(
      new Error("unhandledRejection", { cause: reason })
    );
  };

  const exception = (error: Error) => {
    (current()?.escapes ?? escapes).push(
      new Error("uncaughtException", { cause: error })
    );
  };

  try {
    process.on("unhandledRejection", rejection);
    process.on("uncaughtException", exception);
    Logger.defaultLogger.log = (entry) => {
      if (LogLevel.isLessThan(entry.logLevel, "Warn")) {
        forward(entry);
      } else {
        (current()?.log ?? suite.log)(entry);
      }
    };

    await runSuite();

    // Why: At aroundAll exit, a failed hook already has a primary diagnostic.
    // Individual test failures do not excuse missing suite-level warnings.
    if (task.result?.state !== "fail") {
      checkAll(escapes, [suite.capture.verify, ...suiteChecks]);
    }
  } finally {
    process.off("unhandledRejection", rejection);
    process.off("uncaughtException", exception);
    suiteChecks.clear();
    Object.defineProperty(Logger.defaultLogger, "log", original);
  }
});

aroundEach(async (runTest, { task }) => {
  const { capture, log } = newLogCapture();
  const store = { active: true, log, escapes: new Array<Error>() };

  try {
    await captures.run(store, runTest);
  } finally {
    store.active = false;
  }

  if (task.fails !== true && task.result?.state !== "fail") {
    checkAll(store.escapes, [capture.verify]);
  }
});
