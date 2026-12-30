import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, test } from "@effect/vitest";
import { Schema } from "effect";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import type { Fixture } from "./test/fixture.ts";
import { fixture, ToolingTurbo, Turbo, root } from "./test/fixture.ts";

const verifyLibraryPack = (repo: Fixture, dir: string) => {
  const privateFiles = [
    "src/.env",
    "src/.env.local",
    "src/.dev.vars",
    "src/key.pem",
    "dist/local.key",
  ];

  for (const file of privateFiles) {
    repo.write(`${dir}/${file}`, "fixture\n");
  }

  // Why: skip prepack so a fresh build cannot mask an overly broad dist allowlist.
  const archive = repo.file("../library.tgz");

  const options = {
    cwd: repo.file(dir),
    env: repo.env,
    encoding: "utf-8",
  } as const;

  const pack = spawnSync(
    process.execPath,
    ["pm", "pack", "--ignore-scripts", "--filename", archive],
    options
  );

  assert.equal(pack.status, 0, pack.stderr);
  const listing = spawnSync("tar", ["-tzf", archive], options);
  assert.equal(listing.status, 0, listing.stderr);
  const entries = new Set(listing.stdout.split(/\r?\n/u));

  for (const file of [
    "src/index.ts",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/index.js.map",
    "dist/index.d.ts.map",
  ]) {
    assert.ok(entries.has(`package/${file}`), file);
  }

  for (const file of privateFiles) {
    assert.ok(!entries.has(`package/${file}`), file);
  }
};

