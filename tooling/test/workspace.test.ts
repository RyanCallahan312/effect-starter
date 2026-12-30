import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";

import { discoverWorkspaces } from "../src/workspace-discovery.ts";
import {
  encodeJson,
  repoRoot,
  runChecked,
  runCommand,
  writeFile,
  writeManifest,
} from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

layer(BunServices.layer, { excludeTestServices: true })(
  "workspace maintenance",
  (it) => {
    it.effect(
      "sync checks drift without writing, removes stale edges and preserves unrelated configuration",
      () =>
        Effect.gen(function* sync() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();
          const cwd = yield* scopedTransientDir(path.join(root, ".cache"));
          yield* writeManifest(cwd, {
            workspaces: [
              "packages/*",
              "apps/*",
              "packages/shared/*",
              "tooling",
            ],
          });

          for (const dir of [
            "packages/shared/base",
            "apps/site",
            "packages/util",
            "tooling",
            "packages/hidden/skip",
          ]) {
            yield* writeManifest(path.join(cwd, dir), {
              name: `@fixture/${path.basename(dir)}`,
              scripts:
                dir === "tooling" ? {} : { build: "build", clean: "clean" },
            });
            yield* writeFile(cwd, `${dir}/tsconfig.json`, "{}");
            yield* writeFile(cwd, `${dir}/src/index.ts`, "");
          }

          expect(discoverWorkspaces(cwd).map((pkg) => pkg.dir)).toEqual([
            "apps/site",
            "packages/shared/base",
            "packages/util",
            "tooling",
          ]);

          const original = yield* encodeJson({
            files: [],
            references: [{ path: "./packages/gone" }],
          });

          const solution = yield* writeFile(cwd, "tsconfig.json", original);
          const stale = { dependsOn: ["@removed/old#build"] };

          const turbo = yield* writeFile(
            cwd,
            "turbo.json",
            yield* encodeJson({
              tasks: {
                "//#lint": stale,
                "//#test:clean": { cache: false },
                "//#test:build": { dependsOn: ["//#test:clean"] },
              },
            })
          );

          const contracts = { dependsOn: ["@fixture/base#build"] };

          const tools = yield* writeFile(
            cwd,
            "tooling/turbo.json",
            yield* encodeJson({
              extends: ["//"],
              tasks: {
                test: stale,
                "test:contracts": contracts,
                "test:workspace": {
                  dependsOn: [
                    "test:contracts",
                    "//#test:build",
                    "@removed/old#build",
                  ],
                },
              },
            })
          );

          const args = [
            path.join(root, "tooling/src/cli.ts"),
            "workspace-sync",
          ];

          const check = [...args, "--check"];
          const drift = yield* runCommand(process.execPath, check, { cwd });
          expect(drift.status).toBe(1);
          expect(drift.stderr).toContain("workspace:sync");
          expect(yield* fs.readFileString(solution)).toBe(original);
          yield* runChecked(process.execPath, args, { cwd });
          yield* runChecked(process.execPath, check, { cwd });

          const edges = [
            "@fixture/base#build",
            "@fixture/site#build",
            "@fixture/util#build",
          ];

          expect(yield* decode(yield* fs.readFileString(solution))).toEqual({
            files: [],
            references: [
              { path: "./apps/site" },
              { path: "./packages/shared/base" },
              { path: "./packages/util" },
            ],
          });
          expect(yield* decode(yield* fs.readFileString(turbo))).toMatchObject({
            tasks: {
              "//#lint": { dependsOn: edges },
              "//#test:clean": { cache: false },
            },
          });
          expect(yield* decode(yield* fs.readFileString(tools))).toEqual({
            extends: ["//"],
            tasks: {
              test: { dependsOn: edges },
              "test:contracts": contracts,
              "test:workspace": {
                dependsOn: ["test:contracts", "//#test:build", ...edges],
              },
            },
          });
        })
    );

    it.effect(
      "a Turbo cache hit removes obsolete emitted files before restoring dist",
      () =>
        Effect.gen(function* cacheRestore() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();
          const cwd = yield* scopedTransientDir(path.join(root, ".cache"));
          const pkg = path.join(cwd, "packages/testing");

          const read = Schema.decodeEffect(
            Schema.fromJsonString(
              Schema.Struct({
                name: Schema.String,
                scripts: Schema.Struct({ clean: Schema.String }),
              })
            )
          );

          const testing = yield* read(
            yield* fs.readFileString(
              path.join(root, "packages/testing/package.json")
            )
          );

          yield* writeManifest(cwd, {
            name: "cache-contract",
            private: true,
            packageManager: `bun@${process.versions.bun}`,
            workspaces: ["packages/*"],
          });
          yield* writeManifest(pkg, {
            name: testing.name,
            version: "0.0.0",
            scripts: { clean: testing.scripts.clean, build: "bun emit.ts" },
          });
          yield* writeFile(
            pkg,
            "emit.ts",
            'await Bun.write("dist/current.js","current");'
          );
          yield* writeFile(
            cwd,
            ".gitignore",
            "dist/\n.turbo/\nnode_modules/\n"
          );
          yield* fs.copyFile(
            path.join(root, "turbo.json"),
            path.join(cwd, "turbo.json")
          );
          yield* runChecked("git", ["init", "-q"], { cwd });
          yield* runChecked(
            process.execPath,
            ["install", "--ignore-scripts", "--offline"],
            { cwd }
          );

          const build = runChecked(
            process.execPath,
            [
              "run",
              "turbo",
              "run",
              "build",
              "--skip-infer",
              "--cwd",
              cwd,
              "--cache=local:rw",
              "--output-logs=full",
            ],
            { extendEnv: true, env: { TURBO_FORCE: undefined } }
          );

          yield* build;
          const current = path.join(pkg, "dist/current.js");
          yield* fs.remove(current);
          const obsolete = yield* writeFile(pkg, "dist/removed.js", "stale");
          const restored = yield* build;
          expect(restored.stderr).not.toMatch(/warning|error/iu);
          expect(restored.stdout, restored.stdout + restored.stderr).toContain(
            "cache hit"
          );
          expect(yield* fs.readFileString(current)).toBe("current");
          expect(yield* fs.exists(obsolete)).toBe(false);
        })
    );
  }
);
