import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { BunServices } from "@effect/platform-bun";
import { describe, test } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  isolatedTestEnv,
  makeTestDir,
} from "../../packages/testing/support/env.ts";

const root = path.resolve(import.meta.dirname, "../..");

const ignored = new Set([
  ".git",
  ".turbo",
  ".cache",
  "dist",
  "node_modules",
  "coverage",
  ".alchemy",
]);

const starterFiles = new Set([
  ".agents",
  ".changeset",
  ".gitignore",
  "AGENTS.md",
  "README.md",
  "bunfig.toml",
  "mise.toml",
  "oxfmt.config.ts",
  "oxlint.config.ts",
  "package.json",
  "packages",
  "tooling",
  "tsconfig.base.json",
  "tsconfig.json",
  "tsconfig.test.json",
  "turbo",
  "turbo.json",
]);

const starterScripts = new Set([
  "build",
  "dev",
  "gen",
  "lint",
  "fix",
  "typecheck",
  "test",
  "skill:docs",
  "skill:examples",
  "skill:tests",
  "check:effect-skill",
  "boundaries",
  "check",
  "worktree:warm",
  "changeset",
  "version-packages",
  "release",
  "prepare",
]);

const starterDependencies = new Set([
  "@changesets/cli",
  "@effect/platform-bun",
  "@effect/tsgo",
  "@effect/vitest",
  "@rc312/oxlint-rules",
  "@tanstack/intent",
  "@turbo/gen",
  "@types/bun",
  "effect",
  "oxfmt",
  "oxlint",
  "oxlint-tsgolint",
  "turbo",
  "typescript",
  "ultracite",
  "vitest",
]);

const pick = (
  entries: Readonly<Record<string, string>>,
  keys: ReadonlySet<string>
) =>
  Object.fromEntries(Object.entries(entries).filter(([key]) => keys.has(key)));

const testingDocs = [
  ".agents/skills/effect-ts/references/architecture.md",
  ".agents/skills/testing/SKILL.md",
  ".agents/skills/testing/references/effect-native-and-concurrency.md",
];

type FixtureJson =
  | Schema.Json
  | { readonly [key: string]: FixtureJson | undefined };

const mutationOutputs = [
  "tooling/mutation",
  "patches",
  "stryker.config.ts",
  "mcp.json",
];

const strykerServer = { command: "bun", args: ["run", "mutate:mcp"] };

const strings = Schema.Record(Schema.String, Schema.String);

const Manifest = Schema.Struct({
  name: Schema.String,
  private: Schema.Boolean,
  description: Schema.optional(Schema.String),
  catalogs: Schema.optional(Schema.Record(Schema.String, strings)),
  scripts: strings,
  devDependencies: strings,
  dependencies: Schema.optional(strings),
  patchedDependencies: Schema.optional(strings),
  exports: Schema.optional(strings),
  imports: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  sideEffects: Schema.optional(Schema.Boolean),
});

const Turbo = Schema.Struct({
  tasks: Schema.Struct({
    "//#lint": Schema.Struct({ dependsOn: Schema.Array(Schema.String) }),
  }),
});

