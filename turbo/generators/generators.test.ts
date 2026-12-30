import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import { BunServices } from "@effect/platform-bun";
import { describe, it, test } from "@effect/vitest";
import { Effect, FileSystem } from "effect";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import { runChecked } from "../../tooling/test/helpers.ts";
import {
  fixture,
  scopedFixture,
  mutationOutputs,
  verifyProvider,
} from "./test/fixture.ts";

describe("offline Turborepo generators", () => {
  it.live(
    "concurrent fixtures sharing node_modules use separate Vitest caches",
    () =>
      Effect.forEach(
        [0, 1],
        (index) =>
          Effect.gen(function* verifyCache() {
            const fs = yield* FileSystem.FileSystem;
            const repo = yield* scopedFixture();

            repo.writeJson("bun.lock", {
              lockfileVersion: 1,
              workspaces: { "": { name: `fixture-${index}` } },
              packages: {},
            });
            repo.write("value.ts", `export const value = ${index};\n`);
            repo.write(
              "isolated.test.ts",
              `import { test, expect } from "vitest";
import { value } from "./value.ts";

test("fixture value", () => expect(value).toBe(${index}));
`
            );

            const { stdout, stderr } = yield* runChecked(
              process.execPath,
              ["run", "strict-vitest", "isolated.test.ts"],
              {
                cwd: repo.file("."),
                env: repo.env,
              }
            );

            assert.equal(stderr, "");
            assert.match(stdout, /"numPassedTests":1/u);
            assert.ok(
              (yield* fs.readDirectory(repo.file(".cache/strict-vitest")))
                .length > 0
            );
          }),
        { concurrency: 2, discard: true }
      ).pipe(Effect.provide(BunServices.layer))
  );

  test("env reuses matching schemas only when both settings are declared", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("shop", "library", "Shop.");

    const watched = [
      ".env.schema",
      "package.json",
      "AGENTS.md",
      "packages/shop/src/index.ts",
    ];

    const valid = "APP_ENV=development\nAPP_SECRET=\n";

    for (const [schema, error] of [
      [
        `# @plugin(@varlock/proton-pass-plugin)\n${valid}`,
        /already uses proton-pass/u,
      ],
      ["# APP_ENV=test\nAPP_SECRET=\n", /must declare APP_ENV/u],
      ["APP_ENV=test\n# APP_SECRET=\n", /must declare APP_SECRET/u],
    ] as const) {
      repo.write(".env.schema", schema);
      assert.match(
        repo.rejectUnchanged(watched, "env", {
          packageDir: "shop",
          secretProvider: "env",
          vaultName: "My App",
        }),
        error
      );
      assert.equal(existsSync(repo.file("packages/shop/src/config.ts")), false);
    }

    repo.write(".env.schema", valid);
    repo.generate("env", "shop", "env");
    assert.equal(repo.read(".env.schema"), valid);
    assert.ok(
      repo.read("packages/shop/src/index.ts").includes("AppConfigService")
    );
  });

  test("infra wires deployment scripts, dependencies and environment credentials", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.generate("infra", "demo-app", "example.com", "demo-profile", "env");
    const dir = "packages/infra";
    const manifest = repo.pkg(dir);
    const pkg = repo.pkg();
    const schema = repo.read(`${dir}/.env.schema`);
    verifyProvider(schema, false);
    assert.match(
      schema,
      /# @sensitive @required @type=email\nDEMO_APP_ACCESS_EMAIL=\n/u
    );
    assert.match(
      schema,
      /# @sensitive @required @type=uuid\nDEMO_APP_ACCESS_IDP_ID=\n/u
    );
    assert.equal(
      manifest.devDependencies["@varlock/proton-pass-plugin"],
      undefined
    );
    assert.partialDeepStrictEqual(manifest, {
      scripts: {
        release: "bun run cli.ts",
        test: "strict-vitest",
      },
      devDependencies: {
        "@starter/testing": "workspace:*",
      },
    });
    assert.deepEqual(pkg.catalogs?.["infrastructure"], {
      alchemy: "2.0.0-beta.88",
      "@alchemy.run/cloudflare": "2.0.0-beta.88",
      "@distilled.cloud/cloudflare": "1.0.0-rc.23",
    });
    const release = "bun run --cwd packages/infra release";
    assert.partialDeepStrictEqual(pkg.scripts, {
      "env:run": "bun run --cwd packages/infra env:run",
      "destroy:preview": `${release} destroy preview`,
      "infra:env": "bun run --cwd packages/infra env:check",
      verify: `${release} verify`,
    });

    for (const stage of ["staging", "production", "preview"]) {
      assert.partialDeepStrictEqual(pkg.scripts, {
        [`plan:${stage}`]: `bun run build && ${release} plan ${stage}`,
        [`deploy:${stage}`]: `${release} deploy ${stage}`,
        [`smoke:${stage}`]: `${release} smoke ${stage}`,
      });
    }

    assert.partialDeepStrictEqual(repo.json("opencode.jsonc"), {
      references: {
        alchemy: { repository: "alchemy-run/alchemy" },
        effect: { repository: "Effect-TS/effect" },
      },
    });
    repo.offline();
  });

  test("env adds the Proton Pass vault and plugin", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("demo-app", "app", "Demo app.");
    repo.generate("env", "apps/demo-app", "proton-pass", "Example Vault");
    const schema = repo.read(".env.schema");
    verifyProvider(schema, true);
    assert.ok(
      schema.includes('# APP_SECRET=protonPass("pass://Example Vault/')
    );
    assert.ok(
      schema.includes(
        "# @optional @type=enum(development, test, production)\nAPP_ENV=development\n"
      )
    );
    assert.ok(schema.includes("# @optional @sensitive\nAPP_SECRET=\n"));
    const pkg = repo.pkg();
    const plugin = "@varlock/proton-pass-plugin";
    assert.equal(pkg.catalogs?.["tooling"]?.[plugin], "2.0.3");
    assert.equal(pkg.devDependencies[plugin], "catalog:tooling");
    assert.equal(pkg.catalogs?.["tooling"]?.["varlock"], "1.26.0");
    assert.equal(pkg.devDependencies["varlock"], "catalog:tooling");
    repo.offline();
  });

  test("incomplete positional answers name the required arguments and missing fields", async () => {
    const repo = await fixture(makeTestDir("gen-"));

    for (const [generator, values, missing] of [
      ["init", ["demo"], "scope, description"],
      ["package", ["demo", "library"], "description"],
      ["slice", ["demo", "billing"], "entity"],
      ["infra", ["demo", "example.com"], "profile, secretProvider"],
      ["env", ["demo"], "secretProvider"],
    ] as const) {
      const message = repo.reject(generator, ...values);
      assert.ok(message.includes(`Expected ${generator} --args`), message);
      assert.ok(message.includes(`missing: ${missing}`), message);
    }
  });

  test("invalid inputs and occupied targets fail before touching the workspace", async () => {
    const repo = await fixture(makeTestDir("gen-"));

    const watched = [
      "package.json",
      "turbo.json",
      "tsconfig.json",
      "oxlint.config.ts",
      "packages/testing/package.json",
    ];

    for (const [name, fields] of [
      [
        "init",
        { projectName: "demo-app", scope: "invalid", description: "Example" },
      ],
      ["package", { name: "../escape", kind: "app", description: "Unsafe" }],
      [
        "package",
        {
          name: "grouped-app",
          kind: "app",
          description: "Unsafe",
          group: "shared",
        },
      ],
      [
        "package",
        {
          name: "bad-group",
          kind: "library",
          description: "Unsafe",
          group: "../escape",
        },
      ],
      ["slice", { packageDir: "testing", name: "billing", entity: "Invoice" }],
      [
        "slice",
        { packageDir: "missing", name: "billing", entity: "not-an-entity" },
      ],
      [
        "infra",
        {
          appSlug: "demo",
          domain: "bad-.example",
          profile: "demo",
          secretProvider: "env",
        },
      ],
      [
        "env",
        { packageDir: "testing", secretProvider: "env", vaultName: "Example" },
      ],
      [
        "env",
        {
          packageDir: "missing",
          secretProvider: "unrecognized",
          vaultName: "Example",
        },
      ],
      ["mutation", { breakThreshold: "90.5" }],
      ["oracles", { packageDir: "../escape" }],
    ] as const) {
      repo.rejectUnchanged(watched, name, fields);
    }

    const outputs = ["escape", "packages/infra", ".env.schema"];

    for (const output of [...outputs, ...mutationOutputs]) {
      assert.equal(existsSync(repo.file(output)), false);
    }
  });
});
