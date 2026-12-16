import assert from "node:assert/strict";

import { BunServices } from "@effect/platform-bun";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { repoRoot, runCommand } from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const baseTsconfig = `${repoRoot}/tsconfig.base.json`;
const packageTestTsconfig = `${repoRoot}/packages/testing/tsconfig.test.json`;

const Diagnostic = Schema.Struct({
  code: Schema.String,
  file: Schema.String,
  rule: Schema.UndefinedOr(Schema.String),
  severity: Schema.Literals(["error", "message", "suggestion", "warning"]),
});

const diagnosticPattern =
  /^(?<file>.+)\(\d+,\d+\): (?<severity>error|warning|suggestion|message) (?<code>TS\d+): .+?(?: effect\((?<rule>[a-zA-Z0-9]+)\))?$/gmu;

const parseDiagnostics = (stdout: string) =>
  Array.from(stdout.matchAll(diagnosticPattern), (match) =>
    Schema.decodeUnknownSync(Diagnostic)(match.groups)
  );

const compile = Effect.fnUntraced(function* compile(tsconfig: string) {
  const result = yield* runCommand("bun", [
    "run",
    "tsc",
    "--noEmit",
    "--pretty",
    "false",
    "-p",
    tsconfig,
  ]);

  return {
    diagnostics: parseDiagnostics(result.stdout),
    exitCode: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
});

const runTsc = Effect.fnUntraced(function* runTsc(
  extendsConfig: string,
  files: readonly (readonly [relativePath: string, content: string])[],
  parentDir?: string
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const dir = yield* scopedTransientDir(
    parentDir ?? path.join(repoRoot, ".cache")
  );

  const relativeFiles: string[] = [];

  for (const [relativePath, content] of files) {
    const target = path.join(dir, relativePath);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
    relativeFiles.push(relativePath);
  }

  const tsconfig = path.join(dir, "tsconfig.json");
  yield* fs.writeFileString(
    tsconfig,
    JSON.stringify(
      {
        compilerOptions: {
          composite: false,
          incremental: false,
          noEmit: true,
          rootDir: dir,
        },
        extends: extendsConfig,
        files: relativeFiles,
        include: [],
      },
      null,
      2
    )
  );

  return yield* compile(tsconfig);
}, Effect.scoped);

describe("patched effect-tsgo diagnostics", () => {
  it.live("exits 0 with zero diagnostics on a clean Effect fixture", () =>
    Effect.gen(function* clean() {
      const result = yield* runTsc(baseTsconfig, [
        [
          "clean.ts",
          [
            'import * as Effect from "effect/Effect";',
            'import * as Schema from "effect/Schema";',
            "",
            "export class InvalidInput extends Schema.TaggedError<",
            "  InvalidInput,",
            "  { readonly brand: unique symbol }",
            '>()("InvalidInput", {',
            "  reason: Schema.String,",
            "}) {}",
            "",
            'export const double = Effect.fn("Example.double")(function* (value: number) {',
            "  if (!Number.isFinite(value)) {",
            '    return yield* new InvalidInput({ reason: "not finite" });',
            "  }",
            "",
            "  return value * 2;",
            "});",
            "",
          ].join("\n"),
        ],
      ]);

      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, "");
    }).pipe(Effect.provide(BunServices.layer))
  );

  it.live("enforces core Effect LS error diagnostics", () =>
    Effect.gen(function* core() {
      const result = yield* runTsc(baseTsconfig, [
        [
          "violations.ts",
          [
            'import * as Context from "effect/Context";',
            'import * as Effect from "effect/Effect";',
            "",
            "class MissingService extends Context.Service<",
            "  MissingService,",
            "  { readonly value: Effect.Effect<string> }",
            '>()("app/MissingService") {}',
            "",
            "export const untypedCatch = Effect.try({",
            "  try: () => 1,",
            "  catch: (cause) => cause,",
            "});",
            "",
            'export const rawError = Effect.fail(new Error("boom"));',
            "",
            "export const missingContext: Effect.Effect<string> = Effect.gen(function* () {",
            "  const service = yield* MissingService;",
            "  return yield* service.value;",
            "});",
            "",
          ].join("\n"),
        ],
      ]);

      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stderr, "");

      const rules = new Map(
        result.diagnostics
          .filter((diagnostic) => diagnostic.rule !== undefined)
          .map((diagnostic) => [diagnostic.rule, diagnostic])
      );

      assert.equal(rules.get("unknownInEffectCatch")?.severity, "error");
      assert.equal(rules.get("globalErrorInEffectFailure")?.severity, "error");
      assert.equal(rules.get("missingEffectContext")?.severity, "error");
    }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
    "fails exit code on Effect LS suggestions in base and test configs",
    () =>
      Effect.gen(function* suggestions() {
        const fixture: readonly (readonly [string, string])[] = [
          [
            "tagged-struct.ts",
            [
              'import * as Schema from "effect/Schema";',
              "",
              "export const Tagged = Schema.Struct({",
              '  _tag: Schema.Literal("Example"),',
              "  value: Schema.String,",
              "});",
              "",
            ].join("\n"),
          ],
        ];

        for (const config of [baseTsconfig, packageTestTsconfig]) {
          const result = yield* runTsc(config, fixture);
          assert.notEqual(
            result.exitCode,
            0,
            `expected suggestion to fail exit code for ${config}`
          );
          assert.equal(result.stderr, "");
          assert.equal(result.diagnostics.length, 1, result.stdout);
          assert.equal(result.diagnostics[0]?.severity, "suggestion");
          assert.equal(result.diagnostics[0]?.rule, "schemaStructWithTag");
        }
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
    "enforces concurrency globally and platform diagnostics only in src",
    () =>
      Effect.gen(function* concurrency() {
        const path = yield* Path.Path;

        const timing = [
          'import * as Effect from "effect/Effect";',
          'import * as Layer from "effect/Layer";',
          'import * as Context from "effect/Context";',
          'class ClockName extends Context.Service<ClockName, string>()("ClockName") {}',
          'const live = Layer.succeed(ClockName, "local");',
          "export const local = Effect.provide(Effect.service(ClockName), live);",
          "export const bad = Effect.all([Effect.succeed(1), Effect.succeed(2)]);",
          "export const now = Effect.sync(() => Date.now());",
          'export const platform = process.env["PLATFORM"];',
          "console.log(Date.now());",
        ].join("\n");

        const rulesFor = Effect.fnUntraced(function* rulesFor(
          file: string,
          parent?: string
        ) {
          const result = yield* runTsc(
            packageTestTsconfig,
            [[file, timing]],
            parent
          );

          assert.notEqual(result.exitCode, 0);
          assert.equal(result.stderr, "");
          assert.ok(
            result.diagnostics.every(
              ({ rule, severity }) => rule !== undefined && severity === "error"
            ),
            result.stdout
          );

          return new Set(result.diagnostics.map(({ rule }) => rule));
        });

        const shared = ["missingConcurrencyOption"];

        const source = [
          ...shared,
          "globalDateInEffect",
          "globalDate",
          "globalConsole",
          "processEnv",
        ];

        assert.deepEqual(yield* rulesFor("test/timing.ts"), new Set(shared));

        assert.deepEqual(
          yield* rulesFor("src/timing.ts", path.join(repoRoot, "apps")),
          new Set(source)
        );
        assert.deepEqual(
          yield* rulesFor("src/timing.ts", path.join(repoRoot, "packages")),
          new Set([...source, "strictEffectProvide"])
        );
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live("enforces noUncheckedSideEffectImports", () =>
    Effect.gen(function* sideEffects() {
      const sideEffect = yield* runTsc(baseTsconfig, [
        ["side-effect.ts", 'import "./does-not-exist.ts";\n'],
      ]);

      assert.notEqual(sideEffect.exitCode, 0);
      assert.equal(sideEffect.stderr, "");
      assert.ok(
        sideEffect.diagnostics.some(
          (diagnostic) => diagnostic.code === "TS2882"
        ),
        sideEffect.stdout
      );
    }).pipe(Effect.provide(BunServices.layer))
  );
});
