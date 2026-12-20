import path from "node:path";

import { it } from "@effect/vitest";
import { Effect } from "effect";
import { createFileSystem } from "tsrs/fs";
import { assert, describe } from "vitest";

import { assertAcyclicModules, assertSliceBoundaries } from "#architecture";

const packageRoot = path.resolve(import.meta.dirname, "..");
const rootDir = path.join(packageRoot, "support");
const tsconfigPath = path.join(packageRoot, "tsconfig.json");

const fixture = (files: Readonly<Record<string, string>>) => {
  const virtualFiles = {
    [tsconfigPath.replaceAll(path.sep, "/")]: JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        verbatimModuleSyntax: true,
        noEmit: true,
        types: [],
      },
      files: Object.keys(files).map((name) => `support/${name}`),
    }),
  };

  for (const [name, content] of Object.entries(files)) {
    virtualFiles[path.join(rootDir, name).replaceAll(path.sep, "/")] = content;
  }

  return {
    rootDir,
    tsconfigPath,
    fs: createFileSystem(Object.entries(virtualFiles)),
  };
};

describe("resolved source module graph", () => {
  it.effect("rejects non-literal dynamic imports", () =>
    Effect.gen(function* checkDynamic() {
      const failure = yield* Effect.flip(
        assertSliceBoundaries(
          fixture({
            "a.ts": "export const load = (name: string) => import(name);",
          })
        )
      );

      assert.equal(failure.name, "ArchitectureViolation");
      assert.include(failure.message, "Non-literal dynamic import in a.ts");
    })
  );
  it.effect(
    "limits root entries and nested orchestrators to slice facades",
    () =>
      Effect.gen(function* checkEntries() {
        const failure = yield* Effect.flip(
          assertSliceBoundaries({
            ...fixture({
              "index.ts": 'export * from "./services/cloud/cloud.ts";',
              "main.ts": 'import "./services/cloud/internal.ts";',
              "other.ts": 'import "./services/cloud/cloud.ts";',
              "services/cloud/cloud.ts": 'export * from "./internal.ts";',
              "services/cloud/internal.ts": "export const value = 1;",
              "services/run/sub/task.ts": 'import "../../cloud/cloud.ts";',
              "services/runner/task.ts": 'import "../cloud/cloud.ts";',
              "services/run/task.ts": 'import "../cloud/internal.ts";',
            }),
            rootDir: `${rootDir.replace(/^[A-Z]:/u, (drive) =>
              drive.toLowerCase()
            )}//`,
            rootEntryFiles: ["index.ts", "main.ts"],
            orchestratorDirs: ["services/run"],
          })
        );

        assert.equal(
          failure.message,
          [
            "main.ts imports services/cloud/internal.ts across a slice boundary",
            "other.ts imports services/cloud/cloud.ts across a slice boundary",
            "services/run/task.ts imports services/cloud/internal.ts across a slice boundary",
            "services/runner/task.ts imports services/cloud/cloud.ts across a slice boundary",
          ].join("\n")
        );
      })
  );
  it.effect("packages/testing/support has no eager module cycles", () =>
    assertAcyclicModules({ rootDir, tsconfigPath })
  );
  it.effect(
    "detects preserved inline type imports under verbatimModuleSyntax",
    () =>
      Effect.gen(function* checkCycle() {
        const failure = yield* Effect.flip(
          assertAcyclicModules(
            fixture({
              "a.ts": 'import { type B } from "./b.ts"; export type A = B;',
              "b.ts":
                'export { type A } from "./a.ts"; export type B = string;',
            })
          )
        );

        assert.equal(
          failure.message,
          "Eager module cycle: a.ts -> b.ts -> a.ts"
        );
      })
  );
  it.effect("allows cycles broken by a pure type import or lazy import", () =>
    assertAcyclicModules(
      fixture({
        "a.ts":
          'import "./type.ts"; import "./lazy.ts"; export type A = string;',
        "type.ts": 'import type { A } from "./a.ts"; export type Alias = A;',
        "lazy.ts": 'export const load = () => import("./a.ts");',
      })
    )
  );
  it.effect(
    "permits primitives and orchestrated entries but rejects nested lazy access to internals and peer entry imports",
    () =>
      Effect.gen(function* checkSlices() {
        const failure = yield* Effect.flip(
          assertSliceBoundaries({
            ...fixture({
              "deployment/main.ts":
                'import "../cloud/cloud.ts"; export const load = () => import("../cloud/worker.ts");',
              "deployment/target.ts": "export const target = 1;",
              "cloud/cloud.ts": 'export * from "./worker.ts";',
              "cloud/worker.ts":
                'import "../deployment/target.ts"; export const worker = 1;',
              "peer/main.ts": 'import "../cloud/cloud.ts";',
            }),
            allowedDirectImports: ["deployment/target.ts"],
            orchestratorDirs: ["deployment"],
          })
        );

        assert.equal(
          failure.message,
          [
            "deployment/main.ts imports cloud/worker.ts across a slice boundary",
            "peer/main.ts imports cloud/cloud.ts across a slice boundary",
          ].join("\n")
        );
      })
  );
});
