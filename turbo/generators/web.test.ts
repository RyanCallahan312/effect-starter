import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";

import { test } from "@effect/vitest";

import { makeTestDir } from "../../packages/testing/support/env.ts";
import { fixture } from "./test/fixture.ts";
import type { Fixture } from "./test/fixture.ts";

const dir = "apps/desk";
const browser = "@playwright/test";

const verifyApp = (repo: Fixture) => {
  repo.registered(dir);
  repo.linkTestingPackage(dir);
  repo.run("--silent", "workspace:sync:check");
  repo.boundaries();
  repo.run("--silent", "--cwd", dir, "build");
  repo.run("tsrs", "-p", `${dir}/tsconfig.test.json`);
  const results = repo.run("--silent", "--cwd", dir, "test");
  assert.match(results, /Vitest passed cleanly/u);
  const output = `${dir}/dist/public`;
  assert.match(repo.read(`${output}/index.html`), /app\.js/u);
  assert.ok(repo.read(`${output}/app.js`).length > 0);
  assert.match(repo.read(`${output}/styles.css`), /--accent/u);
};

test("web without Playwright builds, mounts and rejects server imports before publication", async () => {
  const repo = await fixture(makeTestDir("gen-"));
  repo.generate("web", "desk", "Local notebook.", "false");
  assert.equal(existsSync(repo.file(`${dir}/e2e`)), false);
  assert.equal(repo.pkg(dir).devDependencies[browser], undefined);
  assert.equal(repo.pkg().scripts["e2e"], undefined);
  assert.equal(repo.pkg().catalogs?.["testing"]?.[browser], undefined);
  mkdirSync(repo.file(`${dir}/assets/fonts`), { recursive: true });
  repo.write(`${dir}/assets/fonts/sample.woff2`, "font bytes");
  verifyApp(repo);
  assert.equal(
    repo.read(`${dir}/dist/public/assets/fonts/sample.woff2`),
    "font bytes"
  );
  repo.run("--silent", "--cwd", dir, "typecheck");
  repo.clean(dir);

  const bundle = `${dir}/dist/public/app.js`;
  const original = repo.read(bundle);
  repo.write(`${dir}/private.ts`, 'export const value = "server-only";');
  repo.write(`${dir}/src/barrel.ts`, 'export { value } from "../private.ts";');
  repo.write(
    `${dir}/src/main.ts`,
    'import { value } from "./barrel.ts"; document.title = value;'
  );
  const result = repo.invoke(["--silent", "--cwd", dir, "bundle.ts"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /private\.ts/u);
  assert.equal(repo.read(bundle), original);
});

test("web defaults to app-owned Playwright without a root workspace dependency", async () => {
  const repo = await fixture(makeTestDir("gen-"));
  const before = repo.pkg();
  repo.generate("web", "desk", "Browser notebook.");
  const root = repo.pkg();
  assert.deepEqual(root.devDependencies, before.devDependencies);
  assert.deepEqual(root.dependencies, before.dependencies);
  assert.equal(root.scripts["e2e"], "bun run e2e:desk");
  assert.equal(root.scripts["e2e:desk"], "bun run --cwd apps/desk e2e");
  assert.equal(repo.pkg(dir).devDependencies[browser], "catalog:testing");
  assert.match(root.catalogs?.["testing"]?.[browser] ?? "", /^\d+\.\d+\.\d+$/u);
  const transpiler = new Bun.Transpiler({ loader: "ts" });

  for (const file of [
    "playwright.config",
    "fixture",
    "server",
    "app.spec",
    "responsive.spec",
  ]) {
    const source = repo.read(`${dir}/e2e/${file}.ts`);
    assert.ok(transpiler.transformSync(source).length > 0);
  }

  assert.partialDeepStrictEqual(repo.json(`${dir}/e2e/tsconfig.json`), {
    compilerOptions: { noEmit: true },
  });
  assert.ok(
    existsSync(repo.file(".agents/skills/testing/references/web-and-e2e.md"))
  );
  const guide = repo.read(".agents/skills/testing/SKILL.md");

  const table = guide
    .split("\n")
    .filter((line) => line.startsWith("|") && line.endsWith("|"));

  assert.equal(
    table.filter((line) => line.includes("./references/web-and-e2e.md")).length,
    1,
    "expected one web guide row in the testing table"
  );
  assert.ok(repo.read(`${dir}/e2e/responsive.spec.ts`).includes("3440"));
  verifyApp(repo);
  repo.clean(`${dir}/src`, `${dir}/test`, `${dir}/bundle.ts`);
  repo.run("oxfmt", "--check", `${dir}/e2e`);
  repo.seedAction("web", {
    name: "second",
    description: "Second.",
    e2e: "true",
  });
  assert.equal(repo.read(".agents/skills/testing/SKILL.md"), guide);
  assert.equal(
    repo.pkg().scripts["e2e"],
    "bun run e2e:desk && bun run e2e:second"
  );
  repo.run("--silent", "workspace:sync:check");
  repo.boundaries();
});

for (const library of ["packages/api-contracts", "packages/shared/notes"]) {
  test(`web builds against rpc-app through ${library}`, async () => {
    const repo = await fixture(makeTestDir("gen-"));

    if (library === "packages/api-contracts") {
      repo.generate("rpc-app", "api", "Local API.");
    } else {
      repo.seedPackage("notes", "library", "Notes.", "shared");
      repo.generate("rpc-app", "api", "Local API.", library);
    }

    repo.generate("web", "desk", "Remote notes.", "false", library);
    const { name } = repo.pkg(library);
    assert.equal(repo.pkg(dir).dependencies?.[name], "workspace:*");
    repo.linkTestingPackage(dir);
    symlinkSync(
      repo.file(library),
      repo.file(`${dir}/node_modules/${name}`),
      "junction"
    );
    repo.run("tsrs", "-b", library);
    repo.run("--silent", "--cwd", dir, "typecheck");
    repo.run("--silent", "--cwd", dir, "build");
    repo.clean(dir);
    repo.run("--silent", "workspace:sync:check");
    repo.boundaries();
  });
}

test("web rejects invalid modes, names and non-library targets before writes", async () => {
  const repo = await fixture(makeTestDir("gen-"));
  repo.seedPackage("another", "app", "Another app.");
  repo.seedPackage("plain", "library", "No RPC server.");
  const fields = { name: "desk", description: "Desk." };

  for (const invalid of [
    { name: "../escape" },
    { name: "tooling" },
    { e2e: "yes" },
    { contractsDir: "another" },
    { contractsDir: "plain" },
    { contractsDir: "packages/testing" },
  ]) {
    repo.rejectUnchanged(
      ["package.json", "turbo.json", "tsconfig.json"],
      "web",
      { ...fields, ...invalid }
    );
  }

  assert.equal(existsSync(repo.file(dir)), false);
});
