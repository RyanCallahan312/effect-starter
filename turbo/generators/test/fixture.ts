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
import { beforeAll } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";

import {
  isolatedTestEnv,
  scopedTestDir,
} from "../../../packages/testing/support/env.ts";
import { discoverWorkspaces } from "../../../tooling/src/workspace-discovery.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const encodePrettyJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Unknown, { space: 2 })
);

export const root = path.resolve(import.meta.dirname, "../../..");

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
  "changeset",
  "version-packages",
  "release",
  "prepare",
  "doctor",
  "toolchain:sync",
  "toolchain:sync:check",
  "workspace:sync",
  "workspace:sync:check",
  "check:templates",
  "typecheck:readme",
  "lookup-api",
  "lookup-ref",
  "clean:dist",
  "test:generators",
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
  "oxc-parser",
  "oxfmt",
  "oxlint",
  "tsrs",
  "turbo",
  "ultracite",
  "vitest",
]);

const pick = (
  entries: Readonly<Record<string, string>>,
  keys: ReadonlySet<string>
) =>
  Object.fromEntries(Object.entries(entries).filter(([key]) => keys.has(key)));

export const testingDocs = [
  ".agents/skills/effect-ts/references/architecture.md",
  ".agents/skills/effect-ts/references/domain-design.md",
  ".agents/skills/testing/SKILL.md",
  ".agents/skills/testing/references/effect-native-and-concurrency.md",
];

type FixtureJson =
  | Schema.Json
  | { readonly [key: string]: FixtureJson | undefined };

export const mutationOutputs = [
  "tooling/mutation",
  "patches",
  "stryker.config.ts",
  "mcp.json",
  ".agents/skills/testing/references/oracles-and-mutation.md",
];

export const strykerServer = { command: "bun", args: ["run", "mutate:mcp"] };

const strings = Schema.Record(Schema.String, Schema.String);

const Manifest = Schema.Struct({
  name: Schema.String,
  private: Schema.Boolean,
  description: Schema.optional(Schema.String),
  workspaces: Schema.optional(Schema.Array(Schema.String)),
  catalogs: Schema.optional(Schema.Record(Schema.String, strings)),
  scripts: strings,
  devDependencies: strings,
  dependencies: Schema.optional(strings),
  patchedDependencies: Schema.optional(strings),
  exports: Schema.optional(strings),
  imports: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  sideEffects: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])
  ),
});

const taskDependencies = Schema.Struct({
  dependsOn: Schema.Array(Schema.String),
});

export const Turbo = Schema.Struct({
  tasks: Schema.Struct({
    "//#lint": taskDependencies,
    "//#test:clean": taskDependencies,
    "//#test:build": taskDependencies,
  }),
});

export const ToolingTurbo = Schema.Struct({
  tasks: Schema.Struct({
    test: taskDependencies,
    "test:contracts": taskDependencies,
    "test:workspace": taskDependencies,
    "test:generators": Schema.Struct({
      dependsOn: Schema.optional(Schema.Array(Schema.String)),
    }),
  }),
});

