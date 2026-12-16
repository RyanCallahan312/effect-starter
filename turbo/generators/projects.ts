import { Effect, FileSystem, Schema } from "effect";

import {
  directory,
  ensure,
  generatorError,
  json,
  packageTarget,
  slug,
  testingFile,
  Workspace,
} from "./workspace.ts";

const description = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isPattern(/^[^\r\n]+$/u)
);

const Init = Schema.Struct({
  projectName: slug,
  scope: Schema.String.check(
    Schema.isPattern(/^@[a-z0-9][a-z0-9._-]*$/u),
    Schema.isMaxLength(150)
  ),
  description,
});

const Turbo = Schema.Struct({
  tasks: Schema.Struct({
    "//#lint": Schema.Struct({ dependsOn: Schema.Array(Schema.String) }),
  }),
});

const updateEnvironment = Effect.fn("Generator.updateEnvironment")(
  function* updateEnvironment(projectName: string) {
    const fs = yield* FileSystem.FileSystem;
    const workspace = yield* Workspace;
    const file = ".codex/environments/environment.toml";

    if (!(yield* fs.exists(file))) {
      return;
    }

    const raw = yield* workspace.readText(file);
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(eol);

    const index = lines.findIndex(
      (line) => line.split("=")[0]?.trim() === "name"
    );

    yield* ensure(index !== -1, "Missing Codex environment name");

    lines[index] = `name = ${json(projectName)}`;
    const text = lines.join(eol);

    const value = yield* Effect.try({
      try: () => Bun.TOML.parse(text),
      catch: generatorError,
    });

    yield* Schema.decodeUnknownEffect(
      Schema.Struct({ name: Schema.Literal(projectName) })
    )(value);

    yield* workspace.update(file, text);
  }
);

