import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Option } from "effect";

import { searchBatch } from "../src/commands/lookup-api.ts";
import { encodeJson, repoRoot, writeFile } from "./helpers.ts";

const bun = "@effect/sql-sqlite-bun";
const node = "@effect/sql-sqlite-node";

const workspace = Effect.fn("LookupTest.workspace")(function* workspace() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* writeFile(
    root,
    "package.json",
    yield* encodeJson({
      name: "root",
      workspaces: ["packages/*", "packages/group/*"],
    })
  );

  return root;
});

const install = Effect.fn("LookupTest.install")(function* install(
  root: string,
  dir: string,
  pkg: string,
  driver: string
) {
  yield* writeFile(
    root,
    `${dir}/package.json`,
    yield* encodeJson({
      name: dir,
      dependencies: { [pkg]: "catalog:effect" },
    })
  );
  const base = `${dir}/node_modules/${pkg}`;
  yield* writeFile(
    root,
    `${base}/package.json`,
    yield* encodeJson({
      name: pkg,
      exports: { "./*": "./dist/*.js", "./Hidden": null, "./private/*": null },
    })
  );

  for (const name of ["SqliteClient", "Hidden", "private/Secret"]) {
    yield* writeFile(
      root,
      `${base}/dist/${name}.d.ts`,
      `export declare const make: "${driver}";
export declare const layer: number;
export declare const layerConfig: number;
export interface SqliteClientConfig { readonly filename: string; }
declare const secret: number;`
    );
  }
});

layer(BunServices.layer, { excludeTestServices: true })(
  "lookup-api isolated adapters",
  (it) => {
    it.effect(
      "resolves the installed-version guide's qualified SQLite example to Bun",
      () =>
        Effect.gen(function* documentedDriver() {
          const fs = yield* FileSystem.FileSystem;

          const guide = yield* fs.readFileString(
            `${yield* repoRoot()}/.agents/skills/effect-ts/references/installed-version.md`
          );

          const selectors = guide
            .split("`")
            .filter(
              (value) =>
                value.startsWith("@effect/") && value.includes("/SqliteClient.")
            );

          const root = yield* workspace();
          yield* install(root, "packages/storage", bun, "bun");
          yield* install(root, "packages/group/db", node, "node");

          const found = yield* searchBatch(
            selectors,
            Option.none(),
            2,
            false,
            root
          );

          expect(found).toMatchObject([
            {
              matches: [
                {
                  modulePath: `${bun}/SqliteClient`,
                  symbol: "make",
                  signature: 'export declare const make: "bun";',
                },
              ],
            },
          ]);
          expect(selectors).toEqual([`${bun}/SqliteClient.make`]);
        })
    );
    it.effect(
      "finds direct and grouped drivers, keeping mixed queries scoped to public exports",
      () =>
        Effect.gen(function* drivers() {
          const root = yield* workspace();
          yield* install(root, "packages/storage", bun, "bun");
          yield* install(root, "packages/group/db", node, "node");

          const found = yield* searchBatch(
            [
              "SqliteClient.make",
              `${node}/SqliteClient.make`,
              "SqliteClient.SqliteClientConfig",
              "Effect.forEach",
              "SqliteClient.secret",
              "effect/SqliteClient.make",
              `${bun}/Hidden.make`,
              "Secret.make",
              `${node}/private/Secret.make`,
              `${node}/Other.make`,
              "@effect/absent/SqliteClient.make",
            ],
            Option.none(),
            2,
            false,
            root
          );

          expect(found[0]?.matches.map((entry) => entry.modulePath)).toEqual([
            `${bun}/SqliteClient`,
            `${node}/SqliteClient`,
          ]);
          expect(found[1]?.matches.map((entry) => entry.signature)).toEqual([
            'export declare const make: "node";',
          ]);
          expect(found[2]?.matches[0]?.kind).toBe("interface");
          expect(found[3]?.matches[0]?.modulePath).toBe("effect/Effect");
          expect(found.slice(4).flatMap((group) => group.matches)).toEqual([]);

          const [list] = yield* searchBatch(
            ["SqliteClient"],
            Option.none(),
            20,
            true,
            root
          );

          expect(list?.matches.map((entry) => entry.symbol)).toEqual([
            "layer",
            "layerConfig",
            "make",
            "layer",
            "layerConfig",
            "make",
            "SqliteClientConfig",
            "SqliteClientConfig",
          ]);

          const [scoped] = yield* searchBatch(
            ["layerConfig"],
            Option.some(`${bun}/SqliteClient`),
            2,
            false,
            root
          );

          expect(scoped?.matches.map((entry) => entry.modulePath)).toEqual([
            `${bun}/SqliteClient`,
          ]);
        })
    );
    it.effect(
      "resolves other declared adapters without an alias and honors core module precedence",
      () =>
        Effect.gen(function* precedence() {
          const root = yield* workspace();
          const pkg = "@effect/example";
          yield* install(root, "packages/other", pkg, "example");
          const base = `packages/other/node_modules/${pkg}/dist`;
          yield* writeFile(
            root,
            `${base}/ExampleClient.d.ts`,
            "export declare const make: number;"
          );
          yield* writeFile(
            root,
            `${base}/Effect.d.ts`,
            "export declare const adapterOnly: number;"
          );

          const [short, core, qualified] = yield* searchBatch(
            [
              "ExampleClient.make",
              "Effect.adapterOnly",
              `${pkg}/Effect.adapterOnly`,
            ],
            Option.none(),
            1,
            false,
            root
          );

          expect(short?.matches[0]?.modulePath).toBe(`${pkg}/ExampleClient`);
          expect(core?.matches).toEqual([]);
          expect(qualified?.matches[0]?.modulePath).toBe(`${pkg}/Effect`);
        })
    );
    it.effect(
      "ignores undeclared, out-of-workspace and conflicting links and rechecks after changes",
      () =>
        Effect.gen(function* conflicts() {
          const root = yield* workspace();

          const lookup = () =>
            searchBatch(
              ["SqliteClient.make", `${bun}/SqliteClient.make`],
              Option.none(),
              1,
              false,
              root
            ).pipe(
              Effect.map((groups) =>
                groups.flatMap((group) =>
                  group.matches.map((match) => match.signature)
                )
              )
            );

          yield* install(root, "outside", bun, "outside");
          yield* install(root, "packages/old", bun, "undeclared");
          yield* writeFile(root, "packages/old/package.json", '{"name":"old"}');
          expect(yield* lookup()).toEqual([]);
          yield* install(root, "packages/db", bun, "one");
          expect(yield* lookup()).toEqual([
            'export declare const make: "one";',
            'export declare const make: "one";',
          ]);
          yield* install(root, "packages/group/other", bun, "two");
          expect(yield* lookup()).toEqual([]);
        })
    );
  }
);
