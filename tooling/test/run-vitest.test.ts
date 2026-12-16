import path from "node:path";

import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess } from "effect/process";
import { expect } from "vitest";

import {
  oracleOutput,
  runVitest,
  validateVitest,
} from "../src/commands/run-vitest.ts";
import { childOutput } from "../src/runtime/child-output.ts";
import { NodeRuntime } from "../src/runtime/node-runtime.ts";
import { repoRoot, runCommand, runChecked, writeManifest } from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const cwd = path.join(repoRoot, "packages/testing");

it("retains only structured oracle telemetry outside the strict JSON report", () => {
  const seed = 'ORACLE_SEED {"property":"control window","seed":42}';
  const reach = 'control window fixed seed 42: generated reach {"late":1}';

  const unexpected =
    'control window fixed seed 42: generated reach {"late":"warning"}';

  const { report, telemetry } = oracleOutput(
    [seed, reach, unexpected, "ORACLE_SEED not-json", "{}"].join("\n")
  );

  expect(telemetry).toEqual([seed, reach]);
  expect(report).toBe([unexpected, "ORACLE_SEED not-json", "{}"].join("\n"));
});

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
  }).pipe(Effect.provide(BunServices.layer))
);

it("requires one clean strict report, passing totals and silent stderr", () => {
  const counts = { success: true, numPassedTests: 1, numTotalTests: 1 };
  const report = { ...counts, reporter: "StrictReporter" };
  const clean = JSON.stringify(report);

  expect(validateVitest(0, clean, "")).toEqual([]);

  for (const [status, stdout, stderr] of [
    [1, clean, ""],
    [0, clean, "warning"],
    [0, `${clean} log`, ""],
    [0, JSON.stringify(counts), ""],
    [0, JSON.stringify({ ...report, testResults: [] }), ""],
    [0, JSON.stringify({ ...report, success: false }), ""],
    [0, JSON.stringify({ ...report, numTotalTests: 2 }), ""],
    [0, JSON.stringify({ ...report, numTotalTests: 0, numPassedTests: 0 }), ""],
  ] as const) {
    expect(validateVitest(status, stdout, stderr)).not.toEqual([]);
  }
});

const probe = Effect.fn("Vitest.probe")(function* probeRunner(
  source: string,
  ...args: string[]
) {
  const paths = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  // Why: Turbo can run the package suite concurrently. Probe failures must
  // never be discoverable by the package's normal test glob.
  const dir = yield* scopedTransientDir(paths.join(cwd, ".cache"));
  const file = paths.join(dir, "test/probe.test.ts");
  yield* fs.makeDirectory(paths.dirname(file));
  yield* fs.writeFileString(file, source);
  const location = args[0]?.startsWith(":") === true ? args.shift() : "";

  return yield* runCommand(
    "bun",
    [
      "run",
      "test",
      "--",
      "--dir",
      dir,
      paths.relative(cwd, file) + location,
      ...args,
    ],
    cwd
  );
}, Effect.scoped);