const openRepo = async (dir: string) => {
  const cwd = path.join(dir, "repo");
  const file = (name: string) => path.join(cwd, name);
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
    encodeJson({
      lastUpdate: DateTime.toEpochMillis(DateTime.nowUnsafe()),
      latest: "0.0.0",
    })
  );
  const read = (name: string) => readFileSync(file(name), "utf-8");
  const lintConfig = read("oxlint.config.ts");

  const parse = <T>(name: string, schema: Schema.Schema<T>) => {
    const value: unknown = Bun.JSONC.parse(read(name));
    assert.ok(Schema.is(schema)(value), `Invalid ${name}`);

    return value;
  };

  const json = (name: string) => parse(name, Schema.Json);
  const pkg = (dirName = ".") => parse(`${dirName}/package.json`, Manifest);

  const invoke = (
    args: readonly string[],
    extra: Readonly<Record<string, string>> = {},
    input?: string
  ) => {
    const result = spawnSync(process.execPath, ["run", ...args], {
      cwd,
      input,
      env: { ...env, ...extra },
      encoding: "utf-8",
      timeout: args.includes("check") ? 180_000 : 60_000,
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
    write(name, `${encodePrettyJson(value)}\n`);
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

  const boundaries = () => {
    const packages = discoverWorkspaces(cwd).map(
      ({ dir: workspace }) => workspace
    );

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

  const seedAction = (
    name: string,
    fields: Readonly<Record<string, string>>
  ) => {
    const { status, stdout, stderr } = invoke(
      ["generator-entry.js", name],
      {},
      encodeJson(fields)
    );

    assert.equal(status, 0, stdout + stderr);
    assert.equal(stderr, "");
    assert.match(stdout, /^Wrote [1-9]\d* files\s*$/u);
  };

  const seedPackage = (
    name: string,
    kind: "library" | "app",
    description: string,
    group = ""
  ) => {
    seedAction("package", { name, kind, description, group });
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

  // Why: validation matrices exercise the same Bun entrypoint and Workspace.runPlan
  // as the Plop CLI, without paying for its interactive frontend on every row.
  const rejectAction = (
    name: string,
    fields: Readonly<Record<string, string>>
  ) => {
    const { status, stdout, stderr } = invoke(
      ["generator-entry.js", name],
      {},
      encodeJson(fields)
    );

    assert.equal(status, 1, stdout + stderr);
    assert.equal(stdout, "");
    assert.ok(stderr.trim().length > 0);

    return stderr;
  };

  const rejectUnchanged = (
    watched: readonly string[],
    name: string,
    fields: Readonly<Record<string, string>>
  ) => {
    const before = watched.map(read);
    const message = rejectAction(name, fields);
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
      run("tsrs", "-b", "packages/testing/tsconfig.json");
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

    assert.equal(run("tsrs", "--noEmit", "-p", config), "");
    write(config, generated);
  };

  const clean = (...paths: string[]) => {
    const typed: string[] = [];
    const optionalImports: string[] = [];

    for (const target of paths) {
      if (
        /^(?:apps|packages)\/[^/]+(?:\/[^/]+)?$/u.test(target) &&
        existsSync(file(`${target}/package.json`))
      ) {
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

  const registered = (pkgDir: string) => {
    assert.equal(read(`${pkgDir}/bunfig.toml`), "env = false\n");
    assert.ok(read(`${pkgDir}/vitest.config.ts`).includes("envDir: false"));

    const { references } = parse(
      "tsconfig.json",
      Schema.Struct({
        references: Schema.Array(Schema.Struct({ path: Schema.String })),
      })
    );

    assert.ok(
      references.some(({ path: entry }) => entry === `./${pkgDir}`),
      `${pkgDir}: missing tsconfig reference`
    );
    assert.equal(read("oxlint.config.ts"), lintConfig);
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
    rejectAction,
    rejectUnchanged,
    workspaceProgram,
    boundaries,
    verifyTooling,
    resetTooling,
    write,
    writeJson,
    run,
    generate,
    seedAction,
    seedPackage,
    reject,
    clean,
    linkTestingPackage,
    registered,
    offline,
    lintConfig,
  };
};

const starterDependency = (dep: string) =>
  dep === "@starter/testing#build" || !dep.endsWith("#build");

const starterClean = (dep: string) =>
  dep === "@starter/testing#clean" || !dep.endsWith("#clean");

const prepareStarter = async (dir: string) => {
  const cwd = path.join(dir, "repo");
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

  const { file, read, parse, pkg, write, writeJson, resetTooling, run } =
    await openRepo(dir);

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
    workspaces: ["apps/*", "packages/*", "tooling"],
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

  const restoreName = (name: string) =>
    read(name)
      .replaceAll(testing.name, "@starter/testing")
      .replaceAll(tooling.name, "@starter/tooling");

  for (const name of [
    "package.json",
    "packages/testing/package.json",
    "tooling/package.json",
    "tooling/src/runtime/node-runtime.ts",
    "tooling/turbo.json",
    "tooling/tsconfig.json",
    "turbo.json",
    ...testingDocs,
  ]) {
    write(name, restoreName(name));
  }

  if (manifest.name !== "effect-starter") {
    const workspaceFile = "turbo/generators/workspace.ts";
    write(
      workspaceFile,
      read(workspaceFile).replaceAll(
        `"${manifest.name}/turbo/generators/workspace"`,
        '"effect-starter/turbo/generators/workspace"'
      )
    );
  }

  const toolingTurbo = parse("tooling/turbo.json", ToolingTurbo);

  writeJson("tooling/turbo.json", {
    ...toolingTurbo,
    tasks: {
      ...toolingTurbo.tasks,
      test: {
        ...toolingTurbo.tasks.test,
        dependsOn: toolingTurbo.tasks.test.dependsOn.filter(starterDependency),
      },
      "test:contracts": {
        ...toolingTurbo.tasks["test:contracts"],
        dependsOn:
          toolingTurbo.tasks["test:contracts"].dependsOn.filter(
            starterDependency
          ),
      },
      "test:workspace": {
        ...toolingTurbo.tasks["test:workspace"],
        dependsOn:
          toolingTurbo.tasks["test:workspace"].dependsOn.filter(
            starterDependency
          ),
      },
    },
  });
  run("oxfmt", "tooling/turbo.json", "tooling/package.json");

  const turbo = parse("turbo.json", Turbo);
  writeJson("turbo.json", {
    ...turbo,
    tasks: {
      ...turbo.tasks,
      "//#lint": {
        ...turbo.tasks["//#lint"],
        dependsOn: turbo.tasks["//#lint"].dependsOn.filter(starterDependency),
      },
      "//#test:clean": {
        ...turbo.tasks["//#test:clean"],
        dependsOn: turbo.tasks["//#test:clean"].dependsOn.filter(starterClean),
      },
      "//#test:build": {
        ...turbo.tasks["//#test:build"],
        dependsOn:
          turbo.tasks["//#test:build"].dependsOn.filter(starterDependency),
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
    const compiler = catalogs["typescript"];
    assert.ok(compiler);
    write(
      "README.md",
      `# effect-starter\n\nStarter.\n\n## Starting a project\n\nRun init.\n\n## Generators\n\nUse \`@starter/testing\` in new packages.\n\nCompiler: tsrs@${compiler["tsrs"]}, @effect/tsgo@${compiler["@effect/tsgo"]}.\n`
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

  // Why: bundle the real CLI entry once per starter to avoid resolving Effect
  // and its transitive imports afresh in every short-lived action subprocess.
  const entry = await Bun.build({
    entrypoints: [file("turbo/generators/generate.ts")],
    target: "bun",
    external: ["oxfmt"],
    throw: true,
  });

  assert.deepEqual(entry.logs, []);
  assert.equal(entry.outputs.length, 1);

  const [output] = entry.outputs;
  assert.ok(output);
  write("generator-entry.js", await output.text());
  rmSync(file("node_modules"));

  return cwd;
};

class StarterError extends Schema.TaggedError<
  StarterError,
  { readonly brand: unique symbol }
>()("StarterError", { message: Schema.String }) {}

let starter: string;

beforeAll(() =>
  Effect.gen(function* setupStarter() {
    const dir = yield* scopedTestDir("gen-starter-");
    starter = yield* Effect.tryPromise({
      try: async () => await prepareStarter(dir),
      catch: (cause) => StarterError.make({ message: String(cause) }),
    });
  }).pipe(Effect.provide(BunServices.layer))
);

export const scopedFixture = Effect.fn("GeneratorTest.fixture")(
  function* scopedFixture() {
    const dir = yield* scopedTestDir("gen-");

    return yield* Effect.tryPromise({
      try: async () => await fixture(dir),
      catch: (cause) => StarterError.make({ message: String(cause) }),
    });
  }
);

export const fixture = async (dir: string) => {
  cpSync(starter, path.join(dir, "repo"), { recursive: true });

  return await openRepo(dir);
};

export type Fixture = Awaited<ReturnType<typeof fixture>>;

const headings = {
  varlock: "Environment & Secrets (Varlock)",
  infra: "Infrastructure & Deployment",
  "mutation-testing": "Mutation Testing",
  "@tanstack/oracles": "Oracle-Owned Code (`@tanstack/oracles`)",
};

export const assertGuidance = (repo: Fixture) => {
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

export const verifyProvider = (schema: string, proton: boolean) => {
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
