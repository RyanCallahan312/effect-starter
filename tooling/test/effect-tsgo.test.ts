import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, Path, Schema } from "effect";

import { encodeJson, repoRoot, runCommand, writeFile } from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const decodeDiagnostic = Schema.decodeUnknownEffect(
  Schema.Struct({
    code: Schema.String,
    file: Schema.String,
    rule: Schema.UndefinedOr(Schema.String),
    severity: Schema.Literals(["error", "message", "suggestion", "warning"]),
  })
);

const diagnosticPattern =
  /^(?<file>.+)\(\d+,\d+\): (?<severity>error|warning|suggestion|message) (?<code>TS\d+): .+?(?: effect\((?<rule>[a-zA-Z0-9]+)\))?$/gmu;

const parseDiagnostics = Effect.fnUntraced(function* parseDiagnostics(
  stdout: string
) {
  const diagnostics = [];

  for (const match of stdout.matchAll(diagnosticPattern)) {
    diagnostics.push(yield* decodeDiagnostic(match.groups));
  }

  return diagnostics;
});

const compile = Effect.fnUntraced(function* compile(tsconfig: string) {
  const result = yield* runCommand("bun", [
    "run",
    "tsrs",
    "--noEmit",
    "--pretty",
    "false",
    "-p",
    tsconfig,
  ]);

  return {
    diagnostics: yield* parseDiagnostics(result.stdout),
    exitCode: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
});

const baseTsconfig = "tsconfig.base.json";
const packageTestTsconfig = "packages/testing/tsconfig.test.json";

const runTsrs = Effect.fnUntraced(function* runTsrs(
  extendsConfig: string,
  files: readonly (readonly [relativePath: string, content: string])[],
  parentDir?: string
) {
  const path = yield* Path.Path;
  const root = yield* repoRoot();

  const dir = yield* scopedTransientDir(parentDir ?? path.join(root, ".cache"));

  const relativeFiles: string[] = [];

  for (const [relativePath, content] of files) {
    yield* writeFile(dir, relativePath, content);
    relativeFiles.push(relativePath);
  }

  const tsconfig = yield* writeFile(
    dir,
    "tsconfig.json",
    yield* encodeJson({
      compilerOptions: {
        composite: false,
        incremental: false,
        noEmit: true,
        rootDir: dir,
      },
      extends: path.join(root, extendsConfig),
      files: relativeFiles,
      include: [],
    })
  );

  return yield* compile(tsconfig);
}, Effect.scoped);

layer(BunServices.layer, { excludeTestServices: true })(
  "patched effect-tsgo diagnostics",
  (it) => {
    it.effect("exits 0 with zero diagnostics on a clean Effect fixture", () =>
      Effect.gen(function* clean() {
        const result = yield* runTsrs(baseTsconfig, [
          [
            "clean.ts",
            [
              'export { Component } from "effect/ui";',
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

        expect(result.exitCode, result.stdout + result.stderr).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe("");
      })
    );

    it.effect("enforces core Effect LS error diagnostics", () =>
      Effect.gen(function* core() {
        const result = yield* runTsrs(baseTsconfig, [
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

        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toBe("");

        const rules = new Map(
          result.diagnostics
            .filter((diagnostic) => diagnostic.rule !== undefined)
            .map((diagnostic) => [diagnostic.rule, diagnostic])
        );

        expect(rules.get("unknownInEffectCatch")?.severity).toBe("error");
        expect(rules.get("globalErrorInEffectFailure")?.severity).toBe("error");
        expect(rules.get("missingEffectContext")?.severity).toBe("error");
      })
    );

    it.effect(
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
            const result = yield* runTsrs(config, fixture);
            expect(
              result.exitCode,
              `expected suggestion to fail exit code for ${config}`
            ).not.toBe(0);
            expect(result.stderr).toBe("");
            expect(result.diagnostics.length, result.stdout).toBe(1);
            expect(result.diagnostics[0]?.severity).toBe("suggestion");
            expect(result.diagnostics[0]?.rule).toBe("schemaStructWithTag");
          }
        })
    );

    it.effect(
      "enforces concurrency globally and platform diagnostics only in src",
      () =>
        Effect.gen(function* concurrency() {
          const path = yield* Path.Path;
          const root = yield* repoRoot();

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
            const result = yield* runTsrs(
              packageTestTsconfig,
              [[file, timing]],
              parent
            );

            expect(result.exitCode).not.toBe(0);
            expect(result.stderr).toBe("");
            expect(
              result.diagnostics.every(
                ({ rule, severity }) =>
                  rule !== undefined && severity === "error"
              ),
              result.stdout
            ).toBe(true);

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

          expect(yield* rulesFor("test/timing.ts")).toEqual(new Set(shared));

          expect(
            yield* rulesFor("src/timing.ts", path.join(root, "apps"))
          ).toEqual(new Set(source));
          expect(
            yield* rulesFor("src/timing.ts", path.join(root, "packages"))
          ).toEqual(new Set([...source, "strictEffectProvide"]));
          expect(
            yield* rulesFor("nested/src/timing.ts", path.join(root, "packages"))
          ).toEqual(new Set([...source, "strictEffectProvide"]));
        })
    );

    it.effect("enforces noUncheckedSideEffectImports", () =>
      Effect.gen(function* sideEffects() {
        const sideEffect = yield* runTsrs(baseTsconfig, [
          ["side-effect.ts", 'import "./does-not-exist.ts";\n'],
        ]);

        expect(sideEffect.exitCode).not.toBe(0);
        expect(sideEffect.stderr).toBe("");
        expect(
          sideEffect.diagnostics.some(
            (diagnostic) => diagnostic.code === "TS2882"
          ),
          sideEffect.stdout
        ).toBe(true);
      })
    );
  }
);
