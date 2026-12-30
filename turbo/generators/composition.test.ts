import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { BunServices } from "@effect/platform-bun";
import { describe, it } from "@effect/vitest";
import { Effect, FileSystem, Schema } from "effect";

import { runChecked } from "../../tooling/test/helpers.ts";
import type { Fixture } from "./test/fixture.ts";
import {
  scopedFixture,
  testingDocs,
  ToolingTurbo,
  Turbo,
  assertGuidance,
  verifyProvider,
} from "./test/fixture.ts";

const verifyMutationScopes = (repo: Fixture) => {
  // Resolution must reach the real config's top-level guards before defineConfig.
  // Put the offline dependency outside the shared node_modules junction.
  const dependency = repo.file("../node_modules/@systemfsoftware/stryker-js");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(
    path.join(dependency, "config.js"),
    "export const defineConfig = (config) => config;\n"
  );

  repo.write(
    "inspect-mutation.mjs",
    `
import assert from "node:assert/strict";
import path from "node:path";
import vitest from "./tooling/mutation/vitest.config.ts";
import configure from "./stryker.config.ts";

for (const [specifier, source] of [
  ["@my-org/accounts", "packages/accounts/src/index.ts"],
  ["@my-org/testing", "packages/testing/support/index.ts"],
  ["@my-org/testing/architecture", "packages/testing/support/architecture.ts"],
]) {
  const alias = vitest.resolve.alias.find(({ find }) => find.test(specifier));
  assert.equal(alias?.replacement, path.resolve(source), specifier);
}
assert.ok(!vitest.test.include.includes("packages/testing/test/**/*.test.ts"));
const config = configure({ isCi: false });
assert.ok(config.ignorePatterns.includes(".alchemy"));
console.log(JSON.stringify({
  include: vitest.test.include,
  mutate: config.mutate,
  incremental: config.incrementalFile,
  html: config.htmlReporter.fileName,
  json: config.jsonReporter.fileName,
}));
`
  );

  const paths = (scope: string) => {
    const result = repo.invoke(["inspect-mutation.mjs"], {
      MUTATION_SCOPE: scope,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");

    return result.stdout;
  };

  assert.equal(paths(""), paths("  "));
  const bare = paths("accounts");
  assert.match(bare, /reports\/mutation\/packages\/accounts\/mutation\.html/u);
  assert.match(bare, /stryker-incremental-packages-accounts\.json/u);
  mkdirSync(repo.file("packages/packages/src"), { recursive: true });
  repo.writeJson("packages/packages/package.json", {
    name: "@my-org/packages",
  });
  assert.equal(bare, paths("packages/accounts"));
  assert.equal(bare, paths("./packages/accounts/"));

  mkdirSync(repo.file("apps/accounts/src"), { recursive: true });
  repo.writeJson("apps/accounts/package.json", { name: "@my-org/other" });

  for (const [scope, message] of [
    ["missing", 'Unknown MUTATION_SCOPE "missing"'],
    [
      "accounts",
      'Ambiguous MUTATION_SCOPE "accounts". Specify one of: apps/accounts, packages/accounts',
    ],
  ] as const) {
    const result = repo.invoke(["stryker.config.ts"], {
      MUTATION_SCOPE: scope,
    });

    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(message), result.stderr);
  }

  const qualified = repo.invoke(["stryker.config.ts"], {
    MUTATION_SCOPE: "packages/accounts",
  });

  assert.equal(qualified.status, 0, qualified.stderr);
  assert.equal(qualified.stderr, "");
};

const check = Effect.fn("Generator.check")(function* check(
  repo: Fixture,
  ...args: string[]
) {
  const { stdout, stderr } = yield* runChecked(
    process.execPath,
    ["run", ...args],
    {
      cwd: repo.file("."),
      env: repo.env,
    }
  ).pipe(Effect.timeout("30 seconds"));

  assert.equal(stderr, "", args.join(" "));
  assert.doesNotMatch(
    stdout,
    /\b(?:warning|error|hint|suggestion|notice)[: ]/iu
  );

  return stdout;
});

const verify = (repo: Fixture, pkgDir: string) => {
  repo.linkTestingPackage(pkgDir);

  return Effect.gen(function* verifyPackage() {
    assert.equal(
      yield* check(repo, "tsrs", "--noEmit", "-p", `${pkgDir}/tsconfig.json`),
      ""
    );
    assert.equal(
      yield* check(repo, "tsrs", "-p", `${pkgDir}/tsconfig.test.json`),
      ""
    );
    const output = yield* check(repo, "--silent", "--cwd", pkgDir, "test");
    assert.match(output, /\bpassed\b/u);
  });
};

const verifyOfflineInfra = (repo: Fixture) => {
  const suites = [
    "architecture",
    "platform",
    "deployment",
    "release",
    "cloudflare",
  ].map((name) => `test/${name}.test.ts`);

  const config = "packages/infra/tsconfig.offline.json";
  repo.writeJson(config, {
    extends: "./tsconfig.test.json",
    include: [
      "cli.ts",
      "src/cloudflare/login.ts",
      "src/cloudflare/worker.ts",
      "src/deployment/smoke.ts",
      "src/deployment/release.ts",
      "src/deployment/target.ts",
      "src/deployment/verification.ts",
      "src/platform/**/*.ts",
      ...suites,
      "test/edge.ts",
      "test/support/**/*.ts",
      "vitest*.config.ts",
    ],
  });

  return Effect.gen(function* verifyInfra() {
    assert.equal(yield* check(repo, "tsrs", "--noEmit", "-p", config), "");

    const output = yield* check(
      repo,
      "--silent",
      "--cwd",
      "packages/infra",
      "test",
      ...suites
    );

    assert.match(output, /\bpassed\b/u);
  });
};

describe("offline Turborepo generators", () => {
  it.live(
    "all seven generators compose in a renamed workspace",
    () =>
      Effect.gen(function* composeGenerators() {
        const fs = yield* FileSystem.FileSystem;
        const repo = yield* scopedFixture();
        const library = "packages/accounts";
        const app = "apps/web-cli";
        const infra = "packages/infra";
        const tags = Schema.Struct({ tags: Schema.Array(Schema.String) });
        const lintConfig = repo.read("oxlint.config.ts");

        const environment = ".codex/environments/environment.toml";
        repo.write(environment, 'version = 1\r\nname = "effect-starter"\r\n');
        repo.seedAction("init", {
          projectName: "my-app",
          scope: "@my-org",
          description: "Effect application.",
        });
        assert.equal(
          repo.read(environment),
          'version = 1\r\nname = "my-app"\r\n'
        );
        assert.equal(repo.pkg().name, "my-app");
        assert.equal(repo.pkg().scripts["test"], "turbo run test:workspace");
        assert.equal(
          repo.pkg().scripts["test:generators"],
          "turbo run test:generators"
        );
        assert.equal(repo.pkg().scripts["test:clean"], undefined);
        assert.equal(repo.pkg().scripts["test:build"], undefined);

        for (const script of [
          "doctor",
          "toolchain:sync",
          "toolchain:sync:check",
          "workspace:sync",
          "workspace:sync:check",
        ]) {
          assert.ok(Object.hasOwn(repo.pkg().scripts, script), script);
        }

        assert.equal(
          repo.pkg().devDependencies["@my-org/tooling"],
          "catalog:tooling"
        );
        assert.equal(
          repo.pkg().catalogs?.["tooling"]?.["@my-org/tooling"],
          "workspace:*"
        );
        assert.equal(repo.pkg().devDependencies["@starter/tooling"], undefined);
        assert.equal(repo.pkg("tooling").name, "@my-org/tooling");
        const toolingTurbo = repo.parse("tooling/turbo.json", ToolingTurbo);
        assert.partialDeepStrictEqual(toolingTurbo, {
          tasks: {
            test: {
              dependsOn: ["test:contracts", "@my-org/testing#build"],
            },
            "test:contracts": { dependsOn: ["@my-org/testing#build"] },
            "test:workspace": {
              dependsOn: [
                "test:contracts",
                "//#test:build",
                "@my-org/testing#build",
              ],
            },
          },
        });
        assert.deepEqual(
          repo.parse("turbo.json", Turbo).tasks["//#lint"].dependsOn,
          ["@my-org/testing#build"]
        );
        assert.deepEqual(
          repo.parse("turbo.json", Turbo).tasks["//#test:clean"].dependsOn,
          ["@my-org/testing#clean"]
        );
        assert.deepEqual(
          repo.parse("turbo.json", Turbo).tasks["//#test:build"].dependsOn,
          ["//#test:clean", "@my-org/testing#build"]
        );
        assert.partialDeepStrictEqual(repo.pkg("packages/testing"), {
          name: "@my-org/testing",
          description: "Shared Effect test utilities and harness.",
        });
        assert.ok(
          repo.read("README.md").startsWith("# my-app\n\nEffect application.\n")
        );
        assert.doesNotMatch(
          repo.read("README.md"),
          /^## Starting a project$/mu
        );
        assert.doesNotMatch(repo.read("AGENTS.md"), /`bun run gen`.*`init`/u);

        for (const doc of ["README.md", "AGENTS.md", ...testingDocs]) {
          const content = repo.read(doc);
          assert.ok(content.includes("@my-org/testing"), doc);
          assert.doesNotMatch(
            content,
            /@starter\/(?:testing|tooling)|use the project scope after initialization/u
          );
        }

        repo.seedPackage("accounts", "library", "Account domain.");
        repo.seedPackage("web-cli", "app", "CLI app.");

        const builds = [
          "@my-org/accounts#build",
          "@my-org/testing#build",
          "@my-org/web-cli#build",
        ];

        const cleans = [
          "@my-org/accounts#clean",
          "@my-org/testing#clean",
          "@my-org/web-cli#clean",
        ];

        const seededTurbo = repo.parse("tooling/turbo.json", ToolingTurbo);
        const seededRoot = repo.parse("turbo.json", Turbo);

        assert.deepEqual(seededTurbo.tasks.test.dependsOn, [
          "test:contracts",
          ...builds,
        ]);
        assert.deepEqual(seededTurbo.tasks["test:workspace"].dependsOn, [
          "test:contracts",
          "//#test:build",
          ...builds,
        ]);
        assert.deepEqual(seededTurbo.tasks["test:contracts"].dependsOn, [
          "test:inputs",
          "@my-org/testing#build",
        ]);
        assert.deepEqual(seededRoot.tasks["//#lint"].dependsOn, builds);
        assert.deepEqual(seededRoot.tasks["//#test:clean"].dependsOn, cleans);
        assert.deepEqual(seededRoot.tasks["//#test:build"].dependsOn, [
          "//#test:clean",
          ...builds,
        ]);
        assert.ok(
          repo.read(`${app}/src/main.ts`).includes("BunRuntime.runMain")
        );
        assert.deepEqual(repo.parse(`${app}/turbo.json`, tags).tags, ["app"]);
        assert.equal(repo.pkg(app).scripts["start"], "bun run src/main.ts");
        assert.equal(repo.read("oxlint.config.ts"), lintConfig);

        for (const [target, dir, slice, entity, pkg] of [
          ["accounts", library, "billing", "Invoice", "@my-org/accounts"],
          [app, app, "reporting", "Report", "@my-org/web-cli"],
        ] as const) {
          assert.ok(
            repo
              .read(`${dir}/test/architecture.test.ts`)
              .includes("@my-org/testing/architecture")
          );
          repo.seedAction("slice", {
            packageDir: target,
            name: slice,
            entity,
          });
          const source = `${dir}/src/${slice}`;
          assert.ok(
            repo.read(`${source}/model.ts`).includes(`"${pkg}/${entity}"`)
          );
          assert.ok(
            repo
              .read(`${source}/service.ts`)
              .includes(`"${pkg}/${slice}/service/${entity}Service"`)
          );
        }

        const index = `${library}/src/index.ts`;
        const source = repo.read(index);
        const facade = source.slice(source.indexOf("export {"));
        assert.match(
          facade,
          /^export \{[^}]+\} from "#billing\/billing";\s*$/u
        );
        repo.write(index, facade);
        yield* fs.remove(repo.file(`${library}/test/index.test.ts`));
        repo.run("oxlint", "--max-warnings", "0", index);

        repo.seedAction("oracles", { packageDir: library });
        repo.seedAction("env", {
          packageDir: library,
          secretProvider: "env",
          vaultName: "My App",
        });
        const schema = repo.read(".env.schema");
        verifyProvider(schema, false);
        repo.seedAction("env", {
          packageDir: app,
          secretProvider: "env",
          vaultName: "My App",
        });
        assert.equal(repo.read(".env.schema"), schema);

        repo.seedAction("infra", {
          appSlug: "my-app",
          domain: "example.com",
          profile: "my-app",
          secretProvider: "proton-pass",
        });
        assert.equal(repo.pkg(infra).name, "@my-org/infra");
        assert.equal(repo.pkg().scripts["env:check"], "varlock load");
        assert.equal(repo.pkg().scripts["env:run"], "varlock run --");
        assert.deepEqual(repo.parse(`${infra}/turbo.json`, tags).tags, [
          "infra",
        ]);
        assert.equal(repo.read(".env.schema"), schema);
        const credentials = repo.read(`${infra}/.env.schema`);
        verifyProvider(credentials, true);

        for (const field of ["email", "idp_id"]) {
          assert.ok(
            credentials.includes(
              `protonPass("pass://my-app/Cloudflare Access/${field}")`
            )
          );
        }

        assert.equal(
          repo.pkg(infra).devDependencies["@varlock/proton-pass-plugin"],
          "catalog:tooling"
        );
        repo.seedAction("oracles", { packageDir: infra });
        const oracleConfig = repo.read(`${infra}/vitest.oracle.config.ts`);
        assert.ok(oracleConfig.includes('ALCHEMY_DIR: ".cache/alchemy-test"'));
        assert.ok(
          oracleConfig.includes('ALCHEMY_HOME: ".cache/alchemy-test/home"')
        );
        assert.ok(
          oracleConfig.includes('"../../packages/testing/support/setup.ts"')
        );
        const agents = repo.read("AGENTS.md");
        assert.ok(agents.includes("`ORACLE_SEED=42`"));
        assert.ok(
          agents.includes('$env:ORACLE_SEED="42"; bun run test:oracles')
        );
        const output = repo.run("tooling/oracles/run.ts").replaceAll("\\", "/");

        for (const dir of [library, infra]) {
          assert.ok(
            output.includes(
              `skipping ${dir}: no test/**/*.oracle.ts files found`
            ),
            output
          );
        }

        repo.seedAction("mutation", { breakThreshold: "90" });
        assertGuidance(repo);
        const guidance = repo.read("AGENTS.md");
        assert.ok(
          guidance.indexOf("<!-- END @tanstack/oracles -->") <
            guidance.indexOf("<!-- BEGIN varlock -->")
        );

        repo.offline();
        repo.run("--silent", "workspace:sync:check");

        for (const dir of [library, app, infra]) {
          repo.registered(dir);
        }

        assert.equal(repo.read("oxlint.config.ts"), lintConfig);

        repo.clean(
          library,
          app,
          infra,
          "packages/testing",
          "tooling",
          "turbo/generators",
          "package.json",
          "turbo.json",
          "tsconfig.json",
          "oxlint.config.ts",
          "oxfmt.config.ts",
          "stryker.config.ts",
          "mcp.json",
          "README.md",
          "AGENTS.md",
          "opencode.jsonc"
        );

        yield* Effect.all(
          [
            verify(repo, library),
            verify(repo, app),
            verify(repo, "packages/testing"),
            verifyOfflineInfra(repo),
          ],
          { concurrency: 4, discard: true }
        );
        repo.verifyTooling();
        repo.boundaries();

        const generatedFiles = yield* fs.glob(
          [
            "{apps,packages}/*/{src,test}/**/*.ts",
            "tooling/{oracles,mutation}/**/*.ts",
            "stryker.config.ts",
          ],
          { root: repo.file(".") }
        );

        for (const file of generatedFiles) {
          assert.doesNotMatch(repo.read(file), /\{\{\w+\}\}/u, file);
        }

        verifyMutationScopes(repo);
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 120_000 }
  );
});
