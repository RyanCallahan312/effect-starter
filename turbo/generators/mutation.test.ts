import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, test } from "@effect/vitest";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import {
  fixture,
  mutationOutputs,
  root,
  strykerServer,
} from "./test/fixture.ts";

describe("offline Turborepo generators", () => {
  test("mutation rejects catalog, dependency and patch collisions before publication", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const original = repo.pkg();
    const patch = "@systemfsoftware/stryker-js@23.3.0";

    const watched = [
      "package.json",
      "AGENTS.md",
      ".agents/skills/testing/SKILL.md",
      "tooling/tsconfig.json",
      "tooling/package.json",
      ".gitignore",
    ];

    const mismatch = { "mutant-cafe": "0.1.0" };

    for (const [field, changes] of [
      ["catalogs.testing.mutant-cafe", { catalogs: { testing: mismatch } }],
      [
        `patchedDependencies.${patch}`,
        { patchedDependencies: { [patch]: "custom.patch" } },
      ],
      ["dependencies.mutant-cafe", { dependencies: mismatch }],
      ["devDependencies.mutant-cafe", { devDependencies: mismatch }],
      ["peerDependencies.mutant-cafe", { peerDependencies: mismatch }],
    ] as const) {
      repo.writeJson("package.json", { ...original, ...changes });

      const message = repo.rejectUnchanged(watched, "mutation", {
        breakThreshold: "90",
      });

      assert.ok(message.includes(field), message);

      for (const output of mutationOutputs) {
        assert.equal(existsSync(repo.file(output)), false);
      }
    }
  });

  test("add-ons reject user-owned scripts and MCP servers before publication", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("shop", "library", "Shop.");
    const original = repo.pkg();

    const watched = [
      "package.json",
      "mcp.json",
      "AGENTS.md",
      "packages/shop/src/index.ts",
    ];

    repo.writeJson("mcp.json", {
      mcpServers: { stryker: { command: "custom" } },
    });

    const infra = [
      "infra",
      {
        appSlug: "demo",
        domain: "example.com",
        profile: "demo",
        secretProvider: "env",
      },
    ] as const;

    const mutation = ["mutation", { breakThreshold: "90" }] as const;

    for (const [key, output, [generator, fields]] of [
      ["mutate:ci", "stryker.config.ts", mutation],
      [
        "test:oracles",
        "packages/shop/vitest.oracle.config.ts",
        ["oracles", { packageDir: "shop" }],
      ],
      [
        "env:check",
        ".env.schema",
        [
          "env",
          { packageDir: "shop", secretProvider: "env", vaultName: "My App" },
        ],
      ],
      ["env:run", "packages/infra", infra],
      ["verify", "packages/infra", infra],
      ["", "stryker.config.ts", mutation],
    ] as const) {
      repo.writeJson("package.json", {
        ...original,
        scripts: key
          ? { ...original.scripts, [key]: "custom" }
          : original.scripts,
      });
      const message = repo.rejectUnchanged(watched, generator, fields);
      assert.ok(
        message.includes(key ? `scripts.${key}` : "mcpServers.stryker"),
        message
      );
      assert.equal(existsSync(repo.file(output)), false);
    }

    repo.writeJson("mcp.json", {
      mcpServers: { stryker: { args: ["run", "mutate:mcp"], command: "bun" } },
    });
    const identical = repo.read("mcp.json");
    repo.seedAction("mutation", { breakThreshold: "90" });
    assert.equal(repo.read("mcp.json"), identical);
  });

  test("mutation scaffolds Stryker Effect defaults, Effect Schema ignorer, mutant-cafe, MCP, and Bun patches", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.write(".gitignore", "cache/\r\n");
    repo.generate("mutation", "87");
    const pkg = repo.pkg();

    const expectedCatalog = {
      "@systemfsoftware/stryker-js": "23.3.0",
      "@systemfsoftware/stryker-js-typescript-checker": "10.0.4",
      "@systemfsoftware/stryker-js-vitest-runner": "10.2.0",
      "@systemfsoftware/stryker-ignorer-effect-schema-declarations": "0.3.5",
      "mutant-cafe": "0.3.1",
    };

    const patchedPackages = new Set([
      "@systemfsoftware/stryker-js",
      "@systemfsoftware/stryker-js-typescript-checker",
      "@systemfsoftware/stryker-js-vitest-runner",
      "mutant-cafe",
    ]);

    const expectedPatches: Record<string, string> = {};

    for (const [name, version] of Object.entries(expectedCatalog)) {
      assert.equal(pkg.devDependencies[name], "catalog:testing");
      assert.equal(
        repo.pkg("tooling").devDependencies[name],
        "catalog:testing"
      );
      assert.equal(pkg.catalogs?.["testing"]?.[name], version);

      if (patchedPackages.has(name)) {
        const key = `${name}@${version}`;
        const patch = `patches/${key.replace("/", "%2F")}.patch`;
        expectedPatches[key] = patch;
        const template = `turbo/generators/templates/mutation/${patch}`;
        assert.deepEqual(
          readFileSync(repo.file(patch)),
          readFileSync(path.join(root, template)),
          patch
        );
      }
    }

    assert.deepEqual(pkg.patchedDependencies, expectedPatches);

    const mutate =
      "bun run build && bun tooling/mutation/stryker.ts run --since origin/main";

    const contracts =
      "bun tooling/mutation/contracts.ts --exported-only --in-diff-range origin/main...HEAD";

    assert.partialDeepStrictEqual(pkg.scripts, {
      stryker: "bun tooling/mutation/stryker.ts",
      "mutate:local": mutate,
      "mutate:ci": mutate,
      "mutate:contracts": `${contracts} --jobs 4`,
      "mutate:contracts:list": `${contracts} --list --format json`,
      "mutate:mcp": "bun tooling/mutation/stryker.ts mcp",
      "test:mutation": "bun run build && bun tooling/mutation/run.ts",
    });
    repo.offline();
    const config = repo.read("stryker.config.ts");

    for (const token of [
      "@systemfsoftware/stryker-js/config",
      "@systemfsoftware/stryker-js-vitest-runner",
      "@systemfsoftware/stryker-js-typescript-checker",
      "@systemfsoftware/stryker-ignorer-effect-schema-declarations",
      'mutantSetPolicy: "default"',
      "progressStreamFile:",
      "break: 87",
      "low: 87",
      "Math.max(95, 87)",
      "tooling/mutation/vitest.config.ts",
      'from "effect"',
    ]) {
      assert.ok(config.includes(token), token);
    }

    for (const name of ["stryker", "run", "contracts"]) {
      const cli = repo.read(`tooling/mutation/${name}.ts`);
      assert.ok(cli.includes("../src/runtime/node-runtime.ts"));
      assert.ok(cli.includes("./scopes.ts"));
      assert.ok(cli.includes('from "effect"'), name);
      assert.ok(cli.includes('from "effect/process"'), name);
    }

    const strykerScript = repo.read("tooling/mutation/stryker.ts");
    assert.ok(strykerScript.includes("strykerEnv"));

    const scopesScript = repo.read("tooling/mutation/scopes.ts");
    assert.ok(scopesScript.includes("isDeclarationOnlyPackage"));
    assert.ok(scopesScript.includes("strykerEnv"));
    assert.ok(scopesScript.includes("@systemfsoftware/stryker-js"));

    assert.ok(
      existsSync(
        repo.file(".agents/skills/testing/references/oracles-and-mutation.md")
      )
    );
    assert.ok(
      repo
        .read(".agents/skills/testing/SKILL.md")
        .includes("./references/oracles-and-mutation.md")
    );
    assert.deepEqual(repo.json("mcp.json"), {
      mcpServers: { stryker: strykerServer },
    });
    assert.partialDeepStrictEqual(repo.json("tooling/tsconfig.json"), {
      include: ["../stryker.config.ts"],
    });

    assert.equal(
      repo.read(".gitignore"),
      "cache/\r\n/reports/\r\n/mutants.out*\r\n/.stryker-tmp/\r\n"
    );

    repo.clean(
      "package.json",
      "AGENTS.md",
      "mcp.json",
      "stryker.config.ts",
      "tooling/mutation"
    );
    repo.verifyTooling();

    const contractTests = repo.run(
      "--silent",
      "--cwd",
      "tooling",
      "test",
      "--",
      "tooling/mutation/contracts.test.ts",
      "tooling/mutation/run.test.ts"
    );

    assert.match(contractTests, /"numPassedTests":12\b/u);
  });

  test("mutation merges existing mcp.json servers and patchedDependencies", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const existing = { command: "echo", args: ["ok"] };
    repo.writeJson("mcp.json", { mcpServers: { existing } });
    const pkg = repo.pkg();

    const patchedDependencies = {
      "@systemfsoftware/stryker-js@23.3.0":
        "patches/@systemfsoftware%2Fstryker-js@23.3.0.patch",
      "other-pkg@1.0.0": "patches/other-pkg@1.0.0.patch",
    };

    const testing = { "mutant-cafe": "0.3.1", custom: "1.0.0" };

    const scripts = {
      "mutate:ci":
        "bun run build && bun tooling/mutation/stryker.ts run --since origin/main",
      custom: "echo hello",
    };

    repo.writeJson("package.json", {
      ...pkg,
      catalogs: {
        ...pkg.catalogs,
        testing: { ...pkg.catalogs?.["testing"], ...testing },
      },
      devDependencies: {
        ...pkg.devDependencies,
        "mutant-cafe": "catalog:testing",
      },
      scripts: { ...pkg.scripts, ...scripts },
      patchedDependencies,
    });

    repo.write(".gitignore", "");
    repo.seedAction("mutation", { breakThreshold: "90" });
    assert.equal(
      repo.read(".gitignore"),
      "/reports/\n/mutants.out*\n/.stryker-tmp/\n"
    );

    assert.partialDeepStrictEqual(repo.pkg(), {
      catalogs: { testing },
      patchedDependencies,
      scripts,
    });
    assert.deepEqual(repo.json("mcp.json"), {
      mcpServers: { existing, stryker: strykerServer },
    });
  });
});
