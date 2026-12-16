import assert from "node:assert/strict";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { BunServices } from "@effect/platform-bun";
import { describe, it, test } from "@effect/vitest";
import { Effect, Schema } from "effect";

import toolsConfig from "../vitest.config.ts";
import skillConfig from "../vitest.skill.config.ts";
import { repoRoot, runChecked } from "./helpers.ts";

const PackageJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    catalogs: Schema.optional(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))
    ),
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    name: Schema.String,
    packageManager: Schema.optional(Schema.String),
    workspaces: Schema.optional(Schema.Array(Schema.String)),
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  })
);

const TurboJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    tasks: Schema.Record(Schema.String, Schema.Struct({})),
  })
);

const readPackage = (file: string) =>
  Schema.decodeSync(PackageJsonSchema)(readFileSync(file, "utf-8"));

describe("repository doc and metadata contracts", () => {
  const rootManifest = readPackage(path.join(repoRoot, "package.json"));

  const docs = ["README.md", "AGENTS.md", ".changeset/README.md"];

  const workspacePackages = globSync(
    (rootManifest.workspaces ?? []).map((glob) => `${glob}/package.json`),
    { cwd: repoRoot }
  ).map((file) => readPackage(path.join(repoRoot, file)));

  test("every turbo.json task resolves to a root or workspace script", () => {
    const turbo = Schema.decodeSync(TurboJsonSchema)(
      readFileSync(path.join(repoRoot, "turbo.json"), "utf-8")
    );

    const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));

    const workspaceScripts = new Set(
      workspacePackages.flatMap((pkg) =>
        Object.keys(pkg.scripts ?? {}).flatMap((script) => [
          script,
          `${pkg.name}#${script}`,
        ])
      )
    );

    for (const task of Object.keys(turbo.tasks)) {
      if (task.startsWith("//#")) {
        const script = task.slice("//#".length);
        assert.ok(
          rootScripts.has(script),
          `turbo.json root task "${task}" is missing from root package.json scripts`
        );
      } else {
        assert.ok(
          workspaceScripts.has(task),
          `turbo.json task "${task}" is missing from workspace package scripts`
        );
      }
    }
  });

  test("documented bun run commands resolve to real scripts or installed bins", () => {
    const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));
    const binDir = path.join(repoRoot, "node_modules/.bin");
    const bins = new Set(existsSync(binDir) ? readdirSync(binDir) : []);

    for (const doc of docs) {
      const text = readFileSync(path.join(repoRoot, doc), "utf-8");

      assert.doesNotMatch(
        text,
        /\bbun run changeset tag\b/u,
        `${doc}: use bun run changeset git-tag to create Git tags`
      );

      const documentsVarlock = /\bbun run gen (?:env|infra)\b/u.test(text);

      for (const match of text.matchAll(
        /\bbun run (?:--cwd (?<cwd>[\w./-]+) )?(?<script>[\w:.-]+)/gu
      )) {
        const cwd = match.groups?.["cwd"];
        const script = match.groups?.["script"];

        if (script === undefined || script.startsWith("-")) {
          continue;
        }

        if (cwd !== undefined) {
          const pkg = readPackage(path.join(repoRoot, cwd, "package.json"));
          assert.ok(
            (pkg.scripts?.[script] ?? "").length > 0,
            `${doc}: missing ${script} script in ${cwd}`
          );
          continue;
        }

        assert.ok(
          rootScripts.has(script) ||
            (documentsVarlock &&
              (script === "env:check" || script === "env:run")) ||
            bins.has(script) ||
            (process.platform === "win32" &&
              (bins.has(`${script}.exe`) || bins.has(`${script}.cmd`))),
          `${doc} references "bun run ${script}", which is not in root scripts or node_modules/.bin`
        );
      }
    }
  });

  it.live(
    "relative Markdown links and heading anchors in root docs resolve",
    () =>
      Effect.gen(function* checkDocs() {
        const result = yield* runChecked("bun", [
          ".agents/skills/effect-ts/scripts/check-links.ts",
          ...docs,
        ]);

        assert.equal(result.stderr, "");
        assert.match(result.stdout, /all relative markdown links resolve/u);
      }).pipe(Effect.provide(BunServices.layer))
  );

  test("Effect skill documentation matches the workspace pins", () => {
    const skill = path.join(repoRoot, ".agents/skills/effect-ts");

    const versions = readFileSync(
      path.join(skill, "references/installed-version.md"),
      "utf-8"
    );

    const overview = readFileSync(path.join(skill, "SKILL.md"), "utf-8");

    const { packageManager } = rootManifest;
    assert.ok(packageManager !== undefined && packageManager !== "");
    assert.ok(
      versions.includes(packageManager),
      `Missing pin: ${packageManager}`
    );

    for (const name of [
      "effect",
      "@effect/platform-bun",
      "@effect/vitest",
      "@effect/tsgo",
      "@rc312/oxlint-rules",
      "oxfmt",
      "oxlint",
      "oxlint-tsgolint",
      "typescript",
      "ultracite",
      "vitest",
    ]) {
      const spec = rootManifest.devDependencies?.[name];
      assert.ok(
        spec !== undefined && spec !== "",
        `root devDependencies must declare ${name}`
      );

      const version = spec.startsWith("catalog:")
        ? rootManifest.catalogs?.[spec.slice("catalog:".length)]?.[name]
        : spec;

      assert.ok(
        version !== undefined && version !== "",
        `Cannot resolve ${name} from ${spec}`
      );

      const pin =
        name === "typescript" ? `TypeScript ${version}` : `${name}@${version}`;

      assert.ok(
        versions.includes(pin),
        `installed-version.md should reference ${pin}`
      );

      if (name === "effect") {
        assert.ok(overview.includes(pin), `SKILL.md should reference ${pin}`);
      }
    }
  });

  test("Bun disables ambient .env loading and uses exact, isolated installs", () => {
    const config = readFileSync(path.join(repoRoot, "bunfig.toml"), "utf-8");

    const settings = Schema.decodeUnknownSync(
      Schema.Struct({
        env: Schema.Boolean,
        install: Schema.Struct({
          auto: Schema.String,
          exact: Schema.Boolean,
          linker: Schema.String,
        }),
      })
    )(Bun.TOML.parse(config));

    assert.equal(settings.env, false);
    assert.deepEqual(settings.install, {
      auto: "disable",
      exact: true,
      linker: "isolated",
    });
  });

  test("tooling test runners disable ambient .env loading", () => {
    assert.equal(toolsConfig.envDir, false);
    assert.equal(skillConfig.envDir, false);
  });

  test("mise, packageManager and @types/bun pin the same Bun version", () => {
    const { tools } = Schema.decodeUnknownSync(
      Schema.Struct({ tools: Schema.Struct({ bun: Schema.String }) })
    )(Bun.TOML.parse(readFileSync(path.join(repoRoot, "mise.toml"), "utf-8")));

    assert.match(tools.bun, /^\d+\.\d+\.\d+$/u);
    assert.equal(rootManifest.packageManager, `bun@${tools.bun}`);
    const spec = rootManifest.devDependencies?.["@types/bun"];
    assert.ok(
      spec !== undefined && spec !== "",
      "root devDependencies must declare @types/bun"
    );
    assert.equal(
      spec.startsWith("catalog:")
        ? rootManifest.catalogs?.[spec.slice("catalog:".length)]?.["@types/bun"]
        : spec,
      tools.bun
    );
  });

  it.live("Git ignores secrets but allows checking in .env.schema", () =>
    Effect.gen(function* checkIgnore() {
      const ignored = [
        ".env",
        ".env.local",
        ".dev.vars",
        ".dev.vars.local",
        "packages/infra/.dev.vars",
        ".wrangler/state/cache",
        "certificate.pem",
        "private.key",
      ];

      const result = yield* runChecked("git", [
        "check-ignore",
        "--no-index",
        ...ignored,
        ".env.schema",
        ".dev.vars.example",
      ]);

      assert.equal(result.stderr, "");
      assert.deepEqual(result.stdout.trim().split(/\r?\n/u), ignored);
    }).pipe(Effect.provide(BunServices.layer))
  );

  test("offline root scripts run without varlock", () => {
    for (const name of ["check", "lint", "typecheck", "test", "build", "dev"]) {
      const script = rootManifest.scripts?.[name];
      assert.ok(
        script !== undefined && script !== "",
        `Missing root script: ${name}`
      );
      assert.doesNotMatch(
        script,
        /\bvarlock\b/iu,
        `${name} must be runnable offline`
      );
    }
  });
});
