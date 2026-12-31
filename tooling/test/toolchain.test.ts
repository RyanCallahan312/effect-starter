import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import {
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Result,
  Schema,
} from "effect";

import {
  isShimPath,
  parseSemver,
  satisfiesNodeFloor,
} from "../src/commands/doctor.ts";
import { retryCleanup } from "../src/runtime/clean-retry.ts";
import { encodeJson, repoRoot, runCommand, writeFile } from "./helpers.ts";

const decodeFixtureManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      packageManager: Schema.String,
      overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      scripts: Schema.Record(Schema.String, Schema.String),
      catalogs: Schema.Record(
        Schema.String,
        Schema.Record(Schema.String, Schema.String)
      ),
      devDependencies: Schema.Record(Schema.String, Schema.String),
    })
  )
);

const fixtureManifest = (bunVersion: string) => ({
  name: "toolchain-fixture",
  private: true,
  packageManager: `bun@${bunVersion}`,
  scripts: { check: "bun run check", test: "strict-vitest" },
  devDependencies: {
    effect: "catalog:effect",
    "@effect/platform-bun": "catalog:effect",
    "@types/bun": "catalog:typescript",
  },
  catalogs: {
    effect: {
      effect: "4.2.1",
      "@effect/platform-bun": "4.2.1",
    },
    typescript: {
      tsrs: "7.1.0",
      "@effect/tsgo": "0.79.0",
      "@types/bun": bunVersion,
    },
    testing: {
      vitest: "5.1.2",
      "@effect/vitest": "4.2.1",
    },
  },
});

const scopedTempDir = Effect.fnUntraced(function* scopedTempDir(
  prefix: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.acquireRelease(
    fs.makeTempDirectory({ prefix }),
    (directory) => {
      const remove = () =>
        fs.remove(directory, { force: true, recursive: true });

      return Effect.gen(function* cleanupTempDir() {
        const initial = yield* Effect.result(remove());

        if (Result.isFailure(initial)) {
          yield* retryCleanup(Redacted.make(initial.failure), remove).pipe(
            Effect.ignore
          );
        }
      });
    }
  );
});

const runCli = Effect.fnUntraced(function* runCli(
  cwd: string,
  args: readonly string[]
) {
  const paths = yield* Path.Path;
  const cli = paths.join(yield* repoRoot(), "tooling/src/cli.ts");

  return yield* runCommand(process.execPath, [cli, ...args], { cwd });
});

const readText = Effect.fnUntraced(function* readText(
  directory: string,
  relativePath: string
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

  return yield* fs.readFileString(paths.join(directory, relativePath));
});

const writeFixture = Effect.fnUntraced(function* writeFixture(
  directory: string,
  options: {
    readonly manifest: Record<string, Schema.Json>;
    readonly mise: string;
    readonly readme: string;
  }
) {
  yield* writeFile(
    directory,
    "package.json",
    yield* encodeJson(options.manifest)
  );
  yield* writeFile(directory, "mise.toml", options.mise);
  yield* writeFile(directory, "README.md", options.readme);
});

const task = (name: string) => `bun "${name}.ts"`;

const verificationFixture = Effect.fnUntraced(function* verificationFixture(
  failures: readonly string[] = []
) {
  const directory = yield* scopedTempDir("starter-fix-");

  const probe = (name: string) => `
    import { appendFileSync } from "node:fs";
    appendFileSync("calls.txt", "${name}\\n");
    console.log("detail:${name}");
    process.exit(${failures.includes(name) ? 1 : 0});
  `;

  yield* writeFile(
    directory,
    "package.json",
    yield* encodeJson({
      private: true,
      workspaces: ["packages/*"],
      scripts: { oxfmt: task("format"), oxlint: task("lint") },
    })
  );

  for (const name of ["format", "lint"]) {
    yield* writeFile(directory, `${name}.ts`, probe(name));
  }

  for (const dir of ["one", "two", "missing"]) {
    const base = `packages/${dir}`;
    yield* writeFile(
      directory,
      `${base}/package.json`,
      yield* encodeJson({
        name: `@fixture/${dir}`,
        scripts:
          dir === "missing"
            ? { typecheck: task("types") }
            : { typecheck: task("types"), test: task("specs") },
      })
    );
    yield* writeFile(directory, `${base}/src/a.ts`, "export const a = 1;\n");
    yield* writeFile(directory, `${base}/src/b.ts`, "export const b = 2;\n");
    yield* writeFile(directory, `${base}/types.ts`, probe("types"));
    yield* writeFile(directory, `${base}/specs.ts`, probe("specs"));
  }

  return directory;
});

const staleSkill = [
  "# Installed Effect 4 API Reference",
  "",
  "- Runtime and test runner: `bun@1.4.0` and `vitest@5.1.2`.",
  "- Toolchain: TypeScript 7.0.2 and `@effect/tsgo@0.76.2`; run the installed `tsc`.",
  "",
].join("\n");

const staleReadme = [
  "# Fixture",
  "",
  "Toolchain pins: `bun@1.4.0`, `tsrs@7.0.2`, `@effect/tsgo@0.76.2`, `effect@4.2.0`, and `@effect/platform-bun@4.0.0`.",
  "Keep unrelated text, and do not rewrite `@types/bun@1.4.0` as a bun pin.",
  "",
].join("\n");

const staleMise = [
  "[env]",
  'FIXTURE = "yes"',
  "",
  "[tools]",
  'node = "24.0.0"',
  'bun = "1.4.0" # keep comment',
  "",
].join("\n");

