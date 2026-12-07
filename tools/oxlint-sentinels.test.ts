import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import * as Schema from "effect/Schema";

import { validateNodeTap } from "./test-tools.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const oxlintConfig = path.join(repoRoot, "oxlint.config.ts");

const oxlintBinary = path.join(
  repoRoot,
  process.platform === "win32"
    ? "node_modules/.bin/oxlint.exe"
    : "node_modules/.bin/oxlint"
);

const OxlintOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.String,
        filename: Schema.String,
        message: Schema.String,
      })
    ),
    number_of_files: Schema.Finite,
  })
);

interface SentinelOutcome {
  readonly code: number | null;
  readonly diagnostics: readonly string[];
  readonly files: number;
  readonly stderr: string;
}

const runOxlintFixture = (
  relativePath: string,
  content: string
): SentinelOutcome => {
  const target = path.join(repoRoot, relativePath);
  const directory = path.dirname(target);
  const existed = false;
  mkdirSync(directory, { recursive: true });
  writeFileSync(target, content);

  try {
    const result = spawnSync(
      oxlintBinary,
      [
        "--config",
        oxlintConfig,
        "--format",
        "json",
        "--no-ignore",
        "--max-warnings=0",
        target,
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

    const parsed = Schema.decodeSync(OxlintOutputSchema)(result.stdout);

    return {
      code: result.status,
      diagnostics: parsed.diagnostics.map((diagnostic) => diagnostic.code),
      files: parsed.number_of_files,
      stderr: result.stderr,
    };
  } finally {
    if (!existed) {
      rmSync(target, { force: true });
    }
  }
};

const withTempPackageFixture = (
  baseSubdir: string,
  filename: string,
  content: string,
  verify: (outcome: ReturnType<typeof runOxlintFixture>) => void
) => {
  const parent = path.join(repoRoot, baseSubdir);
  mkdirSync(parent, { recursive: true });
  const tempDir = mkdtempSync(path.join(parent, ".oxlint-sentinel-"));

  try {
    const relative = path.relative(repoRoot, path.join(tempDir, filename));
    verify(runOxlintFixture(relative, content));
  } finally {
    rmSync(tempDir, { force: true, recursive: true });
  }
};

describe("oxlint sentinel rules", () => {
  test("passes a clean Effect source file including Schema.TaggedError", () => {
    withTempPackageFixture(
      "packages/core/src",
      "clean.ts",
      [
        'import { Effect, Schema } from "effect";',
        "",
        "export class BadInput extends Schema.TaggedError<",
        "  BadInput,",
        "  { readonly brand: unique symbol }",
        '>()("BadInput", {',
        "  message: Schema.String,",
        "}) {}",
        "",
        'export const run = Effect.fn("Example.run")(function* run(value: string) {',
        '  if (value === "") {',
        '    return yield* new BadInput({ message: "empty" });',
        "  }",
        "",
        "  return value;",
        "});",
        "",
      ].join("\n"),
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.equal(outcome.code, 0, outcome.diagnostics.join(", "));
        assert.deepEqual(outcome.diagnostics, []);
      }
    );
  });

  test("enforces starter, anti-slop-effect, and effect-strict rules in src/", () => {
    const cases: readonly (readonly [
      name: string,
      content: string,
      expectedRule: string,
    ])[] = [
      [
        "global-this.ts",
        "export const read = () => globalThis;\n",
        "effect-starter(no-global-this-or-declare-module)",
      ],
      [
        "manual-tag.ts",
        'export const isOk = (value: { readonly _tag: string }) => value._tag === "Ok";\n',
        "anti-slop-effect(no-manual-tag-comparison)",
      ],
      [
        "throw-new-error.ts",
        'export const make = () => Error("oops");\n',
        "anti-slop-effect(throw-new-error)",
      ],
      [
        "throw-in-gen.ts",
        'import { Effect } from "effect";\n\nexport const run = Effect.gen(function* run() {\n  throw new Error("boom");\n});\n',
        "anti-slop-effect(throw-in-effect-gen)",
      ],
      [
        "promise-without-catch.ts",
        'import { Effect } from "effect";\n\nexport const load = () => Effect.promise(() => Promise.resolve(1));\n',
        "strict(no-promise-without-catch)",
      ],
      [
        "bad-fn-name.ts",
        'import { Effect } from "effect";\n\nexport const run = Effect.fn("run")(function* run() {\n  return yield* Effect.succeed(1);\n});\n',
        "strict(effect-fn-naming-convention)",
      ],
      [
        "native-timer.ts",
        "const wait = setTimeout;\n\nexport const pause = (fn: () => void) => wait(fn, 10);\n",
        "strict(no-native-wait)",
      ],
      [
        "process-slot.ts",
        'const key = Symbol.for("slot");\n\nexport const read = () => (process as Record<symbol, unknown>)[key];\n',
        "strict(no-process-storage-slot)",
      ],
      [
        "platform-service.ts",
        'import fs from "node:fs";\nimport { Effect } from "effect";\n\nexport const read = Effect.sync(() => fs.readFileSync("a", "utf8"));\n',
        "strict(prefer-effect-platform-service)",
      ],
      [
        "misplaced.test.ts",
        "export const value = 1;\n",
        "anti-slop-effect(no-test-code-in-src)",
      ],
      [
        "require-import.ts",
        'const path = require("node:path");\n\nexport const sep = path.sep;\n',
        "typescript(no-require-imports)",
      ],
    ];

    for (const [name, content, expectedRule] of cases) {
      withTempPackageFixture("packages/core/src", name, content, (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(
          outcome.code,
          0,
          `expected ${expectedRule} to fail lint`
        );
        assert.ok(
          outcome.diagnostics.includes(expectedRule),
          `${name}: expected ${expectedRule}, got [${outcome.diagnostics.join(", ")}]`
        );
      });
    }
  });

  test("enforces native-wait and process-control rules across executable test helpers (.mjs)", () => {
    withTempPackageFixture(
      "packages/core/test",
      "helper.mjs",
      "export const pause = () => Promise.withResolvers();\n",
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(outcome.code, 0);
        assert.ok(
          outcome.diagnostics.includes("strict(no-native-wait)"),
          outcome.diagnostics.join(", ")
        );
      }
    );

    withTempPackageFixture(
      "packages/core/test",
      "kill.mjs",
      'export const stop = () => process.kill(-1, "SIGTERM");\n',
      (outcome) => {
        assert.equal(outcome.stderr, "");
        assert.equal(outcome.files, 1);
        assert.notEqual(outcome.code, 0);
        assert.ok(
          outcome.diagnostics.includes(
            "strict(no-manual-test-process-control)"
          ),
          outcome.diagnostics.join(", ")
        );
      }
    );
  });

  test("strict TAP validator rejects stray output, skips, stderr, and zero tests", () => {
    const cleanTap = [
      "TAP version 13",
      "ok 1 - sample",
      "1..1",
      "# tests 1",
      "# suites 0",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
      "# duration_ms 10.0",
    ].join("\n");

    assert.deepEqual(validateNodeTap(0, cleanTap, ""), []);
    assert.ok(validateNodeTap(0, cleanTap, "Warning: stray stderr").length > 0);
    assert.ok(
      validateNodeTap(0, `${cleanTap}\nstray console log`, "").length > 0
    );
    assert.ok(
      validateNodeTap(0, cleanTap.replace("# skipped 0", "# skipped 1"), "")
        .length > 0
    );
    assert.ok(
      validateNodeTap(
        0,
        cleanTap
          .replace("# tests 1", "# tests 0")
          .replace("# pass 1", "# pass 0"),
        ""
      ).length > 0
    );
  });
});
