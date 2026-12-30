import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

import {
  encodeJson,
  repoRoot,
  runChecked,
  runCommand,
  writeFile,
} from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const decodeDiagnostics = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostics: Schema.Array(
        Schema.Struct({ code: Schema.String, filename: Schema.String })
      ),
      number_of_files: Schema.Int,
    })
  )
);

class LintInvocationError extends Schema.TaggedError<
  LintInvocationError,
  { readonly brand: unique symbol }
>()("LintInvocationError", {
  message: Schema.String,
}) {}

const lint = Effect.fnUntraced(function* lint(
  rootName: string,
  files: Record<string, string>,
  configPath = "oxlint.config.ts"
) {
  const path = yield* Path.Path;
  const root = yield* repoRoot();
  const dir = yield* scopedTransientDir(path.join(root, rootName));

  const paths = yield* Effect.forEach(
    Object.entries(files),
    ([name, text]) => writeFile(dir, name, text),
    { concurrency: 6 }
  );

  const result = yield* runCommand(process.execPath, [
    "run",
    "oxlint",
    "--config",
    configPath,
    "--format",
    "json",
    "--no-ignore",
    "--max-warnings=0",
    ...paths,
  ]);

  if (result.stderr !== "") {
    return yield* LintInvocationError.make({
      message: `Unexpected oxlint stderr: ${result.stderr}`,
    });
  }

  const { diagnostics, number_of_files } = yield* decodeDiagnostics(
    result.stdout
  );

  if (number_of_files !== paths.length) {
    return yield* LintInvocationError.make({
      message: `Expected oxlint to check ${paths.length} files, got ${number_of_files}`,
    });
  }

  const expectedStatus = diagnostics.length > 0 ? 1 : 0;

  if (result.status !== expectedStatus) {
    return yield* LintInvocationError.make({
      message: `Expected oxlint status ${expectedStatus}, got ${result.status}`,
    });
  }

  return (file: string) =>
    diagnostics
      .filter((d) => path.resolve(root, d.filename) === path.join(dir, file))
      .map((d) => d.code);
}, Effect.scoped);

const includes = (codes: readonly string[], ...rules: string[]) => {
  for (const rule of rules) {
    expect(codes.includes(rule), `missing ${rule}: ${codes.join(", ")}`).toBe(
      true
    );
  }
};

const times = (count: number, rule: string) =>
  Array.from({ length: count }, () => rule);

const importCount = (codes: readonly string[]) =>
  codes.filter((code) => code === "eslint(no-restricted-imports)").length;

const trackedGuardrailRules = new Set([
  "strict(no-effect-diagnostics-comment)",
  "strict(no-bun-env)",
  "strict(no-node-test)",
  "strict(no-restricted-dynamic-import)",
  "strict(no-flaky-test)",
  "strict(no-manual-runner)",
  "strict(no-redundant-scope)",
  "strict(no-vitest-patching)",
  "strict(require-property-seed)",
  "strict(no-package-json-import-in-src)",
  "strict(no-sticky-promise-cache)",
  "anti-slop-effect(no-hidden-layer-build)",
  "anti-slop-effect(no-fresh-reactivity)",
  "anti-slop-effect(no-union-of-effects)",
]);

const guardrailRules = (codes: readonly string[], ...rules: string[]) => {
  expect(
    codes.filter((code) => trackedGuardrailRules.has(code)).toSorted()
  ).toEqual(rules.toSorted());
};

