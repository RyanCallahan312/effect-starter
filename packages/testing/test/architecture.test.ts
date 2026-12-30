import path from "node:path";

import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createFileSystem, createFileSystemLayer } from "tsrs/fs";
import { assert, describe } from "vitest";

import {
  assertAcyclicModules,
  assertBrandedBoundaries,
  assertClientSignatureIsolation,
  assertClosure,
  assertDeepReadonlyBoundaries,
  assertJsonCodecInventory,
  assertNoUnsafeIndexLookup,
  assertNoUnusedSliceReExports,
  assertSliceBoundaries,
  externalEntryFiles,
  loadModuleGraph,
  withArchitectureProject,
} from "#architecture";

const packageRoot = path.resolve(import.meta.dirname, "..");
const rootDir = path.join(packageRoot, "support");
const tsconfigPath = path.join(packageRoot, "tsconfig.json");

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const fixtureEntries = (
  files: Readonly<Record<string, string>>,
  extraFiles: Readonly<Record<string, string>> = {}
) => {
  const virtualFiles = {
    [tsconfigPath.replaceAll(path.sep, "/")]: encodeJson({
      compilerOptions: {
        lib: ["ES2022"],
        module: "NodeNext",
        moduleResolution: "NodeNext",
        noEmit: true,
        strict: true,
        target: "ES2022",
        types: [],
        verbatimModuleSyntax: true,
      },
      files: [
        ...Object.keys(files).map((name) => `support/${name}`),
        ...Object.keys(extraFiles),
      ],
    }),
  };

  for (const [name, content] of Object.entries(files)) {
    virtualFiles[path.join(rootDir, name).replaceAll(path.sep, "/")] = content;
  }

  for (const [name, content] of Object.entries(extraFiles)) {
    virtualFiles[path.join(packageRoot, name).replaceAll(path.sep, "/")] =
      content;
  }

  return Object.entries(virtualFiles);
};

const fixture = (
  files: Readonly<Record<string, string>>,
  extraFiles: Readonly<Record<string, string>> = {}
) => ({
  fs: createFileSystem(fixtureEntries(files, extraFiles)),
  rootDir,
  tsconfigPath,
});

const layeredFixture = (
  files: Readonly<Record<string, string>>,
  extraFiles: Readonly<Record<string, string>> = {}
) => ({
  fs: createFileSystemLayer(fixtureEntries(files, extraFiles)),
  rootDir,
  tsconfigPath,
});

