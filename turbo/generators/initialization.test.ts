import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";

import { describe, test } from "@effect/vitest";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import {
  fixture,
  Turbo,
  ToolingTurbo,
  assertGuidance,
} from "./test/fixture.ts";

describe("offline Turborepo generators", () => {
  test("mutation before init preserves reports, sorted library lint dependencies and env ownership", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.gitInit();
    repo.seedAction("mutation", { breakThreshold: "90" });
    repo.generate("init", "demo-project", "@demo", "Example project.");
    repo.seedPackage("reports", "library", "Reports.");
    repo.seedPackage("accounts", "library", "Accounts.");
    repo.generate("slice", ".\\packages\\accounts\\", "reports", "Report");
    assert.ok(existsSync(repo.file("packages/accounts/src/reports/model.ts")));

    const builds = [
      "@demo/accounts#build",
      "@demo/reports#build",
      "@demo/testing#build",
    ];

    const cleans = [
      "@demo/accounts#clean",
      "@demo/reports#clean",
      "@demo/testing#clean",
    ];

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
    assert.deepEqual(toolingTurbo.tasks["test:contracts"].dependsOn, [
      "test:inputs",
      "@demo/testing#build",
    ]);

    const slug = "a".repeat(32);
    repo.seedAction("infra", {
      appSlug: slug,
      domain: "example.com",
      profile: "default",
      secretProvider: "env",
    });
    assert.ok(
      repo
        .read("packages/infra/.env.schema")
        .includes(`${slug.toUpperCase()}_ACCESS_EMAIL=`)
    );
    assert.equal(
      repo.pkg().scripts["env:check"],
      "bun run --cwd packages/infra env:check"
    );
    repo.seedAction("env", {
      packageDir: "packages/accounts/",
      secretProvider: "env",
      vaultName: "My App",
    });
    assert.equal(repo.pkg().scripts["env:check"], "varlock load");
    assert.equal(repo.pkg().scripts["env:run"], "varlock run --");
    repo.generate("oracles", "packages\\accounts");
    assert.ok(
      existsSync(repo.file("packages/accounts/vitest.oracle.config.ts"))
    );
    assertGuidance(repo);
  });

  test("init and infra work without optional editor files", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    const environment = repo.file(".codex/environments/environment.toml");
    rmSync(environment);
    repo.seedAction("init", {
      projectName: "demo-project",
      scope: "@demo-org",
      description: "Example project.",
    });
    assert.equal(repo.pkg().name, "demo-project");
    assert.equal(existsSync(environment), false);

    const opencode = repo.file("opencode.jsonc");
    rmSync(opencode);
    repo.seedAction("infra", {
      appSlug: "demo-app",
      domain: "example.com",
      profile: "demo-profile",
      secretProvider: "env",
    });
    assert.equal(repo.pkg("packages/infra").name, "@demo-org/infra");
    assert.equal(existsSync(opencode), false);
  });

  test("init, infra and mutation refuse to replace existing settings", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedAction("init", {
      projectName: "demo-project",
      scope: "@demo-org",
      description: "Example.",
    });

    const identity = [
      "package.json",
      "packages/testing/package.json",
      "tooling/package.json",
      "tooling/turbo.json",
      "README.md",
      ".codex/environments/environment.toml",
    ];

    const second = [
      "init",
      { projectName: "other", scope: "@other", description: "Other." },
    ] as const;

    assert.match(
      repo.rejectUnchanged(identity, ...second),
      /Project already initialized/u
    );

    repo.seedAction("infra", {
      appSlug: "demo",
      domain: "example.com",
      profile: "default",
      secretProvider: "env",
    });

    const deployment = [
      "package.json",
      "packages/infra/package.json",
      "packages/infra/alchemy.run.ts",
      "packages/infra/.env.schema",
      "opencode.jsonc",
    ];

    const replacement = [
      "infra",
      {
        appSlug: "other",
        domain: "example.org",
        profile: "other",
        secretProvider: "proton-pass",
      },
    ] as const;

    assert.match(
      repo.rejectUnchanged(deployment, ...replacement),
      /Already exists: packages\/infra/u
    );
    assert.match(
      repo.rejectUnchanged(identity, ...second),
      /Run gen init before creating workspace packages/u
    );

    const missing =
      /Expected a source package with src\/index\.ts: packages\/infra/u;

    assert.match(repo.reject("slice", "infra", "billing", "Invoice"), missing);
    assert.match(repo.reject("env", "infra", "env"), missing);

    repo.seedAction("mutation", { breakThreshold: "87" });
    const watched = ["package.json", "stryker.config.ts", "mcp.json"];
    assert.match(
      repo.rejectUnchanged(watched, "mutation", { breakThreshold: "95" }),
      /Already exists/u
    );
  });
});