describe("offline Turborepo generators", () => {
  test("validation, duplicate outputs and formatting fail before writes and clear the plan", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.write(
      "turbo/generators/templates/custom.hbs",
      "{{name}} {{constructor}} {{other}}"
    );
    repo.workspaceProgram(`
      const workspace = yield* Workspace.make;
      const original = yield* fs.readFileString("package.json");
      for (const [step, expected] of [
        [workspace.add("package.json", "{}"), /Already exists/],
        [workspace.add("./new.ts", new Uint8Array()), /Duplicate output/],
        [workspace.add("invalid.ts", "export const = ;"), /Cannot format invalid.ts/],
        [workspace.template("custom", { name: "Shop" }), /Missing constructor in custom/],
      ]) {
        const error = yield* Effect.flip(workspace.runPlan(Effect.gen(function* () {
          yield* workspace.update("package.json", "{}");
          yield* workspace.add("new.ts", "export {};");
          yield* step;
        })));
        assert.ok(error instanceof WorkspaceError);
        assert.match(error.message, expected);
        assert.equal(yield* fs.readFileString("package.json"), original);
        assert.equal(yield* fs.exists("new.ts"), false);
        assert.equal(yield* workspace.runPlan(Effect.void), "Wrote 0 files");
      }

      const completed = yield* workspace.runPlan(workspace.add("new.ts", "export {}"));
      assert.equal(completed, "Wrote 1 files");
      assert.equal(yield* fs.readFileString("new.ts"), "export {};\\n");
    `);
    assert.equal(repo.read("new.ts"), "export {};\n");
  });

  test("a later write failure cleans up new outputs before editing existing files", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const original = repo.read("package.json");
    repo.workspaceProgram(`
      const workspace = yield* Workspace.make;
      yield* Effect.flip(workspace.runPlan(Effect.gen(function* () {
        yield* workspace.update("package.json", "{}");
        yield* workspace.add("new.ts", "export {};");
        yield* workspace.add("new.ts/nested.ts", "export {};");
      })));
      assert.equal(yield* workspace.runPlan(Effect.void), "Wrote 0 files");
    `);
    assert.equal(existsSync(repo.file("new.ts")), false);
    assert.equal(repo.read("package.json"), original);
  });

  test("generators resolve the workspace from a package directory", async () => {
    const repo = await fixture(makeTestDir("gen-"));

    const result = repo.invoke([
      "--cwd",
      "packages/testing",
      "gen",
      "mutation",
      "--args",
      "101",
    ]);

    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /breakThreshold/u);
  });

  test("positional answers use defaults without prompting", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.generate("package", "demo-lib", "library", "Demo library.");
    repo.generate("env", "demo-lib", "proton-pass", "--root", ".");
    assert.ok(repo.read(".env.schema").includes("pass://My App/"));
  });

  test("slices reject duplicate public names before writing", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("demo-lib", "library", "Demo library.");
    repo.seedAction("slice", {
      packageDir: "demo-lib",
      name: "billing",
      entity: "Invoice",
    });
    const index = "packages/demo-lib/src/index.ts";
    repo.write(
      index,
      `${repo.read(index)}
export const first = 1, Payment = 2;
export { Invoice as InvalidReceipt, Invoice as OrderService } from "#billing/billing";
`
    );

    const publicNames = ["Invoice", "InvalidInvoice", "InvoiceService"];
    const aliases = ["Receipt", "Order"];

    for (const entity of [...publicNames, ...aliases, "Payment"]) {
      assert.match(
        repo.rejectUnchanged([index], "slice", {
          packageDir: "demo-lib",
          name: "invoicing",
          entity,
        }),
        /Already exported/u
      );
    }

    const dir = "packages/demo-lib";
    assert.equal(existsSync(repo.file(`${dir}/src/invoicing`)), false);
    assert.equal(existsSync(repo.file(`${dir}/test/invoicing.test.ts`)), false);
  });

  test(
    "nested packages build transitive dependencies from a cold cache",
    { timeout: 120_000 },
    async () => {
      const repo = await fixture(makeTestDir("gen-"));
      const base = "packages/platform/base";
      const middle = "packages/middle";
      const app = "apps/consumer";
      const lintConfig = repo.read("oxlint.config.ts");

      repo.generate("package", "base", "library", "Base.", "platform");
      assert.equal(repo.pkg(base).name, "@starter/base");
      assert.deepEqual(repo.pkg().workspaces, [
        "apps/*",
        "packages/*",
        "tooling",
        "packages/platform/*",
      ]);
      assert.partialDeepStrictEqual(repo.json(`${base}/tsconfig.json`), {
        extends: "../../../tsconfig.base.json",
        include: ["src"],
      });
      assert.partialDeepStrictEqual(repo.json(`${base}/tsconfig.test.json`), {
        extends: "../../../tsconfig.test.json",
      });
      assert.ok(
        repo
          .read(`${base}/vitest.config.ts`)
          .includes('"../../../packages/testing/support/setup.ts"')
      );
      assert.ok(
        repo
          .read(`${base}/test/architecture.test.ts`)
          .includes("@starter/testing/architecture")
      );

      const packageJson = repo.read("package.json");
      const source = repo.read(`${base}/src/index.ts`);
      assert.match(
        repo.reject("package", "nested-app", "app", "App.", "platform"),
        /Only libraries support a group/u
      );
      assert.equal(repo.read("package.json"), packageJson);
      assert.equal(repo.read(`${base}/src/index.ts`), source);

      repo.seedPackage("middle", "library", "Middle.");
      repo.seedPackage("consumer", "app", "Consumer.");
      repo.write(
        `${base}/src/index.ts`,
        `${source}\nexport const baseValue = 1;\n`
      );
      repo.write(
        `${middle}/src/index.ts`,
        `${repo.read(`${middle}/src/index.ts`)}\nexport { baseValue } from "@starter/base";\n`
      );
      repo.write(
        `${app}/src/index.ts`,
        `${repo.read(`${app}/src/index.ts`)}\nexport { baseValue } from "@starter/middle";\n`
      );

      for (const [dir, dependency] of [
        [middle, "@starter/base"],
        [app, "@starter/middle"],
      ] as const) {
        const manifest = repo.pkg(dir);

        repo.writeJson(`${dir}/package.json`, {
          ...manifest,
          dependencies: {
            ...manifest.dependencies,
            [dependency]: "workspace:*",
          },
        });
      }

      const builds = [
        "@starter/base#build",
        "@starter/consumer#build",
        "@starter/middle#build",
        "@starter/testing#build",
      ];

      const cleans = builds.map((edge) => edge.replace("#build", "#clean"));
      const turbo = repo.parse("turbo.json", Turbo);
      const toolingTurbo = repo.parse("tooling/turbo.json", ToolingTurbo);

      assert.deepEqual(turbo.tasks["//#lint"].dependsOn, builds);
      assert.deepEqual(turbo.tasks["//#test:clean"].dependsOn, cleans);
      assert.deepEqual(turbo.tasks["//#test:build"].dependsOn, [
        "//#test:clean",
        ...builds,
      ]);
      assert.deepEqual(toolingTurbo.tasks.test.dependsOn, [
        "test:contracts",
        ...builds,
      ]);
      assert.deepEqual(toolingTurbo.tasks["test:workspace"].dependsOn, [
        "test:contracts",
        "//#test:build",
        ...builds,
      ]);

      repo.gitInit();
      rmSync(repo.file("generator-entry.js"));
      // Invariant: install only after detaching the shared dependency junction.
      rmSync(repo.file("node_modules"));

      const cache = spawnSync(process.execPath, ["pm", "cache"], {
        cwd: root,
        encoding: "utf-8",
      });

      assert.equal(cache.status, 0, cache.stderr);
      copyFileSync(path.join(root, "bun.lock"), repo.file("bun.lock"));

      const install = spawnSync(process.execPath, ["install", "--offline"], {
        cwd: repo.file("."),
        env: { ...repo.env, BUN_INSTALL_CACHE_DIR: cache.stdout.trim() },
        encoding: "utf-8",
        timeout: 30_000,
      });

      assert.equal(install.status, 0, install.stdout + install.stderr);
      assert.doesNotMatch(install.stderr, /\b(?:warn|error|warning)\b/iu);
      repo.run(
        "oxfmt",
        "package.json",
        "turbo.json",
        "tsconfig.json",
        "opencode.jsonc",
        base,
        middle,
        app
      );
      assert.equal(existsSync(repo.file(".turbo/cache")), false);

      for (const dir of [base, middle, app, "packages/testing"]) {
        assert.equal(existsSync(repo.file(`${dir}/dist`)), false);
      }

      const check = repo.invoke(["--silent", "check"], { TURBO_FORCE: "true" });
      const cold = check.stdout + check.stderr;
      assert.equal(check.status, 0, cold);
      assert.doesNotMatch(
        cold,
        /cache hit|test:generators:|unexpected Vitest stderr/iu
      );
      assert.match(cold, /test:workspace: Vitest passed cleanly/u);
      assert.ok(existsSync(repo.file(`${base}/dist/index.js`)));
      assert.ok(existsSync(repo.file(`${middle}/dist/index.js`)));
      assert.ok(existsSync(repo.file(`${app}/dist/index.js`)));
      assert.ok(existsSync(repo.file(`${app}/dist/main.js`)));
      assert.equal(repo.read("oxlint.config.ts"), lintConfig);
    }
  );

  test("nested packages support slices, env, oracles and mutation scopes", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const dir = "packages/platform/shop";
    const lintConfig = repo.read("oxlint.config.ts");

    repo.seedAction("package", {
      name: "shop",
      kind: "library",
      description: "Shop.",
      group: "platform",
    });
    repo.generate("slice", "shop", "billing", "Invoice");
    assert.ok(existsSync(repo.file(`${dir}/src/billing/model.ts`)));
    repo.seedAction("slice", {
      packageDir: dir,
      name: "orders",
      entity: "Order",
    });
    assert.ok(existsSync(repo.file(`${dir}/src/orders/model.ts`)));

    repo.seedAction("env", {
      packageDir: dir,
      secretProvider: "env",
      vaultName: "My App",
    });
    assert.ok(repo.read(`${dir}/src/index.ts`).includes("AppConfigService"));
    assert.ok(existsSync(repo.file(`${dir}/src/config.ts`)));

    repo.seedAction("oracles", { packageDir: dir });
    const oracleConfig = repo.read(`${dir}/vitest.oracle.config.ts`);
    assert.ok(
      oracleConfig.includes(
        'setupFiles: ["../../../packages/testing/support/setup.ts"]'
      )
    );
    assert.partialDeepStrictEqual(repo.json(`${dir}/tsconfig.test.json`), {
      include: ["vitest.oracle.config.ts"],
    });

    const oracles = repo.run("tooling/oracles/run.ts").replaceAll("\\", "/");
    assert.ok(
      oracles.includes(`skipping ${dir}: no test/**/*.oracle.ts files found`),
      oracles
    );

    repo.seedAction("mutation", { breakThreshold: "90" });
    repo.write(
      "nested-scopes.ts",
      `import { discoverPackages, resolveScope } from "./tooling/mutation/scopes.ts";

const packages = discoverPackages(".", true);
await Bun.write(
  "nested-scopes.json",
  JSON.stringify({ packages, nested: resolveScope(packages, "shop") })
);
`
    );
    repo.run("nested-scopes.ts");

    const scopes = repo.parse(
      "nested-scopes.json",
      Schema.Struct({
        packages: Schema.Array(Schema.String),
        nested: Schema.Array(Schema.String),
      })
    );

    assert.ok(scopes.packages.includes(dir));
    assert.ok(scopes.packages.includes("packages/testing"));
    assert.deepEqual(scopes.nested, [dir]);
    assert.equal(repo.read("oxlint.config.ts"), lintConfig);

    repo.linkTestingPackage(dir);
    repo.run("--silent", "--cwd", dir, "build");
    const tests = repo.run("--silent", "--cwd", dir, "test");
    assert.match(tests, /\bpassed\b/u);
    repo.run("--silent", "workspace:sync:check");
    repo.boundaries();
  });

  test("libraries and apps support cached builds, packaging and boundaries", async () => {
    const repo = await fixture(makeTestDir("gen-"));

    for (const [name, kind, dir] of [
      ["demo-lib", "library", "packages/demo-lib"],
      ["demo-app", "app", "apps/demo-app"],
    ] as const) {
      repo.seedPackage(name, kind, "Generated package.");
      const pkg = repo.pkg(dir);
      const app = kind === "app";
      assert.partialDeepStrictEqual(pkg, {
        name: `@starter/${name}`,
        private: true,
        scripts: { test: "strict-vitest" },
        devDependencies: {
          "@effect/vitest": "catalog:testing",
          "@starter/testing": "workspace:*",
        },
      });
      assert.equal(pkg.sideEffects, app ? undefined : false);
      assert.equal(pkg.exports?.["."], app ? undefined : "./dist/index.js");
      assert.ok(pkg.imports?.["#*"] !== undefined);
      assert.equal(
        pkg.dependencies?.["effect"] ?? pkg.devDependencies["effect"],
        "catalog:effect"
      );
      assert.equal(
        pkg.dependencies?.["@effect/platform-bun"],
        app ? "catalog:effect" : undefined
      );
      assert.partialDeepStrictEqual(repo.json(`${dir}/tsconfig.json`), {
        compilerOptions: { types: app ? ["bun"] : [] },
      });
      assert.equal(existsSync(repo.file(`${dir}/turbo.json`)), app);

      const opposite = app ? "library" : "app";
      assert.match(
        repo.reject("package", name, opposite, "Duplicate"),
        /Already exists/u
      );
    }

    repo.boundaries();
    const dirs = ["packages/demo-lib", "apps/demo-app"];
    const build = () => repo.run("--silent", "build");
    const cold = build();
    assert.doesNotMatch(cold, /cache hit/u);

    for (const dir of dirs) {
      repo.write(`${dir}/src/removed.ts`, "export const removed = true;\n");
    }

    build();

    for (const dir of dirs) {
      assert.ok(existsSync(repo.file(`${dir}/dist/removed.js`)));
      rmSync(repo.file(`${dir}/src/removed.ts`));
    }

    const restored = build();

    for (const dir of dirs) {
      assert.ok(
        restored.includes(`${path.basename(dir)}:build: cache hit`),
        restored
      );
      assert.ok(existsSync(repo.file(`${dir}/dist/index.js`)));
      assert.equal(existsSync(repo.file(`${dir}/dist/removed.js`)), false);
    }

    assert.ok(existsSync(repo.file("apps/demo-app/dist/main.js")));
    verifyLibraryPack(repo, "packages/demo-lib");
  });
});
