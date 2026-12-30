import { Predicate, Result, Schema } from "effect";
import type { Reporter, TestCase, TestSuite, Vitest } from "vitest/node";

import { VitestReport } from "#runtime/vitest-report";

const encodeReport = Schema.encodeResult(VitestReport);

const hasRetry = (retry: TestCase["options"]["retry"]) =>
  retry !== undefined &&
  (Predicate.isNumber(retry) ? retry : retry.count) !== 0;

const matchesLine = (
  test: TestCase | TestSuite,
  lines: readonly number[]
): boolean =>
  (test.location !== undefined && lines.includes(test.location.line)) ||
  (test.parent.type === "suite" && matchesLine(test.parent, lines));

export default class StrictReporter implements Reporter {
  private valid = true;
  private pattern: RegExp | undefined;
  private readonly lines = new Map<string, readonly number[]>();
  private readonly stderr = process.stderr;

  private reject(message: string) {
    this.valid = false;
    this.stderr.write(`${message}\n`);
  }

  onInit(ctx: Vitest) {
    this.pattern = ctx.getGlobalTestNamePattern();

    const configs = [ctx.config, ...ctx.projects.map(({ config }) => config)];

    if (configs.some(({ retry }) => hasRetry(retry))) {
      this.reject("StrictReporter requires retry to be disabled");
    }

    for (const option of [
      "dangerouslyIgnoreUnhandledErrors",
      "disableConsoleIntercept",
      "allowOnly",
    ] as const) {
      if (configs.some((config) => config[option])) {
        this.reject(`StrictReporter requires ${option} to be disabled`);
      }
    }
  }

  onTestRunStart: NonNullable<Reporter["onTestRunStart"]> = (
    specifications
  ) => {
    for (const spec of specifications) {
      if (spec.testLines !== undefined && spec.testLines.length > 0) {
        this.lines.set(spec.moduleId, spec.testLines);
      }
    }
  };

  private checkRetry(test: TestCase | TestSuite) {
    if (hasRetry(test.options.retry)) {
      this.reject(
        `${test.module.relativeModuleId}: ${test.fullName} must disable retry`
      );
    }

    if (test.type === "suite") {
      return;
    }

    const diagnostic = test.diagnostic();

    if (diagnostic && (diagnostic.flaky || diagnostic.retryCount > 0)) {
      this.reject(
        `${test.module.relativeModuleId}: ${test.fullName} was retried`
      );
    }
  }

  private excluded(test: TestCase) {
    const lines = this.lines.get(test.module.moduleId);

    return (
      (this.pattern !== undefined && !this.pattern.test(test.fullName)) ||
      (lines !== undefined && !matchesLine(test, lines))
    );
  }

  // Why: Vitest marks a suite as skipped when a name or line filter excludes
  // every descendant. Empty suites and selected skips must still fail.
  private checkSuite(suite: TestSuite) {
    this.checkRetry(suite);
    const { mode } = suite.options;

    if (mode === "run") {
      return;
    }

    if (mode === "skip") {
      const tests = [...suite.children.allTests()];

      if (tests.length > 0 && tests.every((test) => this.excluded(test))) {
        return;
      }
    }

    this.reject(`${suite.module.relativeModuleId} ${suite.name} ${mode}`);
  }

  // The JSON reporter alone would discard intercepted console output.
  onUserConsoleLog: NonNullable<Reporter["onUserConsoleLog"]> = (log) => {
    if (log.type === "stdout" && log.content.startsWith("ORACLE_SEED ")) {
      process.stdout.write(log.content);
    } else {
      this.stderr.write(log.content);
    }
  };

  onTestRunEnd: NonNullable<Reporter["onTestRunEnd"]> = (
    modules,
    errors,
    reason
  ) => {
    let numPassedTests = 0;
    let numTotalTests = 0;

    for (const error of errors) {
      this.reject(error.stack ?? error.message);
    }

    for (const file of modules) {
      for (const suite of [file, ...file.children.allSuites()]) {
        if (suite.type === "suite") {
          this.checkSuite(suite);
        }

        for (const error of suite.errors()) {
          this.reject(
            `${file.relativeModuleId} ${error.stack ?? error.message}`
          );
        }
      }

      for (const test of file.children.allTests()) {
        if (test.options.mode === "only") {
          this.reject(`${file.relativeModuleId} ${test.fullName} only`);
        }

        this.checkRetry(test);

        const result = test.result();

        if (result.state === "skipped" && this.excluded(test)) {
          continue;
        }

        numTotalTests += 1;

        if (result.state === "passed") {
          numPassedTests += 1;
        } else {
          this.reject(
            `${file.relativeModuleId} ${test.fullName} ${result.state}`
          );

          for (const error of result.errors ?? []) {
            this.reject(error.stack ?? error.message);
          }
        }
      }
    }

    process.stdout.write(
      `${Result.getOrThrow(
        encodeReport({
          reporter: "StrictReporter",
          success: reason === "passed" && errors.length === 0 && this.valid,
          numPassedTests,
          numTotalTests,
        })
      )}\n`
    );
  };
}
