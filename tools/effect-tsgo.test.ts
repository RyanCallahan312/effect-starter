import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const packageRoot = path.join(repoRoot, "packages/core");
const baseTsconfig = path.join(repoRoot, "tsconfig.base.json");
const packageTestTsconfig = path.join(packageRoot, "tsconfig.test.json");

const tscBinary = path.join(
  repoRoot,
  process.platform === "win32"
    ? "node_modules/.bin/tsc.exe"
    : "node_modules/.bin/tsc"
);

interface Diagnostic {
  readonly code: string;
  readonly column: number;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly rule: string | undefined;
  readonly severity: "error" | "message" | "suggestion" | "warning";
}

const diagnosticPattern =
  /^(?<file>[^(\r\n]+)\((?<line>\d+),(?<column>\d+)\): (?<severity>error|warning|suggestion|message) (?<code>TS\d+): (?<message>.+?)(?: effect\((?<rule>[a-zA-Z0-9]+)\))?$/u;

const parseDiagnostics = (stdout: string): readonly Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = diagnosticPattern.exec(rawLine.trim());

    if (!match?.groups) {
      continue;
    }

    const { code, column, file, line, message, rule, severity } = match.groups;

    if (
      code !== undefined &&
      column !== undefined &&
      file !== undefined &&
      line !== undefined &&
      message !== undefined &&
      (severity === "error" ||
        severity === "warning" ||
        severity === "suggestion" ||
        severity === "message")
    ) {
      diagnostics.push({
        code,
        column: Number(column),
        file,
        line: Number(line),
        message,
        rule,
        severity,
      });
    }
  }

  return diagnostics;
};

const runTsc = (
  extendsConfig: string,
  files: readonly (readonly [relativePath: string, content: string])[]
) => {
  const cacheDir = path.join(packageRoot, ".cache");
  mkdirSync(cacheDir, { recursive: true });
  const dir = mkdtempSync(path.join(cacheDir, "effect-tsgo-witness-"));

  try {
    const relativeFiles: string[] = [];

    for (const [relativePath, content] of files) {
      const target = path.join(dir, relativePath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
      relativeFiles.push(relativePath);
    }

    const tsconfig = path.join(dir, "tsconfig.json");
    writeFileSync(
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

    const result = spawnSync(
      tscBinary,
      ["--noEmit", "--pretty", "false", "-p", tsconfig],
      {
        cwd: repoRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    if (result.error) {
      throw result.error;
    }

    return {
      diagnostics: parseDiagnostics(result.stdout),
      exitCode: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
};

describe("patched effect-tsgo diagnostics", () => {
  test("exits 0 with zero diagnostics on a clean Effect fixture", () => {
    const result = runTsc(baseTsconfig, [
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
    assert.deepEqual(result.diagnostics, []);
  });

  test("enforces core Effect LS error diagnostics", () => {
    const result = runTsc(baseTsconfig, [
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
  });

  test("fails exit code on Effect LS suggestions in base and test configs", () => {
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
      const result = runTsc(config, fixture);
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
  });

  test("enforces src-scoped Effect LS rules and noUncheckedSideEffectImports", () => {
    const srcFixtureDir = mkdtempSync(
      path.join(packageRoot, "src/__tsgo-witness-")
    );

    try {
      const target = path.join(srcFixtureDir, "timing.ts");
      writeFileSync(
        target,
        [
          'import * as Effect from "effect/Effect";',
          "",
          "export const bad = Effect.all([Effect.succeed(1), Effect.succeed(2)]);",
          "export const now = Effect.sync(() => Date.now());",
          "",
        ].join("\n")
      );

      const result = spawnSync(
        tscBinary,
        [
          "--noEmit",
          "--pretty",
          "false",
          "-p",
          path.join(packageRoot, "tsconfig.json"),
        ],
        {
          cwd: repoRoot,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      if (result.error) {
        throw result.error;
      }

      const diagnostics = parseDiagnostics(result.stdout);
      assert.notEqual(result.status, 0);
      assert.ok(
        diagnostics.some(
          (diagnostic) =>
            diagnostic.rule === "missingConcurrencyOption" &&
            diagnostic.severity === "error"
        ),
        result.stdout
      );
      assert.ok(
        diagnostics.some(
          (diagnostic) =>
            diagnostic.rule === "globalDateInEffect" &&
            diagnostic.severity === "error"
        ),
        result.stdout
      );
    } finally {
      rmSync(srcFixtureDir, { force: true, recursive: true });
    }

    const sideEffect = runTsc(baseTsconfig, [
      ["side-effect.ts", 'import "./does-not-exist.ts";\n'],
    ]);

    assert.notEqual(sideEffect.exitCode, 0);
    assert.ok(
      sideEffect.diagnostics.some((diagnostic) => diagnostic.code === "TS2882"),
      sideEffect.stdout
    );
  });
});