layer(BunServices.layer, { excludeTestServices: true })(
  "toolchain synchronization and doctor",
  (it) => {
    it.effect(
      "sync updates derived pins, respects read-only skill docs, and check detects drift",
      () =>
        Effect.gen(function* syncAndCheck() {
          const directory = yield* scopedTempDir("starter-toolchain-");

          const manifest = fixtureManifest("1.5.0");

          manifest.catalogs.effect["@effect/platform-bun"] = "4.0.0";
          manifest.catalogs.typescript["@types/bun"] = "1.4.0";
          manifest.catalogs.testing["@effect/vitest"] = "4.0.0";

          yield* writeFixture(directory, {
            manifest,
            mise: staleMise,
            readme: staleReadme,
          });
          yield* writeFile(
            directory,
            ".agents/skills/effect-ts/references/installed-version.md",
            staleSkill
          );

          const beforeCheck = yield* runCli(directory, [
            "toolchain-sync",
            "--check",
          ]);

          expect(beforeCheck.status).toBe(1);
          expect(beforeCheck.stdout).toBe("");
          expect(beforeCheck.stderr).toContain("Toolchain drift detected:");
          expect(beforeCheck.stderr).toContain("mise.toml");
          expect(beforeCheck.stderr).toContain("package.json");
          expect(beforeCheck.stderr).toContain("README.md");
          expect(beforeCheck.stderr).not.toContain("installed-version.md");

          const unchangedPackage = yield* readText(directory, "package.json");
          expect(unchangedPackage).toBe(yield* encodeJson(manifest));

          const synced = yield* runCli(directory, ["toolchain-sync"]);

          expect(synced.status, synced.stderr).toBe(0);
          expect(synced.stderr).toBe("");
          expect(synced.stdout).toContain("Updated toolchain files:");

          const decoded = yield* decodeFixtureManifest(
            yield* readText(directory, "package.json")
          );

          const { catalogs } = decoded;

          expect(decoded.packageManager).toBe("bun@1.5.0");
          expect(decoded.scripts).toEqual({
            check: "bun run check",
            test: "strict-vitest",
          });
          expect(decoded.devDependencies).toEqual({
            effect: "catalog:effect",
            "@effect/platform-bun": "catalog:effect",
            "@types/bun": "catalog:typescript",
          });
          expect(catalogs["typescript"]).toEqual({
            tsrs: "7.1.0",
            "@effect/tsgo": "0.79.0",
            "@types/bun": "1.5.0",
          });
          expect(catalogs["effect"]).toEqual({
            effect: "4.2.1",
            "@effect/platform-bun": "4.2.1",
          });
          expect(catalogs["testing"]).toEqual({
            vitest: "5.1.2",
            "@effect/vitest": "4.2.1",
          });

          const mise = yield* readText(directory, "mise.toml");
          expect(mise).toBe(
            [
              "[env]",
              'FIXTURE = "yes"',
              "",
              "[tools]",
              'node = "24.0.0"',
              'bun = "1.5.0" # keep comment',
              "",
            ].join("\n")
          );

          const readme = yield* readText(directory, "README.md");
          expect(readme).toContain(
            "Toolchain pins: `bun@1.5.0`, `tsrs@7.1.0`, `@effect/tsgo@0.79.0`, `effect@4.2.1`, and `@effect/platform-bun@4.2.1`."
          );
          expect(readme).toContain(
            "Keep unrelated text, and do not rewrite `@types/bun@1.4.0` as a bun pin."
          );

          expect(
            yield* readText(
              directory,
              ".agents/skills/effect-ts/references/installed-version.md"
            )
          ).toBe(staleSkill);

          const afterCheck = yield* runCli(directory, [
            "toolchain-sync",
            "--check",
          ]);

          expect(afterCheck.status, afterCheck.stderr).toBe(0);
          expect(afterCheck.stderr).toBe("");
          expect(afterCheck.stdout).toContain("Toolchain pins are in sync.");

          const syncedPackage = yield* readText(directory, "package.json");

          const secondWrite = yield* runCli(directory, ["toolchain-sync"]);

          expect(secondWrite.status).toBe(0);
          expect(secondWrite.stderr).toBe("");
          expect(secondWrite.stdout).toContain("Toolchain pins are in sync.");
          expect(yield* readText(directory, "package.json")).toBe(
            syncedPackage
          );
        })
    );

    it.effect(
      "check accepts minimal canonical pins without reformatting the manifest",
      () =>
        Effect.gen(function* canonicalCheck() {
          const directory = yield* scopedTempDir("starter-toolchain-");

          const manifest = fixtureManifest("1.5.0");

          const manifestText = yield* encodeJson(manifest);

          yield* writeFixture(directory, {
            manifest,
            mise: '[tools]\nbun = "1.5.0"\n',
            readme:
              "Pins: `bun@1.5.0`, `tsrs@7.1.0`, `@effect/tsgo@0.79.0`, `effect@4.2.1`.\n",
          });

          const check = yield* runCli(directory, ["toolchain-sync", "--check"]);

          expect(check.status, check.stderr).toBe(0);
          expect(check.stderr).toBe("");
          expect(yield* readText(directory, "package.json")).toBe(manifestText);

          const write = yield* runCli(directory, ["toolchain-sync"]);

          expect(write.status).toBe(0);
          expect(write.stderr).toBe("");
          expect(write.stdout).toContain("Toolchain pins are in sync.");
          expect(yield* readText(directory, "package.json")).toBe(manifestText);
        })
    );

    it.effect(
      "sync creates a missing mise.toml and adds a missing @types/bun pin",
      () =>
        Effect.gen(function* createMissing() {
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;

          const directory = yield* scopedTempDir("starter-toolchain-");

          const manifest = fixtureManifest("1.5.0");

          const withoutTypesBun = {
            ...manifest,
            catalogs: {
              ...manifest.catalogs,
              typescript: {
                tsrs: manifest.catalogs.typescript.tsrs,
                "@effect/tsgo": manifest.catalogs.typescript["@effect/tsgo"],
              },
            },
          };

          yield* writeFile(
            directory,
            "package.json",
            yield* encodeJson(withoutTypesBun)
          );

          const check = yield* runCli(directory, ["toolchain-sync", "--check"]);

          expect(check.status).toBe(1);
          expect(check.stderr).toContain("mise.toml");
          expect(check.stderr).toContain("@types/bun: missing -> 1.5.0");

          const write = yield* runCli(directory, ["toolchain-sync"]);

          expect(write.status, write.stderr).toBe(0);
          expect(write.stderr).toBe("");
          expect(yield* readText(directory, "mise.toml")).toBe(
            '[tools]\nbun = "1.5.0"\n'
          );

          const decoded = yield* decodeFixtureManifest(
            yield* readText(directory, "package.json")
          );

          expect(decoded.catalogs["typescript"]?.["@types/bun"]).toBe("1.5.0");

          expect(yield* fs.exists(paths.join(directory, "README.md"))).toBe(
            false
          );
        })
    );

    it.effect(
      "doctor passes when the running Bun matches mise and packageManager",
      () =>
        Effect.gen(function* doctorPass() {
          const actual = process.versions.bun;
          expect(actual).toBeDefined();

          if (actual === undefined) {
            return;
          }

          const directory = yield* scopedTempDir("starter-toolchain-");

          yield* writeFixture(directory, {
            manifest: fixtureManifest(actual),
            mise: `[tools]\nbun = "${actual}"\n`,
            readme: "",
          });

          const result = yield* runCli(directory, ["doctor"]);

          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).toBe("");
          expect(result.stdout).toContain("Toolchain doctor passed");
          expect(result.stdout).toContain(`Bun ${actual}`);
        })
    );

    it.effect(
      "doctor explains runtime mismatch with mise trust and worktree guidance",
      () =>
        Effect.gen(function* doctorMismatch() {
          const actual = process.versions.bun;
          expect(actual).toBeDefined();

          if (actual === undefined) {
            return;
          }

          const directory = yield* scopedTempDir("starter-toolchain-");

          yield* writeFixture(directory, {
            manifest: fixtureManifest("1.0.0"),
            mise: '[tools]\nbun = "1.0.0"\n',
            readme: "",
          });

          const result = yield* runCli(directory, ["doctor"]);

          expect(result.status).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain(
            `Bun runtime mismatch: running Bun ${actual}`
          );
          expect(result.stderr).toContain("1.0.0");
          expect(result.stderr).toContain("mise trust");
          expect(result.stderr).toContain("worktree");
          expect(result.stderr).toContain("mise exec -- bun --version");
        })
    );

    it.effect(
      "doctor reports disagreeing pins with toolchain sync guidance",
      () =>
        Effect.gen(function* doctorPinsDisagree() {
          const actual = process.versions.bun;
          expect(actual).toBeDefined();

          if (actual === undefined) {
            return;
          }

          const directory = yield* scopedTempDir("starter-toolchain-");

          yield* writeFixture(directory, {
            manifest: fixtureManifest(actual),
            mise: '[tools]\nbun = "1.0.0"\n',
            readme: "",
          });

          const result = yield* runCli(directory, ["doctor"]);

          expect(result.status).toBe(1);
          expect(result.stderr).toContain("Toolchain pins disagree");
          expect(result.stderr).toContain("bun run toolchain:sync");
          expect(result.stderr).toContain("mise trust");
        })
    );

    it.effect(
      "sync aligns overrides.effect and @effect/sql-sqlite-{bun,node} integration pins",
      () =>
        Effect.gen(function* syncOverridesAndSqlite() {
          const directory = yield* scopedTempDir("starter-toolchain-");

          const base = fixtureManifest("1.5.0");

          const manifest = {
            ...base,
            overrides: { effect: "4.0.0" },
            catalogs: {
              ...base.catalogs,
              effect: {
                ...base.catalogs.effect,
                "@effect/sql-sqlite-bun": "4.0.0",
                "@effect/sql-sqlite-node": "4.0.0",
              },
            },
          };

          yield* writeFixture(directory, {
            manifest,
            mise: '[tools]\nbun = "1.5.0"\n',
            readme: "",
          });

          const check = yield* runCli(directory, ["toolchain-sync", "--check"]);
          expect(check.status).toBe(1);
          expect(check.stderr).toContain("overrides.effect: 4.0.0 -> 4.2.1");
          expect(check.stderr).toContain(
            "@effect/sql-sqlite-bun: 4.0.0 -> 4.2.1"
          );
          expect(check.stderr).toContain(
            "@effect/sql-sqlite-node: 4.0.0 -> 4.2.1"
          );

          const synced = yield* runCli(directory, ["toolchain-sync"]);
          expect(synced.status, synced.stderr).toBe(0);

          const decoded = yield* decodeFixtureManifest(
            yield* readText(directory, "package.json")
          );

          expect(decoded.overrides?.["effect"]).toBe("4.2.1");
          expect(decoded.catalogs["effect"]?.["@effect/sql-sqlite-bun"]).toBe(
            "4.2.1"
          );
          expect(decoded.catalogs["effect"]?.["@effect/sql-sqlite-node"]).toBe(
            "4.2.1"
          );
        })
    );

    it.effect(
      "doctor helpers validate Node >=24.13.1 floor and detect shim paths",
      () =>
        Effect.sync(() => {
          expect(parseSemver("v24.13.1")).toEqual(
            Option.some({ major: 24, minor: 13, patch: 1 })
          );
          expect(satisfiesNodeFloor("v24.13.1")).toBe(true);
          expect(satisfiesNodeFloor("v24.24.0")).toBe(true);
          expect(satisfiesNodeFloor("v26.0.0")).toBe(true);
          expect(satisfiesNodeFloor("v24.13.0")).toBe(false);
          expect(satisfiesNodeFloor("v22.19.0")).toBe(false);
          expect(satisfiesNodeFloor("invalid")).toBe(false);
          expect(
            isShimPath("C:\\Users\\user\\AppData\\Local\\mise\\shims\\bun.cmd")
          ).toBe(true);
          expect(isShimPath("/home/user/.local/share/mise/shims/bun")).toBe(
            true
          );
          expect(
            isShimPath(
              "C:\\Users\\user\\AppData\\Local\\mise\\installs\\bun\\1.5.0\\bin\\bun.exe"
            )
          ).toBe(false);
        })
    );

    it.effect(
      "fix --verify formats first, then checks each named workspace only once",
      () =>
        Effect.gen(function* checkSelectedWorkspaces() {
          const cwd = yield* verificationFixture();

          const result = yield* runCli(cwd, [
            "fix",
            "--verify",
            "packages/one/src/a.ts",
            "./packages/one/src/b.ts",
            "packages/two/",
          ]);

          expect(result.status, result.stderr).toBe(0);
          expect(yield* readText(cwd, "calls.txt")).toBe(
            "format\nlint\nformat\n"
          );

          for (const pkg of ["one", "two"]) {
            const calls = yield* readText(cwd, `packages/${pkg}/calls.txt`);
            expect(calls.trim().split("\n").toSorted()).toEqual([
              "specs",
              "types",
            ]);
            expect(result.stdout).toContain(`packages/${pkg} typecheck`);
            expect(result.stdout).toContain(`packages/${pkg} test`);
          }

          expect(result.stdout).not.toContain("detail:");
          expect(result.stderr).toBe("");
        })
    );

    it.effect(
      "fix --verify reports failing checks together even when lint fails",
      () =>
        Effect.gen(function* checkAllDiagnostics() {
          const cwd = yield* verificationFixture(["lint", "types", "specs"]);

          const result = yield* runCli(cwd, [
            "fix",
            "--verify",
            "packages/one",
          ]);

          expect(result.status).toBe(1);
          expect(yield* readText(cwd, "calls.txt")).toBe(
            "format\nlint\nformat\n"
          );

          for (const step of ["lint", "types", "specs"]) {
            expect(result.stdout + result.stderr).toContain(`detail:${step}`);
          }
        })
    );

    it.effect(
      "fix --verify propagates lint or typecheck failure alone and stops at broken formatting",
      () =>
        Effect.gen(function* checkEachFailure() {
          for (const name of ["lint", "types", "format"]) {
            const cwd = yield* verificationFixture([name]);

            const result = yield* runCli(cwd, [
              "fix",
              "--verify",
              "packages/one",
            ]);

            expect(result.status).toBe(1);
            expect(result.stderr + result.stdout).toContain(`detail:${name}`);

            if (name === "format") {
              expect(yield* readText(cwd, "calls.txt")).toBe("format\n");
              expect(result.stdout).not.toContain("packages/one test");
            } else {
              expect(result.stdout).toContain("packages/one test: passed");
            }
          }
        })
    );

    it.effect(
      "fix --verify fails on a test-only failure; ordinary fix never runs package scripts",
      () =>
        Effect.gen(function* checkTestOnlyFailure() {
          const cwd = yield* verificationFixture(["specs"]);
          const normal = yield* runCli(cwd, ["fix", "packages/one"]);
          expect(normal.status, normal.stderr).toBe(0);
          expect(normal.stdout).toContain("detail:format");

          const verified = yield* runCli(cwd, [
            "fix",
            "--verify",
            "packages/one",
          ]);

          expect(verified.status).toBe(1);
          expect(verified.stderr).toContain("detail:specs");
          expect(verified.stdout).toContain("packages/one typecheck");
          const calls = yield* readText(cwd, "packages/one/calls.txt");
          expect(calls.trim().split("\n").toSorted()).toEqual([
            "specs",
            "types",
          ]);
        })
    );

    it.effect(
      "fix --verify validates all owners and scripts before touching any file",
      () =>
        Effect.gen(function* checkInvalidTargets() {
          const cwd = yield* verificationFixture();
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;

          for (const targets of [
            [],
            ["package.json"],
            ["packages/one", "packages/missing"],
            ["packages/one/absent.ts"],
          ]) {
            const result = yield* runCli(cwd, ["fix", "--verify", ...targets]);
            expect(result.status).toBe(1);
            expect(result.stderr).toContain("fix --verify");
          }

          expect(yield* fs.exists(paths.join(cwd, "calls.txt"))).toBe(false);
        })
    );

    it.effect(
      "lookup-api separates migration hints from declarations and keeps misses fatal",
      () =>
        Effect.gen(function* lookupRecovery() {
          const root = yield* repoRoot();

          const result = yield* runCli(root, [
            "lookup-api",
            "Array.partitionMap",
            "Effect.forEach",
            "Array.partitionFilter",
            "Exit.isInterrupted",
            "Exit.hasInterruptsOnly",
            "Encoding.decodeUtf8",
            "Fiber.interruptFork",
            "Schema.isLengthBetween",
            "Statement.withTransformer",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout.match(/^effect\/\S+ :: \w+ \w+/gmu)).toEqual([
            "effect/Effect :: const forEach",
          ]);
          expect(result.stdout).not.toContain("Try:");
          expect(result.stderr).toContain(
            "No Effect API declaration matched: Array.partitionMap, Array.partitionFilter, Exit.isInterrupted, Exit.hasInterruptsOnly, Encoding.decodeUtf8, Fiber.interruptFork, Schema.isLengthBetween, Statement.withTransformer."
          );
          expect(result.stderr.match(/Array\.partition\(/gu)).toHaveLength(1);
          expect(result.stderr).toContain("Exit.hasInterrupts(exit)");
          expect(result.stderr).toContain(
            "Cause.hasInterruptsOnly(exit.cause)"
          );
          expect(result.stderr).toContain(
            'TextDecoder("utf-8", { fatal: true })'
          );
          expect(result.stderr).toContain("fiber.interruptUnsafe(");
          expect(result.stderr).toContain("Schema.isMinLength");
          expect(result.stderr).toContain("Schema.isMaxLength");
          expect(result.stderr).toContain("Statement.CurrentTransformer");
        })
    );

    it.effect("lookup-api scopes migration hints to the queried module", () =>
      Effect.gen(function* lookupScopedHint() {
        const root = yield* repoRoot();

        const lookupMiss = (module: string) =>
          runCli(root, ["lookup-api", "--module", module, "partitionMap"]);

        const related = yield* lookupMiss("effect/Array");
        expect(related.status).toBe(1);
        expect(related.stderr).toContain("Array.partition(");
        expect(related.stdout).toBe("");

        const unrelated = yield* lookupMiss("effect/Fiber");
        expect(unrelated.status).toBe(1);
        expect(unrelated.stderr.trim()).toBe(
          "No Effect API declaration matched: partitionMap."
        );
        expect(unrelated.stdout).toBe("");
      })
    );

    it.effect(
      "lookup-api recognizes a fully qualified migration and ignores unrelated module paths",
      () =>
        Effect.gen(function* lookupQualifiedHint() {
          const answer = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "effect/sql/Statement.withTransformer",
            "effect/workflow/Workflow.isComplete",
            "Other/Exit.isInterrupted",
            "Schema.PositiveInt",
            "Config.asEffect",
            "Encoding.encodeUtf8",
            "Cause.stripFailures",
          ]);

          expect(answer.status).toBe(1);
          expect(answer.stdout).toBe("");
          expect(answer.stderr).toContain("Statement.CurrentTransformer");
          expect(answer.stderr).toContain("Workflow.Complete");
          expect(answer.stderr).toContain("Schema.Int.check");
          expect(answer.stderr).toContain("Config.String");
          expect(answer.stderr).toContain("new TextEncoder()");
          expect(answer.stderr).toContain("Cause.fromReasons");
          expect(answer.stderr).not.toContain("Exit.hasInterrupts(");
        })
    );

    it.effect(
      "lookup-api batches qualified names, ranks exact modules and prints callable signatures",
      () =>
        Effect.gen(function* lookupBatch() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "Effect.forEach",
            "Stream.map",
            "Flag.Literals",
            "--limit",
            "1",
          ]);

          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).toBe("");
          expect(result.stdout.match(/^effect\/\S+ :: \w+ \w+/gmu)).toEqual([
            "effect/Effect :: const forEach",
            "effect/Stream :: const map",
            "effect/cli/Flag :: const Literals",
          ]);
          expect(result.stdout).toMatch(/forEach: [\s\S]*?=> Effect</u);
          expect(result.stdout).toMatch(/map: [\s\S]*?=> Stream</u);
          expect(result.stdout).not.toContain("/**");
          expect(result.stdout.length).toBeLessThan(4000);
        })
    );

    it.effect(
      "lookup-api finds interface members inside the requested module",
      () =>
        Effect.gen(function* lookupMember() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "--module",
            "effect/sql/SqlClient",
            "afterCommit",
            "--limit",
            "1",
          ]);

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(
            "effect/sql/SqlClient :: member Base.afterCommit"
          );
          expect(result.stdout).toContain("Effect");
        })
    );

    it.effect(
      "lookup-api keeps successful results and fails the batch on an unknown name",
      () =>
        Effect.gen(function* lookupMiss() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "Schema.TaggedError",
            "Effect.definitelyAbsentFromThisVersion",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain("effect/Schema :: const TaggedError");
          expect(result.stderr).toContain(
            "Effect.definitelyAbsentFromThisVersion"
          );
        })
    );

    it.effect(
      "lookup-api resolves local aliases and excludes the root barrel when searching Effect",
      () =>
        Effect.gen(function* lookupAliases() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "Effect.catch",
            "Effect.void",
            "Effect.Differ",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain("effect/Effect :: alias catch");
          expect(result.stdout).toMatch(/catch_: [\s\S]*?=> Effect</u);
          expect(result.stdout).toContain("effect/Effect :: alias void");
          expect(result.stdout).toContain("void_: Effect<void>");
          expect(result.stdout).not.toContain("effect :: namespace Differ");
          expect(result.stderr).toContain("Effect.Differ");
        })
    );

    it.effect(
      "lookup-api follows namespace types and qualified interface members with exact owners",
      () =>
        Effect.gen(function* lookupNested() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "FileSystem.File.Info",
            "FileSystem.File.Info.mode",
            "SqlClient.Base.afterCommit",
            "FileSystem.Other.Info",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain(
            "effect/FileSystem :: interface File.Info "
          );
          expect(result.stdout).toContain(
            "effect/FileSystem :: member File.Info.mode "
          );
          expect(result.stdout).toContain("readonly mode:");
          expect(result.stdout).toContain(
            "effect/sql/SqlClient :: member Base.afterCommit "
          );
          expect(result.stderr.trim()).toBe(
            "No Effect API declaration matched: FileSystem.Other.Info."
          );
        })
    );

    it.effect(
      "lookup-api favors the named module and its public receiver over siblings and erased types",
      () =>
        Effect.gen(function* lookupNamedModule() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "Workflow.make",
            "Socket.make",
            "Workflow.executionId",
            "Workflow.Any.executionId",
            "--limit",
            "1",
          ]);

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain(
            "effect/workflow/Workflow :: const make "
          );
          expect(result.stdout).toContain(
            "effect/socket/Socket :: const make "
          );
          expect(result.stdout).toContain(":: member Workflow.executionId ");
          expect(result.stdout).toContain(":: member Any.executionId ");
          expect(result.stdout).not.toContain("DatagramSocket");
          expect(result.stdout).not.toContain("workflow/Activity");
        })
    );

    it.effect(
      "lookup-api exposes typed service operations without exporting private base declarations",
      () =>
        Effect.gen(function* lookupServiceOperations() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "WorkflowEngine.deferredResult",
            "WorkflowEngine.WorkflowEngine.deferredDone",
            "WorkflowEngine.Encoded.deferredResult",
            "WorkflowEngine.WorkflowEngine_base",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain(
            ":: member WorkflowEngine.deferredResult "
          );
          expect(result.stdout).toContain(
            ":: member WorkflowEngine.deferredDone "
          );
          expect(result.stdout).toContain(":: member Encoded.deferredResult ");
          expect(result.stdout).toContain(
            'Exit.Exit<Success["Type"], Error["Type"]>'
          );
          expect(result.stderr).toContain(
            "No Effect API declaration matched: WorkflowEngine.WorkflowEngine_base."
          );
        })
    );

    it.effect(
      "lookup-api distinguishes raw, wrapped and padded input in migration examples",
      () =>
        Effect.gen(function* lookupSchemaHints() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "Schema.NonBlankString",
            "Schema.isNonBlank",
            "Schema.NonEmptyTrimmedString",
            "Schema.RedactedFromSelf",
            "Schema.RedactedFromString",
            "Schema.isWellFormed",
            "Config.mapOrFail",
            "ConfigProvider.mapInputPath",
            "Effect.repeatUntil",
            "Effect.repeatWhile",
            "Stream.repeatEffect",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr.match(/Try: .+/gu)).toHaveLength(8);
          expect(result.stderr).toContain("Schema.isPattern(/\\S/u)");
          expect(result.stderr).toContain("Schema.isTrimmed()");
          expect(result.stderr).toContain("Schema.Redacted(Schema.String)");
          expect(result.stderr).toContain("disallowEncode: true");
          expect(result.stderr).toContain(
            "Schema.makeFilter(String.isWellFormed)"
          );
          expect(result.stderr).toContain("Config.mapEffect(config, validate)");
          expect(result.stderr).toContain(
            "ConfigProvider.mapInput(provider, transformPath)"
          );
          expect(result.stderr).toContain(
            "{ until: done }) or { while: keepGoing }"
          );
          expect(result.stderr).toContain("Stream.fromEffectRepeat(task)");
        })
    );

    it.effect(
      "lookup-api keeps qualified requests inside the module and allows explicit directory searches",
      () =>
        Effect.gen(function* lookupDirectory() {
          const root = yield* repoRoot();

          const result = yield* runCli(root, [
            "lookup-api",
            "Socket.run",
            "SocketServer.run",
            "SqlClient.transactionService",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stderr).toContain(
            "No Effect API declaration matched: Socket.run."
          );
          expect(result.stdout).toContain(":: member SocketServer.run ");
          expect(result.stdout).toContain(":: member Base.transactionService ");
          expect(result.stdout).not.toContain("MakeOptions");

          const scoped = yield* runCli(root, [
            "lookup-api",
            "--module",
            "effect/socket",
            "run",
            "--limit",
            "1",
          ]);

          expect(scoped.status, scoped.stderr).toBe(0);
          expect(scoped.stdout).toContain(":: member SocketServer.run ");
        })
    );

    it.effect(
      "lookup-api resolves direct child exports and exact owners inside an explicit directory",
      () =>
        Effect.gen(function* lookupChildExports() {
          const root = yield* repoRoot();

          const result = yield* runCli(root, [
            "lookup-api",
            "--module",
            "effect/ui/html/testing",
            "HtmlPlay.make",
            "HtmlPlay.type",
            "HtmlLocator.label",
            "HtmlLocator.role",
            "TestGlobalEvents.fire",
            "HtmlPlay.Expect",
            "HtmlPlay.expect",
            "HtmlPlay.label",
            "HtmlLocator.change",
            "Missing.role",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout.match(/^effect\/\S+ :: \w+ [\w.]+/gmu)).toEqual([
            "effect/ui/html/testing/HtmlPlay :: const make",
            "effect/ui/html/testing/HtmlPlay :: member HtmlPlay.type",
            "effect/ui/html/testing/HtmlLocator :: const label",
            "effect/ui/html/testing/HtmlLocator :: const role",
            "effect/ui/html/testing/TestGlobalEvents :: const fire",
            "effect/ui/html/testing/HtmlPlay :: interface Expect",
            "effect/ui/html/testing/HtmlPlay :: member HtmlPlay.expect",
          ]);
          expect(result.stderr).toContain(
            "No Effect API declaration matched: HtmlPlay.label, HtmlLocator.change, Missing.role."
          );

          const command = yield* runCli(root, [
            "lookup-api",
            "--module",
            "effect/ui",
            "Command.make",
            "Command.Factory.make",
            "--limit",
            "1",
          ]);

          expect(command.status, command.stderr).toBe(0);
          expect(command.stdout.match(/^effect\/\S+ :: \w+ [\w.]+/gmu)).toEqual(
            [
              "effect/ui/Command :: const make",
              "effect/ui/Command :: member Factory.make",
            ]
          );
        })
    );

    it.effect(
      "lookup-api prefers the actual Socket service over a namespace re-export",
      () =>
        Effect.gen(function* lookupSocket() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "Socket.Socket",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(0);
          expect(result.stdout).toContain(
            "effect/socket/Socket :: const Socket "
          );
          expect(result.stdout).toContain("Context.Service<Socket, Socket>");
          expect(result.stdout).not.toContain("export * as Socket");
        })
    );

    it.effect(
      "lookup-api supports the installed Bun platform alongside core APIs",
      () =>
        Effect.gen(function* lookupPlatform() {
          const root = yield* repoRoot();

          const result = yield* runCli(root, [
            "lookup-api",
            "BunHttpServer.layer",
            "Effect.retry",
            "--limit",
            "1",
          ]);

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toMatch(
            /^@effect\/platform-bun\/BunHttpServer :: const layer /u
          );
          expect(result.stdout).toContain("effect/Effect :: const retry ");

          const scoped = yield* runCli(root, [
            "lookup-api",
            "--module",
            "@effect/platform-bun/BunServices",
            "layer",
            "--limit",
            "1",
          ]);

          expect(scoped.status, scoped.stderr).toBe(0);
          expect(scoped.stdout).toContain(
            "@effect/platform-bun/BunServices :: const layer "
          );
          expect(scoped.stdout).not.toContain("effect/Layer ::");
        })
    );

    it.effect(
      "lookup-api validates limits and preserves the requested order across module filters",
      () =>
        Effect.gen(function* lookupLimits() {
          const root = yield* repoRoot();

          const invalid = yield* runCli(root, [
            "lookup-api",
            "Schema.Int",
            "--limit",
            "0",
          ]);

          expect(invalid.status).toBe(1);
          expect(invalid.stderr).toContain("positive integer");
          expect(invalid.stdout).toBe("");

          const limited = yield* runCli(root, [
            "lookup-api",
            "Schema.Int",
            "Effect.map",
            "--limit",
            "2",
          ]);

          expect(limited.status, limited.stderr).toBe(0);
          expect(limited.stdout.match(/^effect\/\S+ :: \w+ \w+/gmu)).toEqual([
            "effect/Schema :: const Int",
            "effect/Schema :: interface Int",
            "effect/Effect :: const map",
            "effect/Effect :: const mapBoth",
          ]);
        })
    );

    it.effect(
      "lookup-api separates scoped suggestions from results and preserves valid siblings",
      () =>
        Effect.gen(function* suggestions() {
          const root = yield* repoRoot();

          const result = yield* runCli(root, [
            "lookup-api",
            "FileSystem.File.syncc",
            "FileSystem.Other.syncc",
            "Effect.map",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain("effect/Effect :: const map ");
          expect(result.stdout).not.toContain("FileSystem");
          expect(result.stderr).toContain(
            "Related to FileSystem.File.syncc: effect/FileSystem.File.sync"
          );
          expect(result.stderr).not.toContain("Related to FileSystem.Other");

          const child = yield* runCli(root, [
            "lookup-api",
            "--module",
            "effect/ui/html/testing",
            "HtmlPlay.labell",
            "HtmlLocator.labl",
            "Missing.role",
          ]);

          expect(child.status).toBe(1);
          expect(child.stdout).toBe("");
          expect(child.stderr).toContain(
            "Related to HtmlLocator.labl: effect/ui/html/testing/HtmlLocator.label"
          );
          expect(child.stderr).not.toContain("Related to HtmlPlay");
          expect(child.stderr).not.toContain("Related to Missing");
        })
    );

    it.effect(
      "lookup-api browses receiver members with a per-query limit and verifies class and inherited signatures",
      () =>
        Effect.gen(function* receivers() {
          const root = yield* repoRoot();

          const listed = yield* runCli(root, [
            "lookup-api",
            "--list",
            "FileSystem.File",
            "SqlClient.SqlClient",
            "--limit",
            "2",
          ]);

          expect(listed.status, listed.stderr).toBe(0);
          expect(listed.stdout.trim().split(/\r?\n/u)).toEqual([
            "effect/FileSystem.File.Info",
            "effect/FileSystem.File.ReadOptions",
            "effect/sql/SqlClient.SqlClient.MakeOptions",
            "effect/sql/SqlClient.SqlClient.afterCommit",
          ]);

          const members = yield* runCli(root, [
            "lookup-api",
            "SqlClient.SqlClient.withTransaction",
            "SqlError.SqlError.isRetryable",
            "TestSchema.Asserts.verifyRoundTripEffect",
            "--limit",
            "1",
          ]);

          expect(members.status, members.stderr).toBe(0);
          expect(members.stdout).toContain("readonly withTransaction:");
          expect(members.stdout).toContain("get isRetryable(): boolean;");
          expect(members.stdout).toContain("verifyRoundTripEffect(options?:");
        })
    );

    it.effect(
      "lookup-api discovers explicit installed adapters without replacing missing ones",
      () =>
        Effect.gen(function* adapters() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-api",
            "@effect/vitest.layer",
            "@effect/missing-test-package.layer",
            "Effect.retry",
            "--limit",
            "1",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain("@effect/vitest :: const layer ");
          expect(result.stdout).toContain("effect/Effect :: const retry ");
          expect(result.stderr.trim()).toBe(
            "No Effect API declaration matched: @effect/missing-test-package.layer."
          );
        })
    );

    it.effect(
      "lookup-ref retrieves nested and peer sections together and stops at the next sibling",
      () =>
        Effect.gen(function* retrieveSections() {
          const result = yield* runCli(yield* repoRoot(), [
            "lookup-ref",
            "sqlite#file-ownership",
            "journals#commit-point",
          ]);

          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain("lost reply");
          expect(result.stdout).toContain("interrupt a queued writer");
          expect(result.stdout).toContain("The rename commits");
          expect(result.stdout).not.toContain("Backup and restore rehearsal");
        })
    );

    it.effect(
      "lookup-ref lists both skills and rejects arbitrary paths while printing successful sections",
      () =>
        Effect.gen(function* discoverSections() {
          const root = yield* repoRoot();
          const docs = yield* runCli(root, ["lookup-ref", "--list"]);
          expect(docs.status, docs.stderr).toBe(0);
          expect(docs.stdout).toContain("effect-ts/sqlite");
          expect(docs.stdout).toContain("testing/high-rigor-harnesses");

          const ids = yield* runCli(root, [
            "lookup-ref",
            "--list",
            "testing/high-rigor-harnesses",
          ]);

          expect(ids.status, ids.stderr).toBe(0);

          const target =
            "testing/high-rigor-harnesses#scrubbed-golden-wire-cassettes";

          expect(ids.stdout).toContain(target);

          const result = yield* runCli(root, [
            "lookup-ref",
            "../sqlite#file-ownership",
            target,
            "sqlite#not-present",
          ]);

          expect(result.status).toBe(1);
          expect(result.stdout).toContain("## Scrubbed golden wire cassettes");
          expect(result.stdout).not.toContain("File ownership");
          expect(result.stderr).toContain("unknown document");
          expect(result.stderr).toContain("use --list sqlite");
        })
    );
    it.effect(
      "lookup-api preserves established top results and lists only the requested child",
      () =>
        Effect.gen(function* browse() {
          const root = yield* repoRoot();

          const existing = yield* runCli(root, [
            "lookup-api",
            "retryAfter",
            "--limit",
            "1",
          ]);

          expect(existing.status, existing.stderr).toBe(0);
          expect(existing.stdout).toContain(
            "effect/persistence/CircuitBreaker :: member Outcome.Failure.retryAfter "
          );

          const child = yield* runCli(root, [
            "lookup-api",
            "--list",
            "--module",
            "effect/ui",
            "Command",
            "--limit",
            "4",
          ]);

          expect(child.status, child.stderr).toBe(0);
          const names = child.stdout.trim().split(/\r?\n/u);
          expect(names).toHaveLength(4);
          expect(
            names.every((name) => name.startsWith("effect/ui/Command."))
          ).toBe(true);
        })
    );
    it.effect(
      "lookup-api and typecheck-readme CLI commands inspect local Effect APIs and README fences",
      () =>
        Effect.gen(function* cliTools() {
          const root = yield* repoRoot();

          const lookup = yield* runCli(root, [
            "lookup-api",
            "Schema.TaggedError",
            "--limit",
            "3",
          ]);

          expect(lookup.status, lookup.stderr).toBe(0);
          expect(lookup.stderr).toBe("");
          expect(lookup.stdout).toContain("effect/Schema :: const TaggedError");

          const dir = yield* scopedTempDir("starter-readme-");

          const goodDoc = yield* writeFile(
            dir,
            "GOOD.md",
            [
              "# Example",
              "",
              "```ts",
              'import { Effect } from "effect";',
              "export const answer = Effect.succeed(42);",
              "```",
              "",
            ].join("\n")
          );

          const ok = yield* runCli(root, ["typecheck-readme", goodDoc]);
          expect(ok.status, ok.stderr).toBe(0);
          expect(ok.stdout).toContain("1 TypeScript code block(s)");

          const badDoc = yield* writeFile(
            dir,
            "BAD.md",
            [
              "# Broken",
              "",
              "```ts",
              "export const broken: number = 'oops';",
              "```",
              "",
            ].join("\n")
          );

          const bad = yield* runCli(root, ["typecheck-readme", badDoc]);
          expect(bad.status).toBe(1);
          expect(bad.stderr).toContain("TS2322");
        })
    );
  }
);