it.live(
  "rejects focused, unfinished, failed or noisy tests alongside a pass",
  () =>
    Effect.gen(function* rejectNoisyTests() {
      for (const [registration, diagnostic] of [
        ['it.only("focus", () => {});', /only/iu],
        ['describe.skip("excluded suite", () => {});', /excluded suite/u],
        ['describe.todo("unfinished suite");', /unfinished suite/u],
        [
          'it("failure", () => { throw new Error("failure sentinel"); });',
          /failure sentinel/u,
        ],
        ['it("stdout", () => console.log("noisy stdout"));', /noisy stdout/u],
        ['it("stderr", () => console.error("noisy stderr"));', /noisy stderr/u],
      ] as const) {
        const result = yield* probe(`import { describe, it } from "vitest";
it("control", () => {});
${registration}`);

        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toMatch(diagnostic);
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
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
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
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

      const all = yield* probe(source);
      expect(all.status).toBe(1);

      for (const level of ["warning", "error", "fatal", "captured"]) {
        expect(all.stderr).toContain(`${level} sentinel`);
      }

      const skipped = yield* probe(source, "-t", "expected|excluded");
      expect(skipped.status).toBe(1);
      expect(skipped.stderr).toContain("excluded case");

      for (const args of [["-t", "^expected$"], [":4"]]) {
        const focused = yield* probe(source, ...args);
        expect(focused.status, focused.stderr).toBe(0);
        expect(focused.stdout).toContain('"numPassedTests":1');
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
  "loads the Windows preload with both link APIs and child process overloads",
  () =>
    Effect.gen(function* windowsPreload() {
      const paths = yield* Path.Path;
      const { node } = yield* NodeRuntime.make;

      const result = yield* childOutput(
        ChildProcess.make(
          node,
          [
            "--import",
            (yield* paths.toFileUrl(
              paths.join(repoRoot, "tooling/src/runtime/windows-preload.mjs")
            )).href,
            "--input-type=module",
            "-e",
            `import assert from "node:assert/strict";
import { spawn, fork } from "node:child_process";
import { once } from "node:events";
import { promises as fs, symlink } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
const dir = await fs.mkdtemp(join(tmpdir(),"preload-"));
try {
  const target = join(dir,"target");
  await fs.mkdir(target);
  const file = join(target,"child.mjs");
  await fs.writeFile(file, "process.exitCode = 0;");
  await fs.symlink(target,join(dir,"a"));
  await promisify(symlink)(target,join(dir,"b"));
  for (const child of [
    () => spawn(process.execPath, [join(dir,"a","child.mjs")]),
    () => fork(join(dir,"b","child.mjs"), {execArgv:[]})
  ]) assert.equal((await once(child(),"exit"))[0], 0);
} finally {
  await fs.rm(dir,{recursive:true,force:true});
}`,
          ],
          { stdin: "ignore" }
        )
      );

      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
    }).pipe(Effect.provide(BunServices.layer))
);

it.live("warms root and workspace imports against the consuming checkout", () =>
  Effect.gen(function* warmCheckout() {
    const paths = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const scratch = yield* fs.makeTempDirectoryScoped({
      prefix: "starter-warm-",
    });

    const parent = paths.join(scratch, "parent");
    const alias = paths.join(scratch, "alias");
    const main = paths.join(parent, "main");
    const checkout = paths.join(scratch, "checkout");

    for (const root of [main, checkout]) {
      const testing = paths.join(root, "packages/testing");
      const accounts = paths.join(root, "packages/accounts");
      const dependencies = { "@fixture/testing": "workspace:*" };

      yield* writeManifest(root, {
        private: true,
        workspaces: ["packages/*", "tooling"],
        dependencies,
        devDependencies: { "@fixture/tooling": "catalog:tooling" },
        catalogs: { tooling: { "@fixture/tooling": "workspace:*" } },
      });
      yield* fs.writeFileString(
        paths.join(root, "bunfig.toml"),
        '[install]\nlinker = "isolated"\n'
      );
      const tooling = paths.join(root, "tooling");
      yield* writeManifest(tooling, {
        name: "@fixture/tooling",
        bin: { "fixture-tool": "./cli.ts" },
        version: "1.0.0",
        main: "index.js",
        dependencies,
      });
      yield* fs.writeFileString(
        paths.join(tooling, "index.js"),
        `module.exports = ${JSON.stringify(paths.basename(root))};`
      );
      yield* fs.writeFileString(
        paths.join(tooling, "cli.ts"),
        '#!/usr/bin/env bun\nconsole.log(require("./index.js"));\n'
      );
      yield* writeManifest(accounts, {
        name: "@fixture/accounts",
        version: "1.0.0",
        dependencies,
      });
      yield* writeManifest(testing, {
        name: "@fixture/testing",
        version: "1.0.0",
        main: "index.js",
      });
      yield* fs.writeFileString(
        paths.join(testing, "index.js"),
        `module.exports = ${JSON.stringify(paths.basename(root))};`
      );
    }

    // Compat: Windows needs a junction when directory symlinks require elevation.
    yield* process.platform === "win32"
      ? runChecked("cmd.exe", ["/d", "/c", "mklink", "/J", alias, parent])
      : fs.symlink(parent, alias);

    yield* runChecked("git", ["init", "--quiet"], main);
    yield* runChecked(
      "bun",
      ["install", "--offline", "--ignore-scripts"],
      main
    );
    yield* fs.copyFile(
      paths.join(main, "bun.lock"),
      paths.join(checkout, "bun.lock")
    );

    const result = yield* runChecked(
      "bun",
      [paths.join(repoRoot, "tooling/bootstrap/warm-worktree.ts")],
      checkout,
      {
        ...process.env,
        GIT_DIR: paths.join(alias, "main", ".git"),
        GIT_WORK_TREE: checkout,
      }
    );

    expect(result.stdout).toContain("linked dependencies");

    for (const root of [main, checkout]) {
      const tooling = paths.join(root, "tooling");
      expect(
        yield* fs.realPath(paths.join(tooling, "node_modules/@fixture/testing"))
      ).toBe(yield* fs.realPath(paths.join(root, "packages/testing")));

      const linked = yield* runChecked(
        "bun",
        ["-p", 'require("@fixture/tooling")'],
        root
      );

      expect(linked.stdout.trim()).toBe(paths.basename(root));
      const bin = yield* runChecked("bun", ["run", "fixture-tool"], root);
      expect(bin.stdout.trim()).toBe(paths.basename(root));

      for (const consumer of [
        root,
        paths.join(root, "packages/accounts"),
        tooling,
      ]) {
        const resolved = yield* runChecked(
          "bun",
          ["-p", 'require("@fixture/testing")'],
          consumer
        );

        expect(resolved.stdout.trim()).toBe(paths.basename(root));
      }
    }
  }).pipe(Effect.provide(BunServices.layer))
);
