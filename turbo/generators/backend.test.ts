import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, test } from "@effect/vitest";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import type { Fixture } from "./test/fixture.ts";
import { fixture, root } from "./test/fixture.ts";

const installBackend = (repo: Fixture) => {
  repo.gitInit();
  rmSync(repo.file("generator-entry.js"));

  // Invariant: detach the junction before Bun resolves optional SQLite drivers.
  rmSync(repo.file("node_modules"));
  copyFileSync(path.join(root, "bun.lock"), repo.file("bun.lock"));

  const cache = spawnSync(process.execPath, ["pm", "cache"], {
    cwd: root,
    encoding: "utf-8",
  });

  assert.equal(cache.status, 0, cache.stderr);

  const install = spawnSync(process.execPath, ["install", "--prefer-offline"], {
    cwd: repo.file("."),
    env: { ...repo.env, BUN_INSTALL_CACHE_DIR: cache.stdout.trim() },
    encoding: "utf-8",
    timeout: 30_000,
  });

  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.doesNotMatch(install.stderr, /\b(?:warn|error|warning)\b/iu);
};

const metadata = [
  "package.json",
  "tsconfig.json",
  "turbo.json",
  "tooling/turbo.json",
];

describe("backend generators", () => {
  test("a paired RPC scaffold is all-or-nothing and reuses an explicit contract", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedAction("init", {
      projectName: "custom",
      scope: "@example",
      description: "Custom workspace",
    });
    repo.seedPackage("occupied", "app", "Existing app");
    const existing = "apps/occupied/src/index.ts";
    repo.rejectUnchanged([...metadata, existing], "rpc-app", {
      name: "occupied",
      description: "Taken",
    });
    assert.equal(existsSync(repo.file("packages/occupied-contracts")), false);

    for (const name of ["cli", "mcp", "rpc-app"]) {
      repo.rejectUnchanged(metadata, name, {
        name: "client",
        description: "Adapter",
        contractsDir: "apps/occupied",
      });
      assert.equal(existsSync(repo.file("apps/client")), false);
    }

    repo.seedAction("rpc-app", { name: "api", description: "API" });
    const contract = "packages/api-contracts/src/index.ts";
    const before = repo.read(contract);
    repo.seedAction("rpc-app", {
      name: "replica",
      description: "Second listener",
      contractsDir: "api-contracts",
    });
    assert.equal(repo.read(contract), before);
    assert.equal(existsSync(repo.file("packages/replica-contracts")), false);
    assert.equal(
      repo.pkg("apps/replica").dependencies?.["@example/api-contracts"],
      "workspace:*"
    );
    repo.seedPackage("shared", "library", "Shared API", "platform");
    const contractsDir = "packages/platform/shared";
    const args = { name: "demo", description: "Demo", contractsDir };
    repo.rejectUnchanged(metadata, "cli", args);
    repo.seedAction("rpc-app", args);
    repo.seedAction("rpc-app", { ...args, name: "consumer" });
    assert.equal(
      repo.pkg("apps/consumer").dependencies?.["@example/shared"],
      "workspace:*"
    );
    repo.clean(contractsDir);
    repo.seedAction("mcp", { ...args, name: "tools" });
    assert.match(repo.read("apps/tools/src/main.ts"), /@example\/tools/u);
    repo.run("--silent", "workspace:sync:check");
  });

  test("rejects incompatible driver pins and duplicate stores before publishing", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const pkg = repo.pkg();
    repo.writeJson("package.json", {
      ...pkg,
      catalogs: {
        ...pkg.catalogs,
        effect: {
          ...pkg.catalogs?.["effect"],
          "@effect/sql-sqlite-node": "3.0.0",
        },
      },
    });
    assert.match(
      repo.rejectUnchanged(metadata, "sqlite", {
        name: "db",
        description: "Database",
      }),
      /Conflicting catalogs.effect/u
    );
    assert.equal(existsSync(repo.file("packages/db")), false);

    repo.seedPackage("files", "library", "Private files");
    const packageDir = "packages/files";
    repo.seedAction("artifact-store", { packageDir });
    repo.rejectUnchanged(
      [...metadata, `${packageDir}/src/index.ts`, `${packageDir}/package.json`],
      "artifact-store",
      { packageDir }
    );
    repo.clean(packageDir);
  });

  test("builds and exercises the connected backend on an isolated install", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const db = "packages/data/storage";
    const contracts = "packages/api-contracts";
    const apps = ["apps/api", "apps/command", "apps/bridge"];

    repo.generate("sqlite", "storage", "Storage", "data");
    repo.generate("artifact-store", db);
    repo.generate("rpc-app", "api", "Local API");
    repo.generate("cli", "command", "Command client", contracts);
    repo.generate("mcp", "bridge", "Local tools", contracts);

    for (const dir of [db, contracts, ...apps]) {
      repo.registered(dir);
    }

    assert.partialDeepStrictEqual(repo.pkg().catalogs?.["effect"], {
      "@effect/sql-sqlite-bun": "4.2.2",
      "@effect/sql-sqlite-node": "4.2.2",
    });
    assert.deepEqual(repo.pkg(db).imports?.["#sqlite"], {
      bun: "@effect/sql-sqlite-bun/SqliteClient",
      default: "@effect/sql-sqlite-node/SqliteClient",
    });
    assert.partialDeepStrictEqual(repo.pkg(db).dependencies, {
      "@effect/sql-sqlite-bun": "catalog:effect",
      "@effect/sql-sqlite-node": "catalog:effect",
    });

    for (const dir of apps) {
      assert.equal(
        repo.pkg(dir).dependencies?.[repo.pkg(contracts).name],
        "workspace:*"
      );
    }

    repo.run("--silent", "workspace:sync:check");
    repo.run("oxfmt", "--check", ...metadata, db, contracts, ...apps);
    repo.run("oxfmt", "opencode.jsonc");
    installBackend(repo);
    const check = repo.invoke(["--silent", "check"]);
    const output = check.stdout + check.stderr;
    assert.equal(check.status, 0, output);
    assert.match(output, /test:workspace: Vitest passed cleanly/u);
    assert.match(output, /files in 7 packages, no issues found/u);
    // Why: Vitest uses Node's driver. Exercise the built package on Bun too.
    const smoke = `${db}/.cache/round-trip.ts`;
    repo.write(
      smoke,
      `
import assert from "node:assert/strict";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { ArtifactStore, Database, DatabaseConfig, stagedTransaction } from "@starter/storage";

await Effect.runPromise(Effect.gen(function* live() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const config = DatabaseConfig.make({ filename: path.join(dir, "db.sqlite"), backupDirectory: path.join(dir,"backups") });
  yield* Database.use(db => Effect.gen(function* roundTrip() {
    yield* db.transaction(query => query("insert into records (collection, id, payload) values ('items', 'a', '{}')"));
    const store = yield* ArtifactStore.make(dir);
    const stage = yield* stagedTransaction().pipe(Effect.provideService(ArtifactStore, store));
    const failure = yield* Effect.flip(stage(
      (query, putText) => Effect.gen(function* duplicate() {
        const file = yield* putText("private data");
        yield* query("insert into records (collection, id, payload) values ('items', ?, '{}')", [file.id]);
        yield* query("insert into records (collection, id, payload) values ('items', 'a', '{}')");
      }),
      db.transaction
    ));
    assert.equal(failure.operation, "query");
    assert.deepEqual(yield* store.list(), []);
    assert.equal((yield* db.read(query => query("select id from records"))).length, 1);
    const backup = yield* db.backup();
    assert.equal(yield* db.rehearse(backup.id), true);
    yield* db.transaction(query => query("delete from records"));
    yield* db.restore(backup.id);
    assert.equal((yield* db.read(query => query("select id from records")))[0]?.id, "a");
  })).pipe(Effect.provide(Database.layer(config)));
}).pipe(Effect.scoped, Effect.provide([BunServices.layer, SecureRandom.layerWebCrypto, Digest.layerWebCrypto])));
`
    );
    assert.equal(repo.run(smoke), "");

    for (const dir of [db, contracts, ...apps]) {
      assert.ok(existsSync(repo.file(`${dir}/dist/index.js`)), dir);
    }
  }, 120_000);
});