const fixture = async () => {
  const dir = makeTestDir("gen-");
  const cwd = path.join(dir, "repo");
  const file = (name: string) => path.join(cwd, name);
  cpSync(root, cwd, {
    recursive: true,
    filter: (source) => {
      const name = path.basename(source);

      const relative = path.relative(root, source).replaceAll(path.sep, "/");

      if (!relative.includes("/")) {
        return relative === "" || starterFiles.has(relative);
      }

      return (
        !ignored.has(name) &&
        !name.startsWith(".env") &&
        !/^packages\/(?!testing(?:\/|$))/u.test(relative) &&
        !relative.startsWith(".agents/skills/oracles-") &&
        relative !== "tooling/mutation" &&
        relative !== "tooling/oracles"
      );
    },
  });

  symlinkSync(
    path.join(root, "node_modules"),
    file("node_modules"),
    "junction"
  );

  const env = await Effect.runPromise(
    isolatedTestEnv(dir, {
      CI: "1",
      TURBO_CONFIG_DIR_PATH: path.join(dir, "xdg/config"),
      TURBO_TELEMETRY_DISABLED: "1",
    }).pipe(Effect.provide(BunServices.layer))
  );

  // @turbo/gen always checks npm for updates unless its per-TMP cache is fresh.
  const cache = path.join(env.TMPDIR, "update-check");
  mkdirSync(cache);
  writeFileSync(
    path.join(cache, "@turbo-gen-latest.json"),
    JSON.stringify({ lastUpdate: Date.now(), latest: "0.0.0" })
  );
  const read = (name: string) => readFileSync(file(name), "utf-8");

  const parse = <T>(name: string, schema: Schema.Schema<T>) => {
    const value: unknown = Bun.JSONC.parse(read(name));
    assert.ok(Schema.is(schema)(value), `Invalid ${name}`);

    return value;
  };

  const json = (name: string) => parse(name, Schema.Json);
  const pkg = (dirName = ".") => parse(`${dirName}/package.json`, Manifest);

  const invoke = (
    args: readonly string[],
    extra: Readonly<Record<string, string>> = {}
  ) => {
    const result = spawnSync("bun", ["run", ...args], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf-8",
      timeout: 30_000,
    });

    assert.equal(
      result.error,
      undefined,
      `${args.join(" ")}: ${result.error?.message}`
    );

    return result;
  };

  const run = (...args: string[]) => {
    const { status, stdout, stderr } = invoke(args);
    const output = `${args.join(" ")}\n${stdout}${stderr}`;
    assert.equal(status, 0, output);
    assert.doesNotMatch(
      stdout + stderr,
      /\b(?:warning|error|hint|suggestion|notice)[: ]/iu,
      output
    );

    if (args[0] !== "gen") {
      assert.equal(stderr, "", output);
    }

    return stdout;
  };

  const write = (name: string, text: string) => {
    writeFileSync(file(name), text);
  };

  const writeJson = (name: string, value: FixtureJson) => {
    write(name, `${JSON.stringify(value, null, 2)}\n`);
  };

  const resetTooling = () => {
    const config = "tooling/tsconfig.json";
    const includes = Schema.Struct({ include: Schema.Array(Schema.String) });
    const configData = parse(config, includes);

    const include = configData.include.filter(
      (entry) => entry !== "../stryker.config.ts"
    );

    if (include.length !== configData.include.length) {
      writeJson(config, { ...configData, include });
      run("oxfmt", config);
    }
  };

  // The checkout can already be initialized and have any combination of add-ons.
  const manifest = pkg();
  const testing = pkg("packages/testing");
  const tooling = pkg("tooling");

  const catalogs = Object.fromEntries(
    Object.entries(manifest.catalogs ?? {})
      .filter(([key]) => key !== "infrastructure")
      .map(([key, entries]) => [
        key,
        pick(entries, new Set([...starterDependencies, tooling.name])),
      ])
  );

  writeJson("package.json", {
    ...manifest,
    name: "effect-starter",
    scripts: pick(manifest.scripts, starterScripts),
    devDependencies: pick(
      manifest.devDependencies,
      new Set([...starterDependencies, tooling.name])
    ),
    catalogs,
    dependencies: undefined,
    patchedDependencies: undefined,
  });
  writeJson("tooling/package.json", {
    ...tooling,
    devDependencies: pick(
      tooling.devDependencies,
      new Set([...starterDependencies, testing.name])
    ),
  });
  writeJson("tsconfig.json", {
    ...parse(
      "tsconfig.json",
      Schema.Struct({ files: Schema.Array(Schema.String) })
    ),
    references: [{ path: "./packages/testing" }],
  });
  resetTooling();
  const lintFile = "oxlint.config.ts";
  write(
    lintFile,
    read(lintFile).replaceAll(
      /^ {4}\{\r?\n {6}files: \[\s*"(?:apps|packages)\/[^/]+\/src\/[^"]+"[\s\S]*?^ {4}\},\r?\n(?:\r?\n)?/gmu,
      ""
    )
  );

  const restoreName = (name: string) =>
    read(name)
      .replaceAll(testing.name, "@starter/testing")
      .replaceAll(tooling.name, "@starter/tooling");

  for (const name of [
    "package.json",
    "packages/testing/package.json",
    "tooling/package.json",
    "tooling/turbo.json",
    "tooling/tsconfig.json",
    "turbo.json",
    ...testingDocs,
  ]) {
    write(name, restoreName(name));
  }

  const toolingTurbo = parse(
    "tooling/turbo.json",
    Schema.Struct({
      tasks: Schema.Struct({
        test: Schema.Struct({ dependsOn: Schema.Array(Schema.String) }),
      }),
    })
  );

  writeJson("tooling/turbo.json", {
    ...toolingTurbo,
    tasks: {
      ...toolingTurbo.tasks,
      test: {
        ...toolingTurbo.tasks.test,
        dependsOn: ["@starter/testing#build"],
      },
    },
  });
  run("oxfmt", "tooling/turbo.json", "tooling/package.json");

  const turbo = parse("turbo.json", Turbo);
  const lintTask = turbo.tasks["//#lint"];
  writeJson("turbo.json", {
    ...turbo,
    tasks: {
      ...turbo.tasks,
      "//#lint": {
        ...lintTask,
        dependsOn: lintTask.dependsOn.filter(
          (dep) => dep === "@starter/testing#build" || !dep.endsWith("#build")
        ),
      },
    },
  });

  let agents = restoreName("AGENTS.md").replaceAll(
    /\s*<!-- BEGIN (?<addon>varlock|infra|mutation-testing|@tanstack\/oracles) -->[\s\S]*?<!-- END \k<addon> -->/gu,
    ""
  );

  if (
    manifest.name !== "effect-starter" ||
    testing.name !== "@starter/testing"
  ) {
    write(
      "README.md",
      "# effect-starter\n\nStarter.\n\n## Starting a project\n\nRun init.\n\n## Generators\n\nUse `@starter/testing` in new packages.\n"
    );
    agents = agents.replace(
      "`bun run gen` (`package`",
      "`bun run gen` (`init`, `package`"
    );
  }

  write("AGENTS.md", agents);
  write(
    ".gitignore",
    read(".gitignore").replaceAll(
      /^\/(?:reports\/|mutants\.out\*|\.stryker-tmp\/)\r?\n/gmu,
      ""
    )
  );
  mkdirSync(file(".codex/environments"), { recursive: true });
  write(
    ".codex/environments/environment.toml",
    'version = 1\nname = "effect-starter"\n'
  );
  writeJson("opencode.jsonc", {
    references: { effect: { repository: "Effect-TS/effect" } },
  });

  const boundaries = () => {
    const packages = globSync("{apps,packages}/*/package.json", { cwd }).map(
      (name) => path.dirname(name).replaceAll(path.sep, "/")
    );

    packages.push("tooling");
    const expectedPackages = packages.length;

    // Turbo needs a lock entry per workspace even when there is no offline install.
    const workspaces = Object.fromEntries(
      ["", ...packages].map((dirName) => {
        const { name, dependencies, devDependencies } = pkg(dirName || ".");

        return [dirName, { name, dependencies, devDependencies }];
      })
    );

    writeJson("bun.lock", { lockfileVersion: 1, workspaces, packages: {} });
    const output = run("--silent", "boundaries");
    assert.ok(
      output.includes(`files in ${expectedPackages} packages, no issues found`),
      output
    );
  };

  const generate = (name: string, ...args: string[]) => {
    assert.match(run("gen", name, "--args", ...args), /Success!/u);
  };

  const workspaceProgram = (body: string) => {
    write(
      "workspace-test.ts",
      `
import assert from "node:assert/strict";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { Workspace, WorkspaceError } from "./turbo/generators/workspace.ts";

await Effect.runPromise(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  ${body}
}).pipe(Effect.provide(BunServices.layer)));
`
    );
    run("workspace-test.ts");
  };

  const reject = (name: string, ...args: string[]) => {
    const { status, stdout, stderr } = invoke(["gen", name, "--args", ...args]);
    assert.notEqual(status, 0, args.join(" "));
    assert.match(stdout + stderr, /Failed to run/u);

    return stdout + stderr;
  };

  const rejectUnchanged = (
    watched: readonly string[],
    name: string,
    ...args: string[]
  ) => {
    const before = watched.map(read);
    const message = reject(name, ...args);
    assert.deepEqual(watched.map(read), before);

    return message;
  };

  const gitInit = () => {
    const git = spawnSync("git", ["init", "--quiet"], {
      cwd,
      env,
      encoding: "utf-8",
    });

    assert.equal(git.status, 0, git.stderr);
  };

  const linkTestingPackage = (pkgDir: string) => {
    if (pkgDir === "packages/testing") {
      return;
    }

    if (!existsSync(file("packages/testing/dist"))) {
      run("tsc", "-b", "packages/testing/tsconfig.json");
    }

    const testingName = pkg("packages/testing").name;
    const target = file(`${pkgDir}/node_modules/${testingName}`);

    if (!existsSync(target)) {
      mkdirSync(path.dirname(target), { recursive: true });
      symlinkSync(file("packages/testing"), target, "junction");
    }
  };

  const hasStryker = existsSync(
    file("node_modules/@systemfsoftware/stryker-js")
  );

  const verifyTooling = () => {
    const config = "tooling/tsconfig.json";
    const generated = read(config);

    if (!hasStryker) {
      resetTooling();
    }

    assert.equal(run("tsc", "--noEmit", "-p", config), "");
    write(config, generated);
  };

  const clean = (...paths: string[]) => {
    const typed: string[] = [];
    const optionalImports: string[] = [];

    for (const target of paths) {
      if (/^(?:apps|packages)\/[^/]+$/u.test(target)) {
        linkTestingPackage(target);
      }

      if (target === "packages/infra") {
        for (const name of globSync(["{src,test}/**/*.ts", "*.ts"], {
          cwd: file(target),
        })) {
          const module = `${target}/${name.replaceAll("\\", "/")}`;

          if (
            /from "(?:alchemy\/|@alchemy\.run\/|@distilled\.cloud\/)/u.test(
              read(module)
            )
          ) {
            optionalImports.push(module);
          } else {
            typed.push(module);
          }
        }
      } else if (target === "stryker.config.ts" && !hasStryker) {
        optionalImports.push(target);
      } else {
        typed.push(target);
      }
    }

    if (typed.some((target) => !target.endsWith(".json"))) {
      run("oxlint", "--max-warnings", "0", ...typed);
    }

    // The offline fixture links only starter dependencies. Keep the same syntax
    // rules for files whose optional packages aren't installed until `bun install`.
    if (optionalImports.length > 0) {
      const config = "oxlint.offline.ts";
      writeFileSync(
        file(config),
        `import base from "./oxlint.config.ts";
export default { ...base, options: { ...base.options, typeAware: false } };
`
      );
      run(
        "oxlint",
        "--max-warnings",
        "0",
        "--config",
        config,
        ...optionalImports
      );
    }

    run("oxfmt", "--check", ...paths);
  };

  const verify = (pkgDir: string) => {
    linkTestingPackage(pkgDir);
    assert.equal(run("tsc", "--noEmit", "-p", `${pkgDir}/tsconfig.json`), "");
    assert.equal(run("tsc", "-p", `${pkgDir}/tsconfig.test.json`), "");
    const output = run("--silent", "--cwd", pkgDir, "test");
    assert.match(output, /\bpassed\b/u);
  };

  const registered = (pkgDir: string) => {
    assert.equal(read(`${pkgDir}/bunfig.toml`), "env = false\n");
    assert.ok(read(`${pkgDir}/vitest.config.ts`).includes("envDir: false"));

    assert.partialDeepStrictEqual(json("tsconfig.json"), {
      references: [{ path: `./${pkgDir}` }],
    });
    const lint = read("oxlint.config.ts");
    assert.ok(lint.includes(`${pkgDir}/src/**/*.{ts,tsx,mts,cts}`));
    assert.ok(lint.includes(`rootDir: "${pkgDir}/src"`));
  };

  const before = pkg().scripts;

  const offline = () => {
    const after = pkg().scripts;

    for (const name of Object.keys(before)) {
      assert.equal(after[name], before[name]);
      assert.doesNotMatch(after[name] ?? "", /varlock/iu);
    }
  };

  return {
    env,
    file,
    read,
    json,
    parse,
    pkg,
    invoke,
    gitInit,
    rejectUnchanged,
    workspaceProgram,
    boundaries,
    verifyTooling,
    write,
    writeJson,
    run,
    generate,
    reject,
    clean,
    verify,
    registered,
    offline,
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

const headings = {
  varlock: "Environment & Secrets (Varlock)",
  infra: "Infrastructure & Deployment",
  "mutation-testing": "Mutation Testing",
  "@tanstack/oracles": "Oracle-Owned Code (`@tanstack/oracles`)",
};

const assertGuidance = (repo: Fixture) => {
  const agents = repo.read("AGENTS.md");
  const { scripts } = repo.pkg();

  for (const [section, heading] of Object.entries(headings)) {
    for (const marker of ["BEGIN", "END"]) {
      assert.equal(agents.split(`<!-- ${marker} ${section} -->`).length - 1, 1);
    }

    const start = agents.indexOf(
      `<!-- BEGIN ${section} -->\n\n## ${heading}\n`
    );

    const end = agents.indexOf(`<!-- END ${section} -->`);
    assert.ok(start !== -1 && start < end, section);

    for (const match of agents
      .slice(start, end)
      .matchAll(/\bbun run (?<command>[\w:.-]+)/gu)) {
      const command = match.groups?.["command"];
      assert.ok(
        command !== undefined &&
          (Object.hasOwn(scripts, command) ||
            ["", ".exe", ".cmd"].some((suffix) =>
              existsSync(repo.file(`node_modules/.bin/${command}${suffix}`))
            )),
        `${section}: unknown bun run ${command}`
      );
    }
  }
};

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
    "bun",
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
      "test/support/**/*.ts",
      "vitest*.config.ts",
    ],
  });
  assert.equal(repo.run("tsc", "--noEmit", "-p", config), "");
  assert.match(
    repo.run("--silent", "--cwd", "packages/infra", "test", ...suites),
    /\bpassed\b/u
  );
};

