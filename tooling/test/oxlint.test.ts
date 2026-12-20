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

const lint = Effect.fnUntraced(function* lint(
  rootName: string,
  files: Record<string, string>
) {
  const path = yield* Path.Path;
  const root = yield* repoRoot();
  const dir = yield* scopedTransientDir(path.join(root, rootName));

  const paths = [];

  for (const [name, text] of Object.entries(files)) {
    paths.push(yield* writeFile(dir, name, text));
  }

  const result = yield* runCommand("bun", [
    "run",
    "oxlint",
    "--config",
    "oxlint.config.ts",
    "--format",
    "json",
    "--no-ignore",
    "--max-warnings=0",
    ...paths,
  ]);

  expect(result.stderr).toBe("");

  const { diagnostics, number_of_files } = yield* decodeDiagnostics(
    result.stdout
  );

  expect(number_of_files).toBe(paths.length);
  expect(result.status).toBe(diagnostics.length > 0 ? 1 : 0);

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

const packageRules = (codes: readonly string[], ...rules: string[]) => {
  expect(
    codes.filter((code) => code.startsWith("package-tests(")).toSorted()
  ).toEqual(rules.map((rule) => `package-tests(${rule})`).toSorted());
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
    "the suppression CLI distinguishes comment tokens from literal text",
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
            "const element = <div>// @effect-diagnostics</div>;",
            "const ratio = 1 / 2;",
            "// @ts-check",
          ].join("\n")
        );

        const passed = yield* runChecked("bun", [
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
        ];

        const files = [];

        for (const [index, text] of sources.entries()) {
          files.push(yield* writeFile(dir, `case-${index}.tsx`, text));
        }

        const failed = yield* runCommand("bun", [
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
        const result = yield* runCommand("bun", [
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

        const result = yield* runCommand("bun", [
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
    "the default and directory scans reserve root artifacts but inspect nested reports",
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
            "bun",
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
          yield* runChecked("bun", ["run", "--cwd", dir, script]);
          expect(yield* fs.exists(path.join(dir, "dist/index.js"))).toBe(true);
          expect(yield* fs.exists(stale), script).toBe(false);
        }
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
    return yield* new BadInput({ message: "empty" });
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
            packageRules(
              codes,
              ...times(5, "no-bun-env"),
              ...times(restricted.length + 1, "no-restricted-dynamic-import")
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

          packageRules(codes("helper.ts"), "no-effect-diagnostics-comment");
        })
    );
  }
);

layer(BunServices.layer, { excludeTestServices: true })(
  "package test rules",
  (it) => {
    it.effect(
      "rejects runners, mocks, environment access and native clocks through common aliases",
      () =>
        Effect.gen(function* aliases() {
          const codes = yield* lint("packages", {
            "helpers/run.ts": `import { Effect as E, Runtime, ManagedRuntime } from "effect";
import * as Effect from "effect/Effect";
import { runSync as run } from "effect/Effect";
import { BunRuntime as BunR } from "@effect/platform-bun";
const Fx = E;
Fx.runPromise(program);
Effect.runFork(program);
const { runSyncExitWith: sync } = E;
Runtime.makeRunMain(main);
BunR.runMain(program);
const runtime = ManagedRuntime.make(layer);
runtime.runPromise(program);`,
            "test/mock.test.ts": `import * as V from "vitest";
import { vi as v } from "vitest";
import { mock as fake, vi as bunVi } from "bun:test";
bunVi.fn();
const tools = V.vi;
const {spyOn} = tools;
v.mock("./service");
tools.fn();
vi.useFakeTimers();
process.env.FLAG = "on";`,
            "test/time.mjs": `import { flakyTest as retry } from "@effect/vitest";
const clock = Date;
clock.now();
new Date();
new Date(42);
const wait = setTimeout;
wait(action, 1);
Bun.sleep(10);
process.kill(-1, "SIGTERM");`,
          });

          packageRules(
            codes("helpers/run.ts"),
            ...times(7, "no-manual-runner")
          );
          packageRules(
            codes("test/mock.test.ts"),
            ...times(6, "no-vitest-patching"),
            "no-bun-env"
          );
          packageRules(codes("test/time.mjs"), ...times(5, "no-flaky-test"));
          includes(
            codes("test/time.mjs"),
            "strict(no-manual-test-process-control)",
            "strict(no-native-wait)"
          );
        })
    );

    it.effect(
      "checks returned scopes and static property seeds without crossing inner lifetimes",
      () =>
        Effect.gen(function* scopes() {
          const codes = yield* lint("apps", {
            "test/scope.ts": `import { Effect as E, pipe } from "effect";
import * as V from "@effect/vitest";
const { effect: register } = V.it;
register("case", () => E.scoped(program));
V.it.live("live", () => { const result = program.pipe(E.scoped); return result; });
it.scoped("scope", () => pipe(program, E.scoped));
it.scopedLive("live scope", () => E.scopedWith(check));`,
            "test/seed.ts": `import { it as t } from "@effect/vitest";
import { checkProperty as verify } from "@starter/testing/schema-coverage";
import * as fc from "fast-check";
const { prop } = t.effect;
prop("missing", inputs, check);
t.prop("dynamic", inputs, check, {arbitrary:{seed:random()}});
verify(schema,check);
fc.assert(property);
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

          packageRules(
            codes("test/scope.ts"),
            ...times(4, "no-redundant-scope")
          );
          packageRules(
            codes("test/seed.ts"),
            ...times(6, "require-property-seed")
          );
          packageRules(codes("test/allowed.ts"));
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
            "no-vitest-patching",
            "no-restricted-dynamic-import",
            "no-restricted-dynamic-import",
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
          packageRules(
            regular,
            ...shared,
            "no-restricted-dynamic-import",
            "no-manual-runner",
            "require-property-seed",
            "no-redundant-scope"
          );
          packageRules(
            codes("test/imports.ts"),
            "no-restricted-dynamic-import"
          );
          packageRules(oracle, ...shared);
          packageRules(codes("vitest.unit.config.mts"));
        })
    );
  }
);
