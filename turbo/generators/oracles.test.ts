import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";

import { describe, test } from "@effect/vitest";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import { fixture } from "./test/fixture.ts";

describe("offline Turborepo generators", () => {
  test("packages and slices reject reserved paths", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("demo", "library", "Demo.");

    for (const [name, expected] of [
      ["con", /Reserved Windows device name/u],
      ["infra", /Reserved for gen infra/u],
      ["testing", /Reserved for packages\/testing/u],
      ["tooling", /Reserved for tooling/u],
      ["dist", /Reserved directory/u],
      ["coverage", /Reserved directory/u],
    ] as const) {
      assert.match(
        repo.rejectAction("package", {
          name,
          kind: "library",
          description: "Reserved",
        }),
        expected
      );
    }

    for (const name of ["dist", "coverage"]) {
      assert.match(
        repo.rejectAction("slice", {
          packageDir: "demo",
          name,
          entity: "Invoice",
        }),
        /Reserved directory/u
      );
    }
  });

  test("oracles scaffolds root tooling idempotently across packages and apps", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("demo-lib", "library", "Demo library.");
    repo.seedPackage("demo-app", "app", "Demo app.");

    for (const name of ["testing", "missing"]) {
      assert.match(
        repo.rejectAction("oracles", { packageDir: name }),
        /Expected a source package/u
      );
    }

    repo.generate("oracles", "demo-lib");
    repo.seedAction("oracles", { packageDir: "apps/demo-app" });

    const invalid = repo.invoke(["tooling/oracles/gaps-changed.ts", "--base"]);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /Usage: oracle:gaps:changed/u);

    const rootPkg = repo.pkg();

    const versions = {
      "@tanstack/oracles": "0.0.9",
      "fast-check": "4.11.1",
      esbuild: "0.28.2",
    };

    for (const [name, version] of Object.entries(versions)) {
      assert.equal(rootPkg.catalogs?.["testing"]?.[name], version);
      assert.equal(rootPkg.devDependencies[name], "catalog:testing");
      assert.equal(
        repo.pkg("tooling").devDependencies[name],
        "catalog:testing"
      );
    }

    assert.partialDeepStrictEqual(rootPkg.scripts, {
      "oracle:gaps": "bun tooling/oracles/gaps.ts",
      "oracle:gaps:changed": "bun tooling/oracles/gaps-changed.ts",
      "oracle:replay": "bun tooling/oracles/replay.ts",
      "test:oracles": "bun run build && bun tooling/oracles/run.ts",
    });

    for (const tool of ["gaps", "replay", "run"]) {
      assert.ok(existsSync(repo.file(`tooling/oracles/${tool}.ts`)), tool);
    }

    const gapsCli = repo.read("tooling/oracles/gaps.ts");
    assert.equal(gapsCli.includes("node:path"), false);
    assert.ok(gapsCli.includes('from "effect"'));
    assert.ok(gapsCli.includes('from "effect/process"'));

    for (const skill of [
      "setup",
      "explore",
      "design",
      "review",
      "evaluate-review",
    ]) {
      const file = `.agents/skills/oracles-${skill}/SKILL.md`;
      assert.ok(repo.read(file).includes("@tanstack/oracles"), file);
    }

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

    for (const dir of ["packages/demo-lib", "apps/demo-app"]) {
      assert.ok(
        repo
          .rejectAction("oracles", { packageDir: dir })
          .includes(`Already exists: ${dir}/vitest.oracle.config.ts`)
      );
      const oracleConfig = repo.read(`${dir}/vitest.oracle.config.ts`);
      assert.ok(oracleConfig.includes('include: ["test/**/*.oracle.ts"]'));
      assert.ok(oracleConfig.includes("testTimeout: 30_000"));
      assert.ok(oracleConfig.includes("envDir: false"));
      assert.ok(
        oracleConfig.includes("../../packages/testing/support/setup.ts")
      );

      assert.partialDeepStrictEqual(repo.json(`${dir}/tsconfig.test.json`), {
        include: ["vitest.oracle.config.ts"],
      });
      assert.partialDeepStrictEqual(repo.pkg(dir).devDependencies, {
        "@tanstack/oracles": "catalog:testing",
        "fast-check": "catalog:testing",
      });
    }

    repo.offline();
    repo.clean(
      "package.json",
      "AGENTS.md",
      "tooling/oracles",
      "packages/demo-lib",
      "apps/demo-app"
    );
    repo.verifyTooling();

    const installed = existsSync(repo.file("node_modules/@tanstack/oracles"));

    const cases = [
      "compares the merge base",
      "injects the test config",
      "selects top-level and nested",
    ];

    const filter = installed ? [] : ["-t", cases.join("|")];

    const result = repo.run(
      "--silent",
      "--cwd",
      "tooling",
      "test",
      "--",
      "tooling/oracles/gaps-changed.test.ts",
      ...filter
    );

    assert.ok(
      result.includes(`"numPassedTests":${installed ? 7 : cases.length}`),
      result
    );
  });

  test("requireSourcePackage rejects ambiguous bare slugs when both packages and apps match", async () => {
    const repo = await fixture(makeTestDir("gen-"));
    repo.seedPackage("demo-lib", "library", "Demo library.");
    mkdirSync(repo.file("apps/demo-lib/src"), { recursive: true });

    repo.writeJson("apps/demo-lib/package.json", { name: "@fixture/app" });
    const ambiguous = /Ambiguous package directory/u;
    assert.match(
      repo.reject("slice", "demo-lib", "billing", "Invoice"),
      ambiguous
    );
    assert.match(
      repo.rejectAction("oracles", { packageDir: "demo-lib" }),
      ambiguous
    );
  });
});
