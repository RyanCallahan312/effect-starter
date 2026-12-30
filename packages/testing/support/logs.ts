import { Effect, Exit } from "effect";
import { onTestFinished, TestRunner } from "vitest";

import { newLogCapture, suiteChecks } from "#internal/log-capture";

export type { LogEntry } from "#internal/log-capture";

/** Check hoisted captures at suite exit, per-test captures only on success. */
export const createLogCapture = () => {
  const { capture } = newLogCapture();

  if (TestRunner.getCurrentTest()) {
    onTestFinished(({ task }) => {
      if (task.fails !== true && task.result?.state !== "fail") {
        capture.verify();
      }
    });
  } else {
    suiteChecks.add(capture.verify);
  }

  return capture;
};

/** Failed scopes defer verification in case the caller handles the failure. */
export const scopedLogCapture = Effect.acquireRelease(
  Effect.sync(createLogCapture),
  (capture, exit) =>
    Exit.isSuccess(exit) ? Effect.sync(capture.verify) : Effect.void
);