layer(BunServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "shared fixture parents survive the gap before a sibling allocates",
    () =>
      Effect.gen(function* sharedParent() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const dir = yield* scopedTransientDir(path.join(root, ".cache"));
        const shared = path.join(dir, ".cache");
        const first = yield* Effect.scoped(scopedTransientDir(shared));
        expect(yield* fs.exists(first)).toBe(false);

        const second = yield* fs.makeTempDirectoryScoped({ directory: shared });
        expect(yield* fs.exists(second)).toBe(true);
      })
  );

  it.effect(
    "fixture cleanup removes only new empty parents and preserves siblings",
    () =>
      Effect.gen(function* cleanup() {
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const dir = yield* scopedTransientDir(path.join(root, ".cache"));
        const parent = path.join(dir, "nested/parent");
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.scoped(scopedTransientDir(parent));
        expect(yield* fs.exists(path.join(dir, "nested"))).toBe(false);
        expect(yield* fs.exists(dir)).toBe(true);

        const remaining = yield* Effect.gen(function* sibling() {
          const second = yield* scopedTransientDir(parent);

          const file = yield* writeFile(
            parent,
            "sibling.ts",
            "export const value=1;"
          );

          return { file, second };
        }).pipe(Effect.scoped);

        expect(yield* fs.exists(remaining.file)).toBe(true);
        expect(yield* fs.exists(remaining.second)).toBe(false);
      })
  );

  it.effect(
    "the suppression CLI distinguishes comment tokens from literal text and bans coverage and formatter ignores",
    () =>
      Effect.gen(function* tokenScan() {
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const gate = path.join(root, "tooling/src/cli.ts");
        const dir = yield* scopedTransientDir(path.join(root, ".cache"));

        const clean = yield* writeFile(
          dir,
          "clean.tsx",
          [
            "const message = '// @ts-expect-error';",
            "const pattern = /[//] @effect-diagnostics/u;",
            `const value = \`example \${1} // oxlint-disable strict/no-comment\`;`,
            "const coverage = '/* v8 ignore next */ /* istanbul ignore next */';",
            "const formatter = '// prettier-ignore // oxfmt-ignore // biome-ignore';",
            "const element = <div>// @effect-diagnostics</div>;",
            "const ratio = 1 / 2;",
            "// @ts-check",
          ].join("\n")
        );

        const passed = yield* runChecked(process.execPath, [
          gate,
          "check-suppressions",
          clean,
        ]);

        expect(passed.stderr).toBe("");
        expect(passed.stdout).toBe("");

        const sources = [
          "/* OxLint-Disable */ // @EFFECT-DIAGNOSTICS-LINE off",
          "// eslint-disable-next-line unrelated",
          "/* @Ts-Ignore */",
          "// @TS-NOCHECK",
          "// @ts-expect-error",
          `const x = \`text \${ /* @effect-diagnostics-next-line off */ value }\`;`,
          "const view = <div>{/* eslint-disable-line */}</div>;",
          "const ratio = 1 / 2; // oxlint-disable-next-line no-eval",
          "/* v8 ignore next */",
          "/* c8 ignore start */",
          "/* istanbul ignore next */",
          "// biome-ignore lint/suspicious/noExplicitAny: skip",
          "// oxfmt-ignore",
          "// prettier-ignore",
        ];

        const files = yield* Effect.forEach(
          sources.map((text, index) => ({ index, text })),
          ({ index, text }) => writeFile(dir, `case-${index}.tsx`, text),
          { concurrency: 6 }
        );

        const failed = yield* runCommand(process.execPath, [
          gate,
          "check-suppressions",
          clean,
          ...files,
        ]);

        expect(failed.status, failed.stderr).toBe(1);
        expect(failed.stdout).toBe("");
        const findings = failed.stderr.trim().split(/\r?\n/u);

        expect(findings.length, failed.stderr).toBe(sources.length + 1);

        for (const file of files) {
          expect(
            findings.some((line) => line.includes(path.basename(file))),
            failed.stderr
          ).toBe(true);
        }
      })
  );

  it.effect(
    "keeps earlier suppression findings when a later target is missing",
    () =>
      Effect.gen(function* partialScan() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = yield* writeFile(dir, "finding.ts", "// @ts-ignore");

        // Invariant: the scanner pops targets from the end of the argument list.
        const result = yield* runCommand(process.execPath, [
          "tooling/src/cli.ts",
          "check-suppressions",
          path.join(dir, "missing.ts"),
          file,
        ]);

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(
          "finding.ts:1:1: prohibited suppression"
        );
        expect(result.stderr).toContain("missing.ts");
      })
  );

  it.effect(
    "reports the source filename on a fatal suppression parse error",
    () =>
      Effect.gen(function* parseFailure() {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();

        const file = yield* writeFile(
          dir,
          "malformed.ts",
          "// @ts-ignore\nconst = ;"
        );

        const result = yield* runCommand(process.execPath, [
          "tooling/src/cli.ts",
          "check-suppressions",
          file,
        ]);

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("SuppressionParseFailed");
        expect(result.stderr).toContain("malformed.ts");
      })
  );

  it.effect(
    "runs suppression checks on Bun without Node on PATH and reports exact locations",
    () =>
      Effect.gen(function* bunOnlyScan() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const dir = yield* fs.makeTempDirectoryScoped();
        const gate = path.join(root, "tooling/src/cli.ts");

        const file = yield* writeFile(
          dir,
          "locations.ts",
          "const label = '😀';\r\n  /* @ts-ignore */\nconst ok = 1; // @ts-expect-error\n"
        );

        const bunOnlyEnv = {
          PATH: path.dirname(process.execPath),
          Path: undefined,
        };

        const result = yield* runCommand(
          process.execPath,
          [gate, "check-suppressions", file],
          { env: bunOnlyEnv, extendEnv: true }
        );

        expect(result.status, result.stderr).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr.trim().split(/\r?\n/u)).toEqual([
          `${file}:2:3: prohibited suppression`,
          `${file}:3:15: prohibited suppression`,
        ]);
      })
  );

  it.effect(
    "the default and directory scans reserve root artifacts while inspecting nested reports and generator templates",
    () =>
      Effect.gen(function* directoryScan() {
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const gate = path.join(root, "tooling/src/cli.ts");
        const dir = yield* scopedTransientDir(path.join(root, ".cache"));

        for (const file of [
          "packages/fixture/src/reports/read.ts",
          "scripts/other.cts",
          ".agents/skills/work/scripts/agent.mjs",
          ".claude/scripts/hook.js",
          "reports/output.ts",
          ".cache/effect-skill-examples/temp/example.ts",
          "turbo/generators/templates/template.ts",
          "packages/fixture/dist/build.js",
          ".stryker-tmp/mutant.jsx",
        ]) {
          yield* writeFile(
            dir,
            file,
            "// oxlint-disable-next-line strict/no-comment"
          );
        }

        for (const args of [[], ["."]]) {
          const result = yield* runCommand(
            process.execPath,
            [gate, "check-suppressions", ...args],
            { cwd: dir }
          );

          expect(result.status, result.stderr).toBe(1);
          expect(result.stdout).toBe("");
          expect(
            result.stderr
              .trim()
              .split(/\r?\n/u)
              .map((line) => path.basename(line))
              .toSorted()
          ).toEqual([
            "agent.mjs:1:1: prohibited suppression",
            "hook.js:1:1: prohibited suppression",
            "other.cts:1:1: prohibited suppression",
            "read.ts:1:1: prohibited suppression",
            "template.ts:1:1: prohibited suppression",
          ]);
        }
      })
  );

  it.effect(
    "testing package build and prepack clean stale build artifacts",
    () =>
      Effect.gen(function* buildArtifacts() {
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const dir = yield* scopedTransientDir(path.join(root, ".cache"));
        const fs = yield* FileSystem.FileSystem;
        yield* fs.copyFile(
          path.join(root, "packages/testing/package.json"),
          path.join(dir, "package.json")
        );
        yield* writeFile(
          dir,
          "tsconfig.json",
          yield* encodeJson({ compilerOptions: { outDir: "dist", types: [] } })
        );
        yield* writeFile(dir, "index.ts", "export const value = 1;");

        for (const script of ["build", "prepack"]) {
          const stale = yield* writeFile(dir, "dist/removed.js", "");
          yield* runChecked(process.execPath, ["run", "--cwd", dir, script]);
          expect(yield* fs.exists(path.join(dir, "dist/index.js"))).toBe(true);
          expect(yield* fs.exists(stale), script).toBe(false);
        }
      })
  );

  it.effect(
    "oxfmt and oxlint fix round-trip lines exceeding 80 characters cleanly",
    () =>
      Effect.gen(function* longLineFixRoundTrip() {
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const dir = yield* scopedTransientDir(path.join(root, "packages"));

        const file = yield* writeFile(
          dir,
          "long-line.ts",
          `export const longFunctionNameForFormattingRoundTripVerification = (firstLongParameter: string, secondLongParameter: string, thirdLongParameter: string) => firstLongParameter + "-" + secondLongParameter + "-" + thirdLongParameter;\n`
        );

        yield* runChecked(process.execPath, [
          "run",
          "oxlint",
          "--config",
          "oxlint.config.ts",
          "--fix",
          "--no-ignore",
          file,
        ]);
        yield* runChecked(process.execPath, ["run", "oxfmt", file]);

        const checkFormat = yield* runChecked(process.execPath, [
          "run",
          "oxfmt",
          "--check",
          file,
        ]);

        expect(checkFormat.stderr).toBe("");

        const checkLint = yield* runChecked(process.execPath, [
          "run",
          "oxlint",
          "--config",
          "oxlint.config.ts",
          "--no-ignore",
          "--max-warnings=0",
          file,
        ]);

        expect(checkLint.stderr).toBe("");
      })
  );
});

