import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, Path } from "effect";

import {
  oracleOutput,
  runVitest,
  validateVitest,
} from "../src/commands/run-vitest.ts";
import { encodeJson, repoRoot, runCommand, writeFile } from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const probe = Effect.fn("Vitest.probe")(function* probeRunner(
  source: string,
  ...args: string[]
) {
  const paths = yield* Path.Path;
  const cwd = paths.join(yield* repoRoot(), "packages/testing");

  // Why: Turbo can run the package suite concurrently. Probe failures must
  // never be discoverable by the package's normal test glob.
  const dir = yield* scopedTransientDir(paths.join(cwd, ".cache"));
  const file = yield* writeFile(dir, "test/probe.test.ts", source);
  const location = args[0]?.startsWith(":") === true ? args.shift() : "";

  return yield* runCommand(
    process.execPath,
    [
      "run",
      "test",
      "--",
      "--dir",
      dir,
      "--fsModuleCachePath",
      paths.join(dir, "modules"),
      paths.relative(cwd, file) + location,
      ...args,
    ],
    { cwd }
  );
}, Effect.scoped);

layer(BunServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "retains only structured oracle telemetry outside the strict JSON report",
    () =>
      Effect.sync(() => {
        const seed = 'ORACLE_SEED {"property":"control window","seed":42}';

        const reach =
          'control window fixed seed 42: generated reach {"late":1}';

        const unexpected =
          'control window fixed seed 42: generated reach {"late":"warning"}';

        const { report, telemetry } = oracleOutput(
          [seed, reach, unexpected, "ORACLE_SEED not-json", "{}"].join("\n")
        );

        expect(telemetry).toEqual([seed, reach]);
        expect(report).toBe(
          [unexpected, "ORACLE_SEED not-json", "{}"].join("\n")
        );
      })
  );

  it.effect("rejects watch and reporter overrides before spawning Vitest", () =>
    Effect.gen(function* rejectOverrides() {
      for (const flag of [
        "--reporter",
        "--reporter=json",
        "--reporters",
        "--reporters=json",
        "--allowOnly",
        "--allowOnly=true",
        "--dangerouslyIgnoreUnhandledErrors",
        "--disableConsoleIntercept",
        "--retry=1",
        "--retry.count=1",
        "--run",
        "--passWithNoTests",
        "--pass-with-no-tests",
        "--standalone",
        "--tags",
        "--watch",
        "--watch=true",
        "--no-config",
        "--no-watch",
        "--ui",
        "--open",
        "--allow-only",
        "--dangerously-ignore-unhandled-errors",
        "--disable-console-intercept=true",
        "-uw",
        "-w",
      ]) {
        const failure = yield* Effect.flip(runVitest([flag]));
        expect(failure.message).toMatch(
          /requires StrictReporter and a single run/u
        );
      }
    })
  );

  it.effect(
    "requires one clean strict report, passing totals and silent stderr",
    () =>
      Effect.gen(function* checkValidation() {
        const counts = { success: true, numPassedTests: 1, numTotalTests: 1 };
        const report = { ...counts, reporter: "StrictReporter" };
        const clean = yield* encodeJson(report);

        expect(validateVitest(0, clean, "")).toEqual([]);

        for (const [status, stdout, stderr] of [
          [1, clean, ""],
          [0, clean, "warning"],
          [0, `${clean} log`, ""],
          [0, yield* encodeJson(counts), ""],
          [0, yield* encodeJson({ ...report, testResults: [] }), ""],
          [0, yield* encodeJson({ ...report, success: false }), ""],
          [0, yield* encodeJson({ ...report, numTotalTests: 2 }), ""],
          [
            0,
            yield* encodeJson({
              ...report,
              numTotalTests: 0,
              numPassedTests: 0,
            }),
            "",
          ],
        ] as const) {
          expect(validateVitest(status, stdout, stderr)).not.toEqual([]);
        }
      })
  );

  it.effect(
    "rejects focused, unfinished, failed or noisy tests alongside a pass",
    () =>
      Effect.gen(function* rejectNoisyTests() {
        const cases = [
          ['it.only("focus", () => {});', /only/iu],
          ['describe.skip("excluded suite", () => {});', /excluded suite/u],
          ['describe.todo("unfinished suite");', /unfinished suite/u],
          [
            'it("failure", () => { throw new Error("failure sentinel"); });',
            /failure sentinel/u,
          ],
          ['it("stdout", () => console.log("noisy stdout"));', /noisy stdout/u],
          [
            'it("stderr", () => console.error("noisy stderr"));',
            /noisy stderr/u,
          ],
        ] as const;

        yield* Effect.forEach(
          cases,
          ([registration, diagnostic]) =>
            Effect.gen(function* rejectCase() {
              const result =
                yield* probe(`import { describe, it } from "vitest";
it("control", () => {});
${registration}`);

              expect(result.status, result.stderr).toBe(1);
              expect(result.stderr).toMatch(diagnostic);
            }),
          { concurrency: 4 }
        );
      })
  );

  it.effect(
    "rejects test and suite retries even when the final attempt passes",
    () =>
      Effect.gen(function* rejectRetries() {
        const result = yield* probe(`import { describe, it } from "vitest";
let first = true;
it("local", { retry: 1 }, () => {
  if (first) {
    first = false;
    throw new Error("transient");
  }
});
describe("group", { retry: { count: 2 } }, () => {
  it("nested", () => {});
});`);

        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("local was retried");
        expect(result.stderr).toContain("group");
        expect(result.stdout + result.stderr).toContain('"numPassedTests":2');
      })
  );

  it.effect(
    "rejects unexpected Effect logs and skips while permitting a clean selection",
    () =>
      Effect.gen(function* rejectLogs() {
        const source = `import { it } from "@effect/vitest";
import { Effect } from "effect";
import { createLogCapture } from "#logs";
it.effect("expected", () => Effect.gen(function* expected() {
  const logs = createLogCapture();
  logs.expectWarnings(/intentional/u);
  yield* Effect.logWarning("intentional").pipe(logs.provide);
}));
it.effect("warn", () => Effect.logWarning("warning sentinel"));
it.effect("error", () => Effect.logError("error sentinel"));
it.effect("fatal", () => Effect.logFatal("fatal sentinel"));
it.effect("captured", () => Effect.logWarning("captured sentinel").pipe(createLogCapture().provide));
it.skip("excluded case", () => {});`;

        const { all, skipped, exact, line } = yield* Effect.all(
          {
            all: probe(source),
            skipped: probe(source, "-t", "expected|excluded"),
            exact: probe(source, "-t", "^expected$"),
            line: probe(source, ":4"),
          },
          { concurrency: 4 }
        );

        expect(all.status).toBe(1);

        for (const level of ["warning", "error", "fatal", "captured"]) {
          expect(all.stderr).toContain(`${level} sentinel`);
        }

        expect(skipped.status).toBe(1);
        expect(skipped.stderr).toContain("excluded case");

        for (const focused of [exact, line]) {
          expect(focused.status, focused.stderr).toBe(0);
          expect(focused.stdout).toContain('"numPassedTests":1');
        }
      })
  );

  it.effect(
    "rejects forbidden Vitest config overrides and allows filtered-out describe suites",
    () =>
      Effect.gen(function* strictConfigAndFilteredSuites() {
        const paths = yield* Path.Path;
        const cwd = paths.join(yield* repoRoot(), "packages/testing");
        const dir = yield* scopedTransientDir(paths.join(cwd, ".cache"));

        const testFile = yield* writeFile(
          dir,
          "test/filtered.test.ts",
          `import { describe, it } from "vitest";
describe("first group", () => {
  it("runs selected", () => {});
});
describe("second group", () => {
  it("is excluded by filter", () => {});
});`
        );

        const filtered = yield* runCommand(
          process.execPath,
          [
            "run",
            "test",
            "--",
            "--dir",
            dir,
            "--fsModuleCachePath",
            paths.join(dir, "modules"),
            paths.relative(cwd, testFile),
            "-t",
            "runs selected",
          ],
          { cwd }
        );

        expect(filtered.status, filtered.stderr).toBe(0);
        expect(filtered.stdout).toContain('"numPassedTests":1');

        const cases = [
          ["allowOnly", "allowOnly: true"],
          [
            "dangerouslyIgnoreUnhandledErrors",
            "dangerouslyIgnoreUnhandledErrors: true",
          ],
          ["disableConsoleIntercept", "disableConsoleIntercept: true"],
        ] as const;

        yield* Effect.forEach(
          cases,
          ([optionName, optionSnippet]) =>
            Effect.gen(function* rejectConfigOption() {
              const configDir = yield* scopedTransientDir(
                paths.join(cwd, ".cache")
              );

              const configFile = yield* writeFile(
                configDir,
                "vitest.bad.config.ts",
                `import { defineConfig } from "vitest/config";
export default defineConfig({
  envDir: false,
  test: { ${optionSnippet} },
});`
              );

              const specFile = yield* writeFile(
                configDir,
                "test/pass.test.ts",
                'import { it } from "vitest"; it("ok", () => {});'
              );

              const result = yield* runCommand(
                process.execPath,
                [
                  "run",
                  "test",
                  "--",
                  "--config",
                  configFile,
                  "--fsModuleCachePath",
                  paths.join(configDir, "modules"),
                  specFile,
                ],
                { cwd }
              );

              expect(result.status, result.stderr).toBe(1);
              expect(result.stderr).toContain(
                `StrictReporter requires ${optionName} to be disabled`
              );
            }),
          { concurrency: 3 }
        );
      }).pipe(Effect.scoped)
  );
});