export const init = Effect.fn("Generator.init")(function* init(input: string) {
  const fs = yield* FileSystem.FileSystem;
  const workspace = yield* Workspace;
  const args = yield* Schema.decodeEffect(Schema.fromJsonString(Init))(input);

  for (const group of ["apps", "packages"]) {
    if (yield* fs.exists(group)) {
      const entries = yield* fs.readDirectoryEntries(group);

      yield* ensure(
        entries.every(
          (entry) =>
            `${group}/${entry.name}` === "packages/testing" ||
            entry.type === "File"
        ),
        "Run gen init before creating workspace packages"
      );
    }
  }

  const named = Schema.Struct({ name: Schema.String });
  const root = yield* workspace.rootPackage;
  const tooling = yield* workspace.fromFile("tooling/package.json", named);
  const testing = yield* workspace.fromFile(testingFile, named);

  yield* ensure(
    root.name === "effect-starter" &&
      testing.name === "@starter/testing" &&
      tooling.name === "@starter/tooling",
    "Project already initialized"
  );

  const name = `${args.scope}/testing`;

  yield* ensure(
    args.projectName !== root.name || name !== testing.name,
    "Choose a new project name or scope"
  );

  const toolingName = `${args.scope}/tooling`;

  const rename = (text: string) =>
    text.replaceAll(testing.name, name).replaceAll(tooling.name, toolingName);

  yield* ensure(
    root.devDependencies[tooling.name] === "catalog:tooling" &&
      root.catalogs["tooling"]?.[tooling.name] === "workspace:*",
    "Missing tooling dependency"
  );
  yield* ensure(
    toolingName === tooling.name ||
      (root.devDependencies[toolingName] === undefined &&
        root.catalogs["tooling"]?.[toolingName] === undefined),
    "Conflicting tooling dependency"
  );

  yield* workspace.update(
    "package.json",
    rename(json({ ...root, name: args.projectName }))
  );
  yield* workspace.update(testingFile, json({ ...testing, name }));

  for (const file of [
    "tooling/package.json",
    "tooling/turbo.json",
    "tooling/tsconfig.json",
  ]) {
    const current = yield* workspace.readText(file);
    const updated = rename(current);

    if (updated !== current) {
      yield* workspace.update(file, updated);
    }
  }

  const turbo = yield* workspace.fromFile("turbo.json", Turbo);
  const lint = turbo.tasks["//#lint"];
  const dependency = `${testing.name}#build`;

  yield* ensure(
    lint.dependsOn.includes(dependency),
    "Missing testing build dependency"
  );

  yield* workspace.update("turbo.json", rename(json(turbo)));
  yield* updateEnvironment(args.projectName);

  const rest = (yield* workspace.readText("README.md"))
    .replaceAll("\r\n", "\n")
    .split("\n\n")
    .slice(2)
    .join("\n\n")
    .split(/(?=^## )/mu)
    .filter((section) => !section.startsWith("## Starting a project\n"))
    .join("")
    .replace(/^\| `bun run gen init`[^\n]*\n/mu, "")
    .replaceAll(testing.name, name)
    .replaceAll(tooling.name, toolingName);

  yield* workspace.update(
    "README.md",
    [`# ${args.projectName}`, args.description, rest].join("\n\n")
  );

  for (const doc of [
    "AGENTS.md",
    ".agents/skills/effect-ts/references/architecture.md",
    ".agents/skills/testing/SKILL.md",
    ".agents/skills/testing/references/effect-native-and-concurrency.md",
  ]) {
    if (yield* fs.exists(doc)) {
      const content = yield* workspace.readText(doc);

      const renamed = rename(content).replaceAll(
        " (use the project scope after initialization)",
        ""
      );

      const updated =
        doc === "AGENTS.md"
          ? renamed.replace("`init`, `package`", "`package`")
          : renamed;

      if (updated !== content) {
        yield* workspace.update(doc, updated);
      }
    }
  }
});

const registerContractBuild = Effect.fn("Generator.registerContractBuild")(
  function* registerContractBuild(packageName: string) {
    const workspace = yield* Workspace;
    const file = "tooling/turbo.json";

    const config = yield* workspace.fromFile(
      file,
      Schema.Struct({
        tasks: Schema.Struct({
          test: Schema.Struct({ dependsOn: Schema.Array(Schema.String) }),
        }),
      })
    );

    const { test } = config.tasks;

    // Why: the artifact contracts read dist/ for apps and libraries. Turbo must
    // finish every build first, including when a cached build restores dist/.
    yield* workspace.update(
      file,
      json({
        ...config,
        tasks: {
          ...config.tasks,
          test: {
            ...test,
            dependsOn: [
              ...new Set([...test.dependsOn, `${packageName}#build`]),
            ],
          },
        },
      })
    );
  }
);

const Package = Schema.Struct({
  name: directory.check(
    Schema.makeFilter((name) => name !== "tooling" || "Reserved for tooling"),
    Schema.makeFilter((name) => name !== "infra" || "Reserved for gen infra"),
    Schema.makeFilter(
      (name) => name !== "testing" || "Reserved for packages/testing"
    )
  ),
  kind: Schema.Literals(["library", "app"]),
  description,
});

export const createPackage = Effect.fn("Generator.createPackage")(
  function* createPackage(input: string) {
    const workspace = yield* Workspace;

    const args = yield* Schema.decodeEffect(Schema.fromJsonString(Package))(
      input
    );

    const app = args.kind === "app";
    const dir = `${app ? "apps" : "packages"}/${args.name}`;
    yield* workspace.requireNew(`apps/${args.name}`);
    yield* workspace.requireNew(`packages/${args.name}`);
    const { testingPackage, scope } = yield* workspace.identity;
    const clean = `bun -e "import { rmSync } from 'node:fs'; rmSync('dist', { force: true, recursive: true })"`;

    const manifest = {
      name: `${scope}/${args.name}`,
      version: "0.0.0",
      private: true,
      description: args.description,
      files: app
        ? undefined
        : [
            "dist/**/*.js",
            "dist/**/*.js.map",
            "dist/**/*.d.ts",
            "dist/**/*.d.ts.map",
            "src/**/*.ts",
          ],
      type: "module",
      sideEffects: app ? undefined : false,
      imports: {
        "#*": {
          types: "./src/*.ts",
          bun: "./src/*.ts",
          development: "./src/*.ts",
          default: "./dist/*.js",
        },
      },
      exports: app
        ? undefined
        : { ".": "./dist/index.js", "./package.json": "./package.json" },
      scripts: {
        clean,
        build: `${clean} && tsc -b --force`,
        dev: "tsc -b --watch",
        typecheck:
          "tsc --noEmit --tsBuildInfoFile .cache/typecheck.tsbuildinfo && tsc -p tsconfig.test.json",
        test: "strict-vitest",
        prepack: app ? undefined : "bun run build",
        start: app ? "bun run src/main.ts" : undefined,
      },
      dependencies: app
        ? { "@effect/platform-bun": "catalog:effect", effect: "catalog:effect" }
        : undefined,
      devDependencies: {
        "@effect/vitest": "catalog:testing",
        [testingPackage]: "workspace:*",
        "@types/bun": "catalog:typescript",
        effect: app ? undefined : "catalog:effect",
        typescript: "catalog:typescript",
        vitest: "catalog:testing",
      },
      peerDependencies: app ? undefined : { effect: "catalog:effect" },
    };

    for (const file of [
      "test/architecture.test.ts",
      "test/tsconfig.json",
      "tsconfig.test.json",
      "vitest.config.ts",
    ]) {
      yield* workspace.add(
        `${dir}/${file}`,
        yield* workspace.template(`package/${file}`, { testingPackage })
      );
    }

    const folder = app ? "package/app" : "package";

    for (const file of ["src/index.ts", "test/index.test.ts"]) {
      yield* workspace.add(
        `${dir}/${file}`,
        yield* workspace.template(`${folder}/${file}`, { name: args.name })
      );
    }

    yield* workspace.add(`${dir}/package.json`, json(manifest));
    yield* workspace.add(
      `${dir}/tsconfig.json`,
      json({
        extends: "../../tsconfig.base.json",
        compilerOptions: { types: app ? ["bun"] : [] },
        include: ["src"],
      })
    );

    if (app) {
      yield* workspace.add(
        `${dir}/src/main.ts`,
        yield* workspace.template("package/app/src/main.ts")
      );
      yield* workspace.add(
        `${dir}/turbo.json`,
        json({
          $schema: "https://turborepo.com/schema.json",
          extends: ["//"],
          tags: ["app"],
        })
      );
    } else {
      const turbo = yield* workspace.fromFile("turbo.json", Turbo);
      const lint = turbo.tasks["//#lint"];
      yield* workspace.update(
        "turbo.json",
        json({
          ...turbo,
          tasks: {
            ...turbo.tasks,
            "//#lint": {
              ...lint,
              dependsOn: [
                ...new Set([...lint.dependsOn, `${manifest.name}#build`]),
              ],
            },
          },
        })
      );
    }

    yield* registerContractBuild(manifest.name);
    yield* workspace.register(dir);
  }
);

const Slice = Schema.Struct({
  packageDir: packageTarget,
  name: directory,
  entity: Schema.String.check(
    Schema.isPattern(/^[A-Z][a-zA-Z0-9]*$/u),
    Schema.isMaxLength(64)
  ),
});

export const slice = Effect.fn("Generator.slice")(function* slice(
  input: string
) {
  const workspace = yield* Workspace;

  const { packageDir, name, entity } = yield* Schema.decodeEffect(
    Schema.fromJsonString(Slice)
  )(input);

  yield* ensure(
    !["model", "service"].includes(name),
    "Slice name conflicts with an internal module"
  );

  const dir = yield* workspace.requireSourcePackage(packageDir);

  const dest = `${dir}/src/${name}`;
  yield* workspace.requireNew(dest);

  const names = [
    entity,
    `Invalid${entity}`,
    `${entity}Service`,
    `current${entity}`,
  ];

  yield* workspace.addExports(dir, names, `#${name}/${name}`);

  const values = {
    name,
    entity,
    packageName: yield* workspace.packageName(dir),
  };

  for (const file of ["model", "service", "barrel"]) {
    const output = file === "barrel" ? name : file;
    yield* workspace.add(
      `${dest}/${output}.ts`,
      yield* workspace.template(`slice/src/${file}.ts`, values)
    );
  }

  yield* workspace.add(
    `${dir}/test/${name}.test.ts`,
    yield* workspace.template("slice/test/slice.test.ts", values)
  );
});