layer(BunServices.layer, { excludeTestServices: true })(
  "Oxlint workspace presets",
  (it) => {
    it.effect(
      "accepts clean Effect code and loads starter, anti-slop and strict rules",
      () =>
        Effect.gen(function* presets() {
          const codes = yield* lint("packages", {
            "src/clean.ts": `import { Effect, Schema } from "effect";

export class BadInput extends Schema.TaggedError<BadInput, { readonly brand: unique symbol }>()("BadInput", {
  message: Schema.String,
}) {}

export const run = Effect.fn("Example.run")(function* run(value: string) {
  if (value === "") {
    return yield* BadInput.make({ message: "empty" });
  }

  return value;
});`,
            "src/presets.ts": `import { Effect } from "effect";
export const read = () => globalThis;
export const isOk = (value: { readonly _tag: string }) => value._tag === "Ok";
export const load = () => Effect.promise(() => Promise.resolve(1));
read((0, value));`,
            "src/index.ts": 'export { run } from "./clean.ts";',
            "src/facade.ts": 'export * from "./clean.ts";',
          });

          expect(codes("src/clean.ts")).toEqual([]);
          includes(
            codes("src/presets.ts"),
            "effect-starter(no-global-this-or-declare-module)",
            "anti-slop-effect(no-manual-tag-comparison)",
            "strict(no-promise-without-catch)",
            "eslint(no-sequences)"
          );
          expect(
            codes("src/index.ts").includes("strict(no-incidental-facade)")
          ).toBe(false);
          includes(codes("src/facade.ts"), "strict(no-incidental-facade)");
        })
    );

    it.effect(
      "guards source dependencies, raw configuration and floating promises",
      () =>
        Effect.gen(function* dependencies() {
          const restricted = [
            "@scope/testing",
            "@scope/testing/logs",
            "vitest",
            "vitest/node",
            "@effect/vitest",
            "bun:test",
            "@tanstack/oracles",
            "fast-check",
          ];

          for (const root of ["apps", "packages"]) {
            const file = "src/boundary.ts";

            const diagnostics = yield* lint(root, {
              "src/imports.ts": restricted
                .map((name) => `import "${name}";`)
                .join("\n"),
              [file]: [
                ...restricted.map((name) => `import("${name}");`),
                'import { env as vars } from "bun";',
                'import proc from "node:process";',
                "const { env } = proc;",
                "console.log(process.env.MODE, Bun.env.MODE, import.meta.env.MODE);",
                "Promise.resolve(42);",
                'import("effect");',
                'import("./local");',
                "import(name);",
              ].join("\n"),
            });

            const codes = diagnostics(file);

            expect(importCount(diagnostics("src/imports.ts"))).toBe(
              restricted.length
            );
            includes(
              codes,
              "eslint(no-console)",
              "node(no-process-env)",
              "typescript(no-floating-promises)"
            );
            guardrailRules(
              codes,
              ...times(5, "strict(no-bun-env)"),
              ...times(
                restricted.length + 1,
                "strict(no-restricted-dynamic-import)"
              )
            );
          }
        })
    );

    it.effect(
      "keeps test-only checks out of tooling and still rejects diagnostic comments",
      () =>
        Effect.gen(function* tooling() {
          const codes = yield* lint("tooling", {
            "helper.ts": `// @Effect-Diagnostics-next-line globalJson:off
Effect.runPromise(program); vi.mock("service"); Date.now(); it.prop("missing", inputs, check);`,
          });

          guardrailRules(
            codes("helper.ts"),
            "strict(no-effect-diagnostics-comment)"
          );
        })
    );
  }
);

