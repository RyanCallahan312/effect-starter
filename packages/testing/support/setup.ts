import { AsyncLocalStorage } from "node:async_hooks";

import { addEqualityTesters } from "@effect/vitest";
import { Logger } from "effect";
import { aroundAll, aroundEach } from "vitest";

import { newLogCapture, suiteChecks } from "#internal/log-capture";

addEqualityTesters();

const captures = new AsyncLocalStorage<{
  active: boolean;
  readonly log: typeof Logger.defaultLogger.log;
}>();

aroundAll(async (runSuite) => {
  const original = Object.getOwnPropertyDescriptors(Logger.defaultLogger).log;
  const suite = newLogCapture();

  try {
    Logger.defaultLogger.log = (entry) => {
      const current = captures.getStore();
      (current?.active === true ? current.log : suite.log)(entry);
    };

    await runSuite();
    suite.capture.verify();

    for (const verify of suiteChecks) {
      verify();
    }
  } finally {
    suiteChecks.clear();
    Object.defineProperty(Logger.defaultLogger, "log", original);
  }
});

aroundEach(async (runTest, { task }) => {
  const { capture, log } = newLogCapture();
  const store = { active: true, log };

  try {
    await captures.run(store, runTest);
  } finally {
    store.active = false;
  }

  if (task.result?.state !== "fail") {
    capture.verify();
  }
});
