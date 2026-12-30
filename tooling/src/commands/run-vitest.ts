#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import {
  Config,
  Console,
  Effect,
  Option,
  Path,
  Runtime,
  Schema,
  Stdio,
} from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";
import { runMainStderr } from "#runtime/runtime-stderr";
import { VitestReport } from "#runtime/vitest-report";

const decodeReport = Schema.decodeUnknownOption(VitestReport, {
  onExcessProperty: "error",
});

export const validateVitest = (
  status: number,
  stdout: string,
  stderr: string
): readonly string[] => {
  const errors: string[] = [];

  if (status !== 0) {
    errors.push("Vitest failed");
  }

  if (stderr.length > 0) {
    errors.push("unexpected Vitest stderr");
  }

  const report = decodeReport(stdout);

  if (
    Option.isNone(report) ||
    !report.value.success ||
    report.value.numTotalTests <= 0 ||
    report.value.numPassedTests !== report.value.numTotalTests
  ) {
    errors.push("expected a clean Vitest JSON report with only passing tests");
  }

  return errors;
};

// oracleProperty writes reach counters directly to stdout and logs replay seeds
// via console.info. Keep both visible without admitting arbitrary test output.
const decodeReach = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Int))
);

const decodeSeed = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      property: Schema.NullOr(Schema.String),
      seed: Schema.Int,
    })
  ),
  { onExcessProperty: "error" }
);

export const oracleOutput = (stdout: string) => {
  const telemetry: string[] = [];
  const report: string[] = [];

  for (const line of stdout.split(/\r?\n/u)) {
    const reach =
      /^.+ (?:fixed seed -?\d+: .+|random seed: .+|enumerated) reach (?<counts>\{.*\})$/u.exec(
        line
      );

    if (
      (reach && Option.isSome(decodeReach(reach.groups?.["counts"]))) ||
      (line.startsWith("ORACLE_SEED ") &&
        Option.isSome(decodeSeed(line.slice("ORACLE_SEED ".length))))
    ) {
      telemetry.push(line);
    } else {
      report.push(line);
    }
  }

  return { report: report.join("\n"), telemetry };
};

export class VitestFailed extends Schema.TaggedError<
  VitestFailed,
  { readonly brand: unique symbol }
>()("VitestFailed", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

const forbiddenFlags = new Set([
  "reporter",
  "reporters",
  "retry",
  "run",
  "passWithNoTests",
  "standalone",
  "tags",
  "tagsFilter",
  "watch",
  "ui",
  "open",
  "dangerouslyIgnoreUnhandledErrors",
  "allowOnly",
  "disableConsoleIntercept",
]);

const forbiddenFlag = (arg: string) => {
  if (!arg.startsWith("--")) {
    return /^-[^-]*w/u.test(arg);
  }

  const flag = arg.slice(2).split(/[.=]/u, 1)[0] ?? "";

  const canonical = flag
    .replace(/^no-/u, "")
    .replaceAll(/-[a-z]/gu, (part) => part.slice(1).toUpperCase());

  return flag === "no-config" || forbiddenFlags.has(canonical);
};

export const runVitest = Effect.fn("Vitest.run")(function* runVitest(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  root?: URL
) {
  const unsupported = args.find(forbiddenFlag);

  if (unsupported !== undefined) {
    return yield* VitestFailed.make({
      message: `Remove ${unsupported}: the test script requires StrictReporter and a single run. Use bun run vitest directly for watch or custom reporters.`,
    });
  }

  const path = yield* Path.Path;

  const cwd = root === undefined ? undefined : yield* path.fromFileUrl(root);

  // Why: Vitest clears the entire module cache on lockfile changes. Parallel
  // Turbo tasks and junctioned generated workspaces must not share a cache.
  const cache = yield* Config.String("VITEST_FS_MODULE_CACHE_PATH").pipe(
    Config.withDefault(
      root === undefined
        ? ".cache/strict-vitest"
        : ".cache/strict-vitest-contracts"
    )
  );

  const result = yield* childOutput(
    ChildProcess.make(
      process.execPath,
      [
        "run",
        "vitest",
        "run",
        "--reporter",
        path.join(import.meta.dirname, "../plugins/vitest-reporter.ts"),
        ...args,
      ],
      // Why: CI defaults allowOnly to false without masking an explicit config override.
      {
        cwd,
        env: {
          VITEST_FS_MODULE_CACHE_PATH: cache,
          ...env,
          CI: "true",
          NO_COLOR: "1",
        },
        extendEnv: true,
        stdin: "ignore",
      }
    )
  );

  const { report, telemetry } = args.some(
    (arg, index) =>
      (/^(?:--config|-c)=/u.test(arg) ||
        args[index - 1] === "--config" ||
        args[index - 1] === "-c") &&
      path.basename(
        arg.replace(/^(?:--config|-c)=/u, "").replaceAll("\\", "/")
      ) === "vitest.oracle.config.ts"
  )
    ? oracleOutput(result.stdout)
    : { report: result.stdout, telemetry: [] };

  if (telemetry.length > 0) {
    yield* Console.log(telemetry.join("\n"));
  }

  const errors = validateVitest(result.code, report, result.stderr);

  if (errors.length > 0) {
    return yield* VitestFailed.make({
      message: [...errors, report, result.stderr].filter(Boolean).join("\n"),
    });
  }

  return yield* Console.log(`Vitest passed cleanly: ${report.trim()}`);
});

export const runVitestCli = Effect.fn("Vitest.cli")(
  function* runVitestCli(
    prefixArgs: readonly string[],
    env?: Readonly<Record<string, string>>,
    root?: URL
  ) {
    const stdio = yield* Stdio.Stdio;

    return yield* runVitest([...prefixArgs, ...(yield* stdio.args)], env, root);
  },
  Effect.tapErrorTag("VitestFailed", (failure) =>
    Console.error(failure.message)
  )
);

if (import.meta.main) {
  runMainStderr(runVitestCli([]).pipe(Effect.provide(BunServices.layer)));
}
