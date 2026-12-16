import assert from "node:assert/strict";

import { BunServices } from "@effect/platform-bun";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { repoRoot, runCommand, runChecked } from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const gate = `${repoRoot}/tooling/src/cli.ts`;

const write = Effect.fnUntraced(function* write(
  dir: string,
  name: string,
  text: string
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(dir, name);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, text);

  return file;
});

it.live(
  "fixture cleanup removes only new empty parents and preserves siblings",
  () =>
    Effect.gen(function* cleanup() {
      const path = yield* Path.Path;
      const dir = yield* scopedTransientDir(path.join(repoRoot, ".cache"));
      const parent = path.join(dir, "nested/parent");
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.scoped(scopedTransientDir(parent));
      assert.equal(yield* fs.exists(path.join(dir, "nested")), false);
      assert.ok(yield* fs.exists(dir));

      const remaining = yield* Effect.gen(function* sibling() {
        const second = yield* scopedTransientDir(parent);

        const file = yield* write(
          parent,
          "sibling.ts",
          "export const value=1;"
        );

        return { file, second };
      }).pipe(Effect.scoped);

      assert.ok(yield* fs.exists(remaining.file));
      assert.equal(yield* fs.exists(remaining.second), false);
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
  "the suppression CLI distinguishes comment tokens from literal text",
  () =>
    Effect.gen(function* tokenScan() {
      const path = yield* Path.Path;
      const dir = yield* scopedTransientDir(path.join(repoRoot, ".cache"));

      const clean = yield* write(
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

      assert.equal(passed.stderr, "");
      assert.equal(passed.stdout, "");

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
        files.push(yield* write(dir, `case-${index}.tsx`, text));
      }

      const failed = yield* runCommand("bun", [
        gate,
        "check-suppressions",
        clean,
        ...files,
      ]);

      assert.equal(failed.status, 1, failed.stderr);
      assert.equal(failed.stdout, "");
      const findings = failed.stderr.trim().split(/\r?\n/u);

      assert.equal(findings.length, sources.length + 1, failed.stderr);

      for (const file of files) {
        assert.ok(
          findings.some((line) => line.includes(path.basename(file))),
          failed.stderr
        );
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
  "the default and directory scans reserve root artifacts but inspect nested reports",
  () =>
    Effect.gen(function* directoryScan() {
      const path = yield* Path.Path;
      const dir = yield* scopedTransientDir(path.join(repoRoot, ".cache"));

      for (const file of [
        "packages/fixture/src/reports/read.ts",
        "scripts/other.cts",
        ".agents/skills/work/scripts/agent.mjs",
        ".claude/scripts/hook.js",
        "reports/output.ts",
        "packages/effect-skill-examples-temp/example.ts",
        "turbo/generators/templates/template.ts",
        "packages/fixture/dist/build.js",
        ".stryker-tmp/mutant.jsx",
      ]) {
        yield* write(
          dir,
          file,
          "// oxlint-disable-next-line strict/no-comment"
        );
      }

      for (const args of [[], ["."]]) {
        const result = yield* runCommand(
          "bun",
          [gate, "check-suppressions", ...args],
          dir
        );

        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.deepEqual(
          result.stderr
            .trim()
            .split(/\r?\n/u)
            .map((line) => path.basename(line))
            .toSorted(),
          [
            "agent.mjs:1:1: prohibited suppression",
            "hook.js:1:1: prohibited suppression",
            "other.cts:1:1: prohibited suppression",
            "read.ts:1:1: prohibited suppression",
          ]
        );
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it.live("testing package build and prepack clean stale build artifacts", () =>
  Effect.gen(function* buildArtifacts() {
    const path = yield* Path.Path;
    const dir = yield* scopedTransientDir(path.join(repoRoot, ".cache"));
    const fs = yield* FileSystem.FileSystem;
    yield* fs.copyFile(
      path.join(repoRoot, "packages/testing/package.json"),
      path.join(dir, "package.json")
    );
    yield* write(
      dir,
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { outDir: "dist", types: [] } })
    );
    yield* write(dir, "index.ts", "export const value = 1;");

    for (const script of ["build", "prepack"]) {
      const stale = yield* write(dir, "dist/removed.js", "");
      yield* runChecked("bun", ["run", "--cwd", dir, script]);
      assert.ok(yield* fs.exists(path.join(dir, "dist/index.js")));
      assert.equal(yield* fs.exists(stale), false, script);
    }
  }).pipe(Effect.provide(BunServices.layer))
);

const decode = Schema.decodeSync(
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
  root: string,
  files: Record<string, string>
) {
  const path = yield* Path.Path;
  const dir = yield* scopedTransientDir(path.join(repoRoot, root));

  const paths = [];

  for (const [name, text] of Object.entries(files)) {
    paths.push(yield* write(dir, name, text));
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

  assert.equal(result.stderr, "");
  const { diagnostics, number_of_files } = decode(result.stdout);
  assert.equal(number_of_files, paths.length);
  assert.equal(result.status, diagnostics.length > 0 ? 1 : 0);

  return (file: string) =>
    diagnostics
      .filter(
        (d) => path.resolve(repoRoot, d.filename) === path.join(dir, file)
      )
      .map((d) => d.code);
}, Effect.scoped);

const includes = (codes: readonly string[], ...rules: string[]) => {
  for (const rule of rules) {
    assert.ok(codes.includes(rule), `missing ${rule}: ${codes.join(", ")}`);
  }
};

const times = (count: number, rule: string) =>
  Array.from({ length: count }, () => rule);

const importCount = (codes: readonly string[]) =>
  codes.filter((code) => code === "eslint(no-restricted-imports)").length;

const packageRules = (codes: readonly string[], ...rules: string[]) => {
  assert.deepEqual(
    codes.filter((code) => code.startsWith("package-tests(")).toSorted(),
    rules.map((rule) => `package-tests(${rule})`).toSorted()
  );
};

describe("Oxlint workspace presets", () => {
  it.live(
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

        assert.deepEqual(codes("src/clean.ts"), []);
        includes(
          codes("src/presets.ts"),
          "effect-starter(no-global-this-or-declare-module)",
          "anti-slop-effect(no-manual-tag-comparison)",
          "strict(no-promise-without-catch)",
          "eslint(no-sequences)"
        );
        assert.ok(
          !codes("src/index.ts").includes("strict(no-incidental-facade)")
        );
        includes(codes("src/facade.ts"), "strict(no-incidental-facade)");
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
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

          assert.equal(
            importCount(diagnostics("src/imports.ts")),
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
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
    "keeps test-only checks out of tooling and still rejects diagnostic comments",
    () =>
      Effect.gen(function* tooling() {
        const codes = yield* lint("tooling", {
          "helper.ts": `// @Effect-Diagnostics-next-line globalJson:off
Effect.runPromise(program); vi.mock("service"); Date.now(); it.prop("missing", inputs, check);`,
        });

        packageRules(codes("helper.ts"), "no-effect-diagnostics-comment");
      }).pipe(Effect.provide(BunServices.layer))
  );
});

describe("package test rules", () => {
  it.live(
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

        packageRules(codes("helpers/run.ts"), ...times(7, "no-manual-runner"));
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
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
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

        packageRules(codes("test/scope.ts"), ...times(4, "no-redundant-scope"));
        packageRules(
          codes("test/seed.ts"),
          ...times(6, "require-property-seed")
        );
        packageRules(codes("test/allowed.ts"));
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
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
        assert.equal(importCount(codes("test/imports.ts")), 3);
        assert.equal(importCount(codes("test/imports.oracle.ts")), 2);
        packageRules(
          regular,
          ...shared,
          "no-restricted-dynamic-import",
          "no-manual-runner",
          "require-property-seed",
          "no-redundant-scope"
        );
        packageRules(codes("test/imports.ts"), "no-restricted-dynamic-import");
        packageRules(oracle, ...shared);
        packageRules(codes("vitest.unit.config.mts"));
      }).pipe(Effect.provide(BunServices.layer))
  );
});