const verifyProvider = (schema: string, proton: boolean) => {
  assert.ok(
    schema.startsWith("# @defaultSensitive=false @defaultRequired=infer\n")
  );
  assert.equal(
    schema.includes("# @plugin(@varlock/proton-pass-plugin)"),
    proton
  );
  assert.equal(schema.includes("# @initProtonPass()"), proton);
  assert.equal(schema.includes("pass://"), proton);
};

describe("offline Turborepo generators", () => {
  test("validation, duplicate outputs and formatting fail before writes and clear the plan", async () => {
    const repo = await fixture();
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
  });

  test("a later write failure cleans up new outputs before editing existing files", async () => {
    const repo = await fixture();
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

  test("env reuses matching schemas only when both settings are declared", async () => {
    const repo = await fixture();
    repo.generate("package", "shop", "library", "Shop.");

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
      assert.match(repo.rejectUnchanged(watched, "env", "shop", "env"), error);
      assert.equal(existsSync(repo.file("packages/shop/src/config.ts")), false);
    }

    repo.write(".env.schema", valid);
    repo.generate("env", "shop", "env");
    assert.equal(repo.read(".env.schema"), valid);
    assert.ok(
      repo.read("packages/shop/src/index.ts").includes("AppConfigService")
    );
  });

  test("mutation rejects catalog, dependency and patch collisions before publication", async () => {
    const repo = await fixture();
    const original = repo.pkg();
    const patch = "@systemfsoftware/stryker-js@23.3.0";

    const watched = [
      "package.json",
      "AGENTS.md",
      "tooling/tsconfig.json",
      "tooling/package.json",
      ".gitignore",
    ];

    const mismatch = { "oxc-parser": "0.149.0" };

    for (const [field, changes] of [
      ["catalogs.testing.oxc-parser", { catalogs: { testing: mismatch } }],
      [
        `patchedDependencies.${patch}`,
        { patchedDependencies: { [patch]: "custom.patch" } },
      ],
      ["dependencies.oxc-parser", { dependencies: mismatch }],
      ["devDependencies.oxc-parser", { devDependencies: mismatch }],
      ["peerDependencies.oxc-parser", { peerDependencies: mismatch }],
    ] as const) {
      repo.writeJson("package.json", { ...original, ...changes });
      const message = repo.rejectUnchanged(watched, "mutation", "90");
      assert.ok(message.includes(field), message);

      for (const output of mutationOutputs) {
        assert.equal(existsSync(repo.file(output)), false);
      }
    }
  });

  test("add-ons reject user-owned scripts and MCP servers before publication", async () => {
    const repo = await fixture();
    repo.generate("package", "shop", "library", "Shop.");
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

    const infra = ["infra", "demo", "example.com", "demo", "env"] as const;
    const mutation = ["mutation", "90"] as const;

    for (const [key, output, [generator, ...args]] of [
      ["mutate:ci", "stryker.config.ts", mutation],
      [
        "test:oracles",
        "packages/shop/vitest.oracle.config.ts",
        ["oracles", "shop"],
      ],
      ["env:check", ".env.schema", ["env", "shop", "env"]],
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
      const message = repo.rejectUnchanged(watched, generator, ...args);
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
    repo.generate("mutation", "90");
    assert.equal(repo.read("mcp.json"), identical);
  });

  test("generators resolve the workspace from a package directory", async () => {
    const repo = await fixture();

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
    const repo = await fixture();
    repo.generate("package", "demo-lib", "library", "Demo library.");
    repo.generate("env", "demo-lib", "proton-pass", "--root", ".");
    assert.ok(repo.read(".env.schema").includes("pass://My App/"));
  });

  test("slices reject duplicate public names before writing", async () => {
    const repo = await fixture();
    repo.generate("package", "demo-lib", "library", "Demo library.");
    repo.generate("slice", "demo-lib", "billing", "Invoice");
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
        repo.rejectUnchanged([index], "slice", "demo-lib", "invoicing", entity),
        /Already exported/u
      );
    }

    const dir = "packages/demo-lib";
    assert.equal(existsSync(repo.file(`${dir}/src/invoicing`)), false);
    assert.equal(existsSync(repo.file(`${dir}/test/invoicing.test.ts`)), false);
  });

  test("packages and slices reject reserved paths", async () => {
    const repo = await fixture();
    repo.generate("package", "demo", "library", "Demo.");

    for (const [name, expected] of [
      ["con", /Reserved Windows device name/u],
      ["infra", /Reserved for gen infra/u],
      ["testing", /Reserved for packages\/testing/u],
      ["tooling", /Reserved for tooling/u],
      ["dist", /Reserved directory/u],
      ["coverage", /Reserved directory/u],
    ] as const) {
      assert.match(
        repo.reject("package", name, "library", "Reserved"),
        expected
      );
    }

    for (const name of ["dist", "coverage"]) {
      assert.match(
        repo.reject("slice", "demo", name, "Invoice"),
        /Reserved directory/u
      );
    }
  });

  test("libraries and apps support cached builds, packaging and boundaries", async () => {
    const repo = await fixture();

    for (const [name, kind, dir] of [
      ["demo-lib", "library", "packages/demo-lib"],
      ["demo-app", "app", "apps/demo-app"],
    ] as const) {
      repo.generate("package", name, kind, "Generated package.");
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
    build();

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

  test("mutation before init preserves reports, library lint dependencies and env ownership", async () => {
    const repo = await fixture();
    repo.gitInit();
    repo.generate("mutation", "90");
    repo.generate("init", "demo-project", "@demo", "Example project.");
    repo.generate("package", "reports", "library", "Reports.");
    repo.generate("package", "accounts", "library", "Accounts.");
    repo.generate("slice", ".\\packages\\accounts\\", "reports", "Report");
    assert.ok(existsSync(repo.file("packages/accounts/src/reports/model.ts")));
    assert.deepEqual(
      repo.parse("turbo.json", Turbo).tasks["//#lint"].dependsOn,
      ["@demo/testing#build", "@demo/reports#build", "@demo/accounts#build"]
    );

    const slug = "a".repeat(32);
    repo.generate("infra", slug, "example.com", "default", "env");
    assert.ok(
      repo
        .read("packages/infra/.env.schema")
        .includes(`${slug.toUpperCase()}_ACCESS_EMAIL=`)
    );
    assert.equal(
      repo.pkg().scripts["env:check"],
      "bun run --cwd packages/infra env:check"
    );
    repo.generate("env", "packages/accounts/", "env");
    assert.equal(repo.pkg().scripts["env:check"], "varlock load");
    assert.equal(repo.pkg().scripts["env:run"], "varlock run --");
    repo.generate("oracles", "packages\\accounts");
    assert.ok(
      existsSync(repo.file("packages/accounts/vitest.oracle.config.ts"))
    );
    assertGuidance(repo);
  });

  test(
    "all seven generators compose in a renamed workspace",
    { timeout: 120_000 },
    async () => {
      const repo = await fixture();
      const library = "packages/accounts";
      const app = "apps/web-cli";
      const infra = "packages/infra";
      const tags = Schema.Struct({ tags: Schema.Array(Schema.String) });

      const environment = ".codex/environments/environment.toml";
      repo.write(environment, 'version = 1\r\nname = "effect-starter"\r\n');
      repo.generate("init", "my-app", "@my-org", "Effect application.");
      assert.equal(
        repo.read(environment),
        'version = 1\r\nname = "my-app"\r\n'
      );
      assert.equal(repo.pkg().name, "my-app");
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
      assert.partialDeepStrictEqual(repo.json("tooling/turbo.json"), {
        tasks: { test: { dependsOn: ["@my-org/testing#build"] } },
      });
      assert.partialDeepStrictEqual(repo.pkg("packages/testing"), {
        name: "@my-org/testing",
        description: "Shared Effect test utilities and harness.",
      });
      assert.deepEqual(
        repo.parse("turbo.json", Turbo).tasks["//#lint"].dependsOn,
        ["@my-org/testing#build"]
      );
      assert.ok(
        repo.read("README.md").startsWith("# my-app\n\nEffect application.\n")
      );
      assert.doesNotMatch(repo.read("README.md"), /^## Starting a project$/mu);
      assert.doesNotMatch(repo.read("AGENTS.md"), /`bun run gen`.*`init`/u);

      for (const doc of ["README.md", "AGENTS.md", ...testingDocs]) {
        const content = repo.read(doc);
        assert.ok(content.includes("@my-org/testing"), doc);
        assert.doesNotMatch(
          content,
          /@starter\/(?:testing|tooling)|use the project scope after initialization/u
        );
      }

      repo.generate("package", "accounts", "library", "Account domain.");
      repo.generate("package", "web-cli", "app", "CLI app.");
      assert.partialDeepStrictEqual(repo.json("tooling/turbo.json"), {
        tasks: {
          test: {
            dependsOn: [
              "@my-org/testing#build",
              "@my-org/accounts#build",
              "@my-org/web-cli#build",
            ],
          },
        },
      });
      assert.ok(repo.read(`${app}/src/main.ts`).includes("BunRuntime.runMain"));
      assert.deepEqual(repo.parse(`${app}/turbo.json`, tags).tags, ["app"]);
      assert.equal(repo.pkg(app).scripts["start"], "bun run src/main.ts");

      for (const [target, dir, slice, entity, id] of [
        ["accounts", library, "billing", "Invoice", "@my-org/accounts/Invoice"],
        [app, app, "reporting", "Report", "@my-org/web-cli/Report"],
      ] as const) {
        assert.ok(
          repo
            .read(`${dir}/test/architecture.test.ts`)
            .includes("@my-org/testing/architecture")
        );
        repo.generate("slice", target, slice, entity);
        const source = `${dir}/src/${slice}`;
        assert.ok(repo.read(`${source}/model.ts`).includes(`"${id}"`));
        assert.ok(repo.read(`${source}/service.ts`).includes(`"${id}Service"`));
      }

      const index = `${library}/src/index.ts`;
      const source = repo.read(index);
      const facade = source.slice(source.indexOf("export {"));
      assert.match(facade, /^export \{[^}]+\} from "#billing\/billing";\s*$/u);
      repo.write(index, facade);
      rmSync(repo.file(`${library}/test/index.test.ts`));
      repo.run("oxlint", "--max-warnings", "0", index);

      repo.generate("oracles", library);
      repo.generate("env", library, "env");
      const schema = repo.read(".env.schema");
      verifyProvider(schema, false);
      repo.generate("env", app, "env");
      assert.equal(repo.read(".env.schema"), schema);

      repo.generate("infra", "my-app", "example.com", "my-app", "proton-pass");
      assert.equal(repo.pkg(infra).name, "@my-org/infra");
      assert.equal(repo.pkg().scripts["env:check"], "varlock load");
      assert.equal(repo.pkg().scripts["env:run"], "varlock run --");
      assert.deepEqual(repo.parse(`${infra}/turbo.json`, tags).tags, ["infra"]);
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
      repo.generate("oracles", infra);
      const oracleConfig = repo.read(`${infra}/vitest.oracle.config.ts`);
      assert.ok(oracleConfig.includes('ALCHEMY_DIR: ".cache/alchemy-test"'));
      assert.ok(
        oracleConfig.includes('ALCHEMY_HOME: ".cache/alchemy-test/home"')
      );
      const agents = repo.read("AGENTS.md");
      assert.ok(agents.includes("`ORACLE_SEED=42`"));
      assert.ok(agents.includes('$env:ORACLE_SEED="42"; bun run test:oracles'));
      const output = repo.run("tooling/oracles/run.ts").replaceAll("\\", "/");

      for (const dir of [library, infra]) {
        assert.ok(
          output.includes(
            `skipping ${dir}: no test/**/*.oracle.ts files found`
          ),
          output
        );
      }

      repo.generate("mutation", "90");
      assertGuidance(repo);
      const guidance = repo.read("AGENTS.md");
      assert.ok(
        guidance.indexOf("<!-- END @tanstack/oracles -->") <
          guidance.indexOf("<!-- BEGIN varlock -->")
      );

      repo.offline();

      for (const dir of [library, app, infra]) {
        repo.registered(dir);
      }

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

      for (const dir of [library, app, "packages/testing"]) {
        repo.verify(dir);
      }

      verifyOfflineInfra(repo);
      repo.verifyTooling();
      repo.boundaries();

      for (const file of globSync(
        [
          "{apps,packages}/*/{src,test}/**/*.ts",
          "tooling/{oracles,mutation}/**/*.ts",
          "stryker.config.ts",
        ],
        { cwd: repo.file(".") }
      )) {
        assert.doesNotMatch(repo.read(file), /\{\{\w+\}\}/u, file);
      }

      verifyMutationScopes(repo);
    }
  );

  test("infra wires deployment scripts, dependencies and environment credentials", async () => {
    const repo = await fixture();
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
    const repo = await fixture();
    repo.generate("package", "demo-app", "app", "Demo app.");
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

  test("mutation scaffolds @systemfsoftware/stryker-js, mutant-cafe, MCP, and Bun patches", async () => {
    const repo = await fixture();
    repo.write(".gitignore", "cache/\r\n");
    repo.generate("mutation", "87");
    const pkg = repo.pkg();

    const expectedCatalog = {
      "@systemfsoftware/stryker-js": "23.3.0",
      "@systemfsoftware/stryker-js-typescript-checker": "10.0.4",
      "@systemfsoftware/stryker-js-vitest-runner": "10.2.0",
      "mutant-cafe": "0.2.0",
      "oxc-parser": "0.150.0",
    };

    const expectedPatches: Record<string, string> = {};

    for (const [name, version] of Object.entries(expectedCatalog)) {
      assert.equal(pkg.devDependencies[name], "catalog:testing");
      assert.equal(
        repo.pkg("tooling").devDependencies[name],
        "catalog:testing"
      );
      assert.equal(pkg.catalogs?.["testing"]?.[name], version);

      if (name.startsWith("@systemfsoftware/")) {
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
      "break: 87",
      "low: 87",
      "Math.max(95, 87)",
      "tooling/mutation/vitest.config.ts",
    ]) {
      assert.ok(config.includes(token), token);
    }

    for (const name of ["stryker", "run", "contracts"]) {
      const cli = repo.read(`tooling/mutation/${name}.ts`);
      assert.ok(cli.includes("../src/runtime/node-runtime.ts"));
      assert.ok(cli.includes("./scopes.ts"));
    }

    assert.ok(existsSync(repo.file("tooling/mutation/scopes.ts")));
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

    const contractTests = repo.run(
      "--silent",
      "--cwd",
      "tooling",
      "test",
      "--",
      "tooling/mutation/contracts.test.ts"
    );

    assert.match(contractTests, /"numPassedTests":9\b/u);
  });

  test("mutation merges existing mcp.json servers and patchedDependencies", async () => {
    const repo = await fixture();
    const existing = { command: "echo", args: ["ok"] };
    repo.writeJson("mcp.json", { mcpServers: { existing } });
    const pkg = repo.pkg();

    const patchedDependencies = {
      "@systemfsoftware/stryker-js@23.3.0":
        "patches/@systemfsoftware%2Fstryker-js@23.3.0.patch",
      "other-pkg@1.0.0": "patches/other-pkg@1.0.0.patch",
    };

    const testing = { "oxc-parser": "0.150.0", custom: "1.0.0" };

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
        "oxc-parser": "catalog:testing",
      },
      scripts: { ...pkg.scripts, ...scripts },
      patchedDependencies,
    });

    repo.write(".gitignore", "");
    repo.generate("mutation", "90");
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

  test("oracles scaffolds root tooling idempotently across packages and apps", async () => {
    const repo = await fixture();
    repo.generate("package", "demo-lib", "library", "Demo library.");
    repo.generate("package", "demo-app", "app", "Demo app.");

    for (const name of ["testing", "missing"]) {
      assert.match(repo.reject("oracles", name), /Expected a source package/u);
    }

    repo.generate("oracles", "demo-lib");
    repo.generate("oracles", "apps/demo-app");

    const invalid = repo.invoke(["tooling/oracles/gaps-changed.ts", "--base"]);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /Usage: oracle:gaps:changed/u);

    const rootPkg = repo.pkg();

    const versions = {
      "@tanstack/oracles": "0.0.7",
      "fast-check": "4.11.0",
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

    for (const dir of ["packages/demo-lib", "apps/demo-app"]) {
      assert.ok(
        repo
          .reject("oracles", dir)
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
    const repo = await fixture();
    repo.generate("package", "demo-lib", "library", "Demo library.");
    mkdirSync(repo.file("apps/demo-lib/src"), { recursive: true });

    const ambiguous = /Ambiguous package directory/u;
    assert.match(
      repo.reject("slice", "demo-lib", "billing", "Invoice"),
      ambiguous
    );
    assert.match(repo.reject("oracles", "demo-lib"), ambiguous);
  });

  test("init and infra work without optional editor files", async () => {
    const repo = await fixture();
    const environment = repo.file(".codex/environments/environment.toml");
    rmSync(environment);
    repo.generate("init", "demo-project", "@demo-org", "Example project.");
    assert.equal(repo.pkg().name, "demo-project");
    assert.equal(existsSync(environment), false);

    const opencode = repo.file("opencode.jsonc");
    rmSync(opencode);
    repo.generate("infra", "demo-app", "example.com", "demo-profile", "env");
    assert.equal(repo.pkg("packages/infra").name, "@demo-org/infra");
    assert.equal(existsSync(opencode), false);
  });

  test("init, infra and mutation refuse to replace existing settings", async () => {
    const repo = await fixture();
    repo.generate("init", "demo-project", "@demo-org", "Example.");

    const identity = [
      "package.json",
      "packages/testing/package.json",
      "tooling/package.json",
      "tooling/turbo.json",
      "README.md",
      ".codex/environments/environment.toml",
    ];

    const second = ["init", "other", "@other", "Other."] as const;
    assert.match(
      repo.rejectUnchanged(identity, ...second),
      /Project already initialized/u
    );

    repo.generate("infra", "demo", "example.com", "default", "env");

    const deployment = [
      "package.json",
      "packages/infra/package.json",
      "packages/infra/alchemy.run.ts",
      "packages/infra/.env.schema",
      "opencode.jsonc",
    ];

    const replacement = [
      "infra",
      "other",
      "example.org",
      "other",
      "proton-pass",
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

    repo.generate("mutation", "87");
    const watched = ["package.json", "stryker.config.ts", "mcp.json"];
    assert.match(
      repo.rejectUnchanged(watched, "mutation", "95"),
      /Already exists/u
    );
  });

  test("incomplete positional answers name the required arguments and missing fields", async () => {
    const repo = await fixture();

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
    const repo = await fixture();

    const watched = [
      "package.json",
      "turbo.json",
      "tsconfig.json",
      "oxlint.config.ts",
      "packages/testing/package.json",
    ];

    for (const [name, ...values] of [
      ["init", "demo-app", "invalid", "Example"],
      ["package", "../escape", "app", "Unsafe"],
      ["slice", "testing", "billing", "Invoice"],
      ["slice", "missing", "billing", "not-an-entity"],
      ["infra", "demo", "bad-.example", "demo", "env"],
      ["env", "testing", "env", "Example"],
      ["env", "missing", "unrecognized", "Example"],
      ["mutation", "90.5"],
      ["oracles", "../escape"],
    ] as const) {
      repo.rejectUnchanged(watched, name, ...values);
    }

    const outputs = ["escape", "packages/infra", ".env.schema"];

    for (const output of [...outputs, ...mutationOutputs]) {
      assert.equal(existsSync(repo.file(output)), false);
    }
  });
});