describe("resolved source module graph and TypeChecker policies", () => {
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
              "services/run/task.ts": 'import "../cloud/internal.ts";',
              "services/runner/task.ts": 'import "../cloud/cloud.ts";',
            }),
            orchestratorDirs: ["services/run"],
            rootDir: `${rootDir.replace(/^[A-Z]:/u, (drive) =>
              drive.toLowerCase()
            )}//`,
            rootEntryFiles: ["index.ts", "main.ts"],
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

  it.effect(
    "rejects slice facade back-edges and explicit subdomain facade back-edges",
    () =>
      Effect.gen(function* checkFacadeBackEdges() {
        const failure = yield* Effect.flip(
          assertSliceBoundaries({
            ...fixture({
              "cloud/cloud.ts": 'export * from "./worker.ts";',
              "cloud/worker.ts":
                'import type { Worker } from "./cloud.ts"; export type Worker = string; export type Ref = Worker;',
              "platform/claims.ts": 'export * from "./claims/store.ts";',
              "platform/claims/store.ts":
                'import type { Claim } from "../claims.ts"; export type Claim = string; export type Back = Claim;',
            }),
            facades: ["platform/claims"],
          })
        );

        assert.equal(
          failure.message,
          [
            "Facade back-edge (type): cloud/worker.ts -> cloud/cloud.ts",
            "Facade back-edge (type): platform/claims/store.ts -> platform/claims.ts",
          ].join("\n")
        );
      })
  );

  it.effect(
    "packages/testing/support shares one snapshot for cycles, closure, and safe index lookups",
    () =>
      withArchitectureProject({ rootDir, tsconfigPath }, (arch) =>
        Effect.gen(function* verifyTestingSupport() {
          const graph = yield* loadModuleGraph(arch);
          yield* graph.assertAcyclicModules;
          yield* assertClosure(graph, "child-environment.ts", /^node:/u);
          yield* assertNoUnsafeIndexLookup(arch, {
            ignoreFiles: ["env.ts"],
          });
        })
      )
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
        "lazy.ts": 'export const load = () => import("./a.ts");',
        "type.ts": 'import type { A } from "./a.ts"; export type Alias = A;',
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
              "cloud/cloud.ts": 'export * from "./worker.ts";',
              "cloud/worker.ts":
                'import "../deployment/target.ts"; export const worker = 1;',
              "deployment/main.ts":
                'import "../cloud/cloud.ts"; export const load = () => import("../cloud/worker.ts");',
              "deployment/target.ts": "export const target = 1;",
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

  it.effect(
    "assertClosure rejects transitive runtime edges while permitting type-only edges",
    () =>
      Effect.gen(function* checkClosure() {
        const graph = yield* loadModuleGraph(
          fixture({
            "helper.ts": 'export const load = () => import("./forbidden.ts");',
            "forbidden.ts": "export const secret = 1;",
            "portable.ts":
              'import type { secret } from "./forbidden.ts"; export type S = typeof secret;',
            "runtime.ts": 'export { load } from "./helper.ts";',
          })
        );

        yield* graph.assertClosure("portable.ts", /^forbidden\.ts$/u);

        const failure = yield* Effect.flip(
          assertClosure(graph, "runtime.ts", /^forbidden\.ts$/u)
        );

        assert.include(
          failure.message,
          "runtime.ts: helper.ts -> forbidden.ts matches forbidden runtime dependency"
        );

        const missing = yield* Effect.flip(
          assertClosure(graph, "missing.ts", /^forbidden\.ts$/u)
        );

        assert.include(
          missing.message,
          "Entry module not found in graph: missing.ts"
        );
      })
  );

  it.effect(
    "assertNoUnusedSliceReExports rejects unused and test-only facade re-exports",
    () =>
      Effect.gen(function* checkUnusedReExports() {
        const project = fixture(
          {
            "consumer.ts":
              'import { publicValue as value, type Shape } from "./fixture/fixture.ts"; export const used: Shape = value;',
            "external/external.ts": 'export { kept } from "./owner.ts";',
            "external/owner.ts": "export const kept = 1;",
            "fixture/fixture.ts":
              'export { live as publicValue, unused } from "./owner.ts"; export type { Extra, Shape } from "./owner.ts";',
            "fixture/owner.ts":
              "export const live = 1; export const unused = 2; export type Shape = number; export type Extra = number;",
          },
          {
            "test/slice-entry-fixture.ts":
              'export { unused } from "../support/fixture/fixture.ts";',
          }
        );

        const failure = yield* Effect.flip(
          assertNoUnusedSliceReExports(project, {
            externalEntries: externalEntryFiles({
              "./external": "./support/external/external.ts",
            }),
            packageRoot,
            sourceDir: "support",
            testDir: "test",
          })
        );

        assert.equal(
          failure.message,
          [
            "support/fixture/fixture.ts:Extra has no production consumers",
            "support/fixture/fixture.ts:unused has no production consumers (test-only: test/slice-entry-fixture.ts)",
          ].join("\n")
        );
      })
  );

  it.effect(
    "assertDeepReadonlyBoundaries rejects mutable collections, tuples, and writable fields behind aliases",
    () =>
      Effect.gen(function* checkReadonly() {
        const project = layeredFixture({
          "boundary.ts": `
            type Items = string[];
            type Cache = Map<string, number>;
            type Index = Set<string>;
            type Pair = [string, number];
            type Payload = Readonly<{ items: Items; cache: Cache; index: Index; pair: Pair }>;
            type Projected = Readonly<Map<string, string>>;
            export type Bad = { nested: Payload; projection: Projected; writable: number };
            export declare const bad: Bad;
            export type Good = Readonly<{
              items: readonly string[];
              pair: readonly [string, number];
              cache: ReadonlyMap<string, number>;
              index: ReadonlySet<string>;
            }>;
            export declare const good: Good;
          `,
        });

        yield* withArchitectureProject(project, (arch) =>
          Effect.gen(function* verifyReadonly() {
            yield* assertDeepReadonlyBoundaries(arch, {
              boundaries: [{ exportName: "good", file: "boundary.ts" }],
            });

            const failure = yield* Effect.flip(
              assertDeepReadonlyBoundaries(arch, {
                boundaries: [
                  {
                    exportName: "bad",
                    file: "boundary.ts",
                    label: "Boundary",
                  },
                ],
              })
            );

            assert.include(
              failure.message,
              "Boundary.nested.items exposes mutable Array"
            );
            assert.include(
              failure.message,
              "Boundary.nested.cache exposes mutable Map"
            );
            assert.include(
              failure.message,
              "Boundary.nested.index exposes mutable Set"
            );
            assert.include(
              failure.message,
              "Boundary.nested.pair exposes mutable tuple"
            );
            assert.include(
              failure.message,
              "Boundary.projection exposes mutable Map"
            );
            assert.include(failure.message, "Boundary.writable is writable");
          })
        );
      })
  );

  it.effect(
    "assertBrandedBoundaries verifies canonical Effect brands on fields and method parameters",
    () =>
      Effect.gen(function* checkBrands() {
        const project = layeredFixture({
          "boundary.ts": `
            import type { ItemId } from "./id.ts";
            export interface RecordShape {
              readonly good: ItemId;
              readonly widened: string;
            }
            export interface Port {
              readonly load: (id: ItemId, raw: string) => void;
            }
            export declare const record: RecordShape;
            export declare const port: Port;
          `,
          "id.ts": `
            import { Schema } from "effect";
            export const ItemId = Schema.String.pipe(Schema.brand("ItemId"));
            export type ItemId = typeof ItemId.Type;
          `,
        });

        yield* withArchitectureProject(project, (arch) =>
          Effect.gen(function* verifyBrands() {
            yield* assertBrandedBoundaries(arch, {
              brands: { ItemId: { exportName: "ItemId", file: "id.ts" } },
              checks: [
                {
                  brand: "ItemId",
                  exportName: "record",
                  field: "good",
                  file: "boundary.ts",
                },
                {
                  brand: "ItemId",
                  exportName: "port",
                  file: "boundary.ts",
                  method: "load",
                  parameter: 0,
                },
              ],
            });

            const failure = yield* Effect.flip(
              assertBrandedBoundaries(arch, {
                brands: { ItemId: { exportName: "ItemId", file: "id.ts" } },
                checks: [
                  {
                    brand: "ItemId",
                    exportName: "record",
                    field: "widened",
                    file: "boundary.ts",
                  },
                  {
                    brand: "ItemId",
                    exportName: "port",
                    file: "boundary.ts",
                    method: "load",
                    parameter: 1,
                  },
                ],
              })
            );

            assert.equal(
              failure.message,
              [
                "port.load parameter raw must preserve canonical ItemId",
                "record.widened must preserve canonical ItemId",
              ].join("\n")
            );
          })
        );
      })
  );

  it.effect(
    "assertClientSignatureIsolation rejects leaked server and platform-bun types behind generic aliases",
    () =>
      Effect.gen(function* checkClientIsolation() {
        const project = layeredFixture({
          "clean-client.ts": `
            export interface PublicDto { readonly id: string }
            export const read = (): PublicDto => ({ id: "ok" });
          `,
          "leaking-client.ts": `
            import type { BunFileSystem } from "@effect/platform-bun";
            import type { Handle } from "./server.ts";
            type Hidden<T> = Promise<Readonly<{ item: T }>>;
            export const use = (callback: () => Hidden<Handle>) => callback;
            export type FsLeak = typeof BunFileSystem;
          `,
          "server.ts": `
            import { Context } from "effect";
            export const ServerService = Context.Reference("test/ServerService", {
              defaultValue: () => true,
            });
            export interface Handle { readonly secret: string }
          `,
        });

        yield* withArchitectureProject(project, (arch) =>
          Effect.gen(function* verifyClientIsolation() {
            yield* assertClientSignatureIsolation(arch, {
              clientEntries: ["clean-client.ts"],
            });

            const failure = yield* Effect.flip(
              assertClientSignatureIsolation(arch, {
                clientEntries: ["leaking-client.ts"],
              })
            );

            assert.match(
              failure.message,
              /leaking-client\.ts:use .* from server\.ts/u
            );
            assert.match(
              failure.message,
              /leaking-client\.ts:FsLeak .* from @effect\/platform-bun\//u
            );
          })
        );
      })
  );

  it.effect(
    "assertJsonCodecInventory tracks aliased Schema.fromJsonString calls and rejects unregistered or anonymous boundaries",
    () =>
      Effect.gen(function* checkJsonInventory() {
        const project = layeredFixture({
          "codecs.ts": `
            import { Schema } from "effect";
            import { fromJsonString as parseJson } from "effect/Schema";
            export const SettingsJson = Schema.fromJsonString(Schema.Struct({ name: Schema.String }));
            export const AliasedJson = parseJson(Schema.String);
            export const other = (x: string) => x;
          `,
          "anonymous.ts": `
            import { Schema } from "effect";
            export default Schema.fromJsonString(Schema.String);
          `,
        });

        yield* withArchitectureProject(project, (arch) =>
          Effect.gen(function* verifyJsonInventory() {
            yield* assertJsonCodecInventory(arch, {
              expected: ["SettingsJson", "AliasedJson"],
              onlyFiles: ["codecs.ts"],
            });

            const drift = yield* Effect.flip(
              assertJsonCodecInventory(arch, {
                expected: ["SettingsJson", "RemovedJson"],
                onlyFiles: ["codecs.ts"],
              })
            );

            assert.include(
              drift.message,
              "Unregistered JSON codec boundaries: AliasedJson"
            );
            assert.include(
              drift.message,
              "Missing JSON codec boundaries: RemovedJson"
            );

            const anon = yield* Effect.flip(
              assertJsonCodecInventory(arch, {
                expected: [],
                onlyFiles: ["anonymous.ts"],
              })
            );

            assert.include(anon.message, "Unclassified json boundary");
          })
        );
      })
  );

  it.effect(
    "assertNoUnsafeIndexLookup rejects dynamic Record[string] lookups with 0% FP on arrays, tuples, typed arrays, and literal keys",
    () =>
      Effect.gen(function* checkIndexLookup() {
        const project = layeredFixture({
          "safe.ts": `
            export const readArray = (items: readonly string[], index: number) => items[index];
            export const readTuple = (pair: readonly [string, number], index: 0 | 1) => pair[index];
            export const readBytes = (bytes: Uint8Array, index: number) => bytes[index];
            export const readChar = (text: string, index: number) => text[index];
            export const readLiteral = (dict: Readonly<Record<string, number>>) => dict["fixed"];
            export const readUnion = (
              dict: Readonly<Record<string, number>>,
              key: "alpha" | "beta"
            ) => dict[key];
          `,
          "unsafe.ts": `
            export const readRecord = (dict: Readonly<Record<string, number>>, key: string) =>
              dict[key];
            export const readIndexSig = (obj: { readonly [k: string]: string }, key: string) =>
              obj[key];
            export const readNullable = (
              dict: Readonly<Record<string, number>> | undefined,
              key: string
            ) => dict?.[key];
          `,
        });

        yield* withArchitectureProject(project, (arch) =>
          Effect.gen(function* verifyIndexLookup() {
            yield* assertNoUnsafeIndexLookup(arch, {
              ignoreFiles: ["unsafe.ts"],
            });

            const failure = yield* Effect.flip(
              assertNoUnsafeIndexLookup(arch, {
                ignoreFiles: ["safe.ts"],
              })
            );

            assert.include(failure.message, "dict[key] at unsafe.ts:");
            assert.include(failure.message, "obj[key] at unsafe.ts:");
            assert.include(failure.message, "dict?.[key] at unsafe.ts:");
          })
        );
      })
  );
});