layer(BunServices.layer, { excludeTestServices: true })(
  "package test rules",
  (it) => {
    it.effect(
      "rejects runners, mocks, environment access and native clocks through common aliases, single-write let, and nested destructuring",
      () =>
        Effect.gen(function* aliases() {
          const codes = yield* lint("packages", {
            "helpers/run.ts": `import { Effect as E, Runtime, ManagedRuntime } from "effect";
import * as Effect from "effect/Effect";
import { runSync as run } from "effect/Effect";
import { BunRuntime as BunR } from "@effect/platform-bun";
import { NodeRuntime as NodeR } from "@effect/platform-node";
let Fx;
Fx = E;
Fx.runPromise(program);
Effect.runFork(program);
const { runSyncExitWith: sync } = E;
Runtime.makeRunMain(main);
BunR.runMain(program);
NodeR.runMain(program);
const runtime = ManagedRuntime.make(layer);
runtime.runPromise(program);`,
            "test/mock.test.ts": `import * as V from "vitest";
import { vi as v } from "vitest";
import { mock as fake, vi as bunVi } from "bun:test";
bunVi.fn();
const { vi: { spyOn } } = V;
const tools = V.vi;
v.mock("./service");
tools.fn();
vi.useFakeTimers();
process.env.FLAG = "on";`,
            "test/time.mjs": `import { flakyTest as retry } from "@effect/vitest";
import { setSystemTime } from "bun:test";
import timers from "node:timers/promises";
const clock = Date;
clock.now();
new Date();
new Date(42);
const wait = setTimeout;
wait(action, 1);
Bun.sleep(10);
Atomics.wait(view, 0, 0);
Atomics.waitAsync(view, 0, 0);
timers.scheduler.wait(10);
setSystemTime(new Date(0));
process.kill(-1, "SIGTERM");`,
          });

          guardrailRules(
            codes("helpers/run.ts"),
            ...times(8, "strict(no-manual-runner)")
          );
          guardrailRules(
            codes("test/mock.test.ts"),
            ...times(6, "strict(no-vitest-patching)"),
            "strict(no-bun-env)"
          );
          guardrailRules(
            codes("test/time.mjs"),
            ...times(9, "strict(no-flaky-test)")
          );
          includes(
            codes("test/time.mjs"),
            "strict(no-manual-test-process-control)",
            "strict(no-native-wait)"
          );
        })
    );

    it.effect(
      "checks returned scopes recursively and static property seeds across chained modifiers, TestSchema and fast-check",
      () =>
        Effect.gen(function* scopes() {
          const codes = yield* lint("apps", {
            "test/scope.ts": `import { Effect as E, pipe } from "effect";
import * as V from "@effect/vitest";
const { effect: register } = V.it;
register("case", () => E.scoped(program));
V.it.live("live", () => { if (cond) { return program.pipe(E.scoped); } return Effect.void; });
it.scoped("scope", () => { try { return pipe(program, E.scoped); } finally {} });
it.scopedLive("live scope", () => E.scopedWith(check));`,
            "test/seed.ts": `import { it as t } from "@effect/vitest";
import { checkCommands, checkProperty as verify } from "@starter/testing/schema-coverage";
import * as TestSchema from "effect/testing/TestSchema";
import * as fc from "fast-check";
const { prop } = t.effect;
prop("missing", inputs, check);
t.effect.concurrent.prop("chained", inputs, check);
t.prop("dynamic", inputs, check, {arbitrary:{seed:random()}});
verify(schema,check);
checkCommands(commands, initial);
const asserts = new TestSchema.Asserts(schema);
asserts.verifyRoundTrip();
asserts.arbitrary().verifyGeneration();
fc.assert(property);
fc.check(property);
fc.sample(arb);
fc.statistics(arb, fn);
Arbitrary.sampleEffect(schema);
Arbitrary.checkEffect(schema,check);`,
            "test/allowed.ts": `import { Effect } from "effect";
import { it } from "@effect/vitest";
import fc from "fast-check";
const seed = 42 as const;
const options = {arbitrary:{seed}};
it.prop("pure", inputs, check, options);
it.live.prop("live", inputs, check, {arbitrary:{seed:0}});
it.effect("inner", () => Effect.gen(function* inner(){ yield* Effect.scoped(program); }));
checkProperty(schema,check,{seed:-1});
fc.assert(property,{seed});
function local(vi, Date, process, Effect) { return [vi.fn(), Date.now(), process.env, Effect.runPromise(program)]; }
other.prop(inputs); other.runPromise(program);`,
          });

          guardrailRules(
            codes("test/scope.ts"),
            ...times(4, "strict(no-redundant-scope)")
          );
          guardrailRules(
            codes("test/seed.ts"),
            ...times(13, "strict(require-property-seed)")
          );
          guardrailRules(codes("test/allowed.ts"));
        })
    );

    it.effect("enforces no-node-test and the 5 P0 pure-AST plugin rules", () =>
      Effect.gen(function* p0Rules() {
        const codes = yield* lint("packages", {
          "src/bad.ts": `import { test } from "node:test";
import pkg from "../package.json";
import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";

export type BadUnion = Effect.Effect<string> | Effect.Effect<number>;
export const hidden = Layer.build(Reactivity.layer);
export const freshDirect = Layer.fresh(Reactivity.layer);
export const freshPiped = Reactivity.layer.pipe(Layer.fresh);

let cached: Promise<number> | undefined;
async function load() { return 1; }
cached ??= load();
cached ||= new Promise((resolve) => resolve(1));
cached ??= Promise.resolve(1);
cached ??= (async () => 1)();
export { test, pkg };`,
          "src/good.ts": `import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";

export type SingleEffect = Effect.Effect<string | number>;
export const shared = Reactivity.layer;
export const freshOther = Layer.fresh(Layer.empty);
let value: number | undefined;
value ??= 42;
export { value };`,
          "test/build-allowed.test.ts": `import { Layer } from "effect";
export const inTest = Layer.build(Layer.empty);`,
        });

        guardrailRules(
          codes("src/bad.ts"),
          "strict(no-node-test)",
          "strict(no-package-json-import-in-src)",
          "anti-slop-effect(no-union-of-effects)",
          "anti-slop-effect(no-hidden-layer-build)",
          "anti-slop-effect(no-fresh-reactivity)",
          "anti-slop-effect(no-fresh-reactivity)",
          ...times(4, "strict(no-sticky-promise-cache)")
        );
        guardrailRules(codes("src/good.ts"));
        guardrailRules(codes("test/build-allowed.test.ts"));
      })
    );

    it.effect(
      "reserves oracle imports and runner exemptions while keeping shared guardrails",
      () =>
        Effect.gen(function* oracles() {
          const imports = `import "./run.oracle.ts";
import "../vitest.config.ts";
import { createRequire } from "node:module";`;

          const source = `import { it } from "vitest";
import("./run.oracle.ts");
import("bun:test");
process.getBuiltinModule("process");
it.only("focus", check);
it.skip("skip", check);
vi.spyOn(service,"read");
Effect.runSync(program);
it.prop("missing", inputs, check);
it.effect("nested", () => Effect.scoped(program));`;

          const codes = yield* lint("packages", {
            "test/imports.ts": imports,
            "test/imports.oracle.ts": imports,
            "test/run.test.ts": source,
            "test/check.oracle.ts": source,
            "vitest.unit.config.mts": source,
          });

          const shared = [
            "strict(no-vitest-patching)",
            "strict(no-restricted-dynamic-import)",
            "strict(no-restricted-dynamic-import)",
          ];

          const regular = codes("test/run.test.ts");
          const oracle = codes("test/check.oracle.ts");
          includes(
            regular,
            "vitest(no-focused-tests)",
            "vitest(no-disabled-tests)"
          );
          expect(importCount(codes("test/imports.ts"))).toBe(3);
          expect(importCount(codes("test/imports.oracle.ts"))).toBe(2);
          guardrailRules(
            regular,
            ...shared,
            "strict(no-restricted-dynamic-import)",
            "strict(no-manual-runner)",
            "strict(require-property-seed)",
            "strict(no-redundant-scope)"
          );
          guardrailRules(
            codes("test/imports.ts"),
            "strict(no-restricted-dynamic-import)"
          );
          guardrailRules(oracle, ...shared);
          guardrailRules(codes("vitest.unit.config.mts"));
        })
    );
  }
);
