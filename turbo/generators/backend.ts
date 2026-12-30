import { Effect, Schema } from "effect";

import { createPackage } from "./projects.ts";
import {
  directory,
  ensure,
  failure,
  generatorError,
  json,
  PackageDependencies,
  packageTarget,
  Workspace,
} from "./workspace.ts";

const Project = Schema.Struct({
  name: directory,
  description: Schema.NonEmptyString.check(
    Schema.isTrimmed(),
    Schema.isPattern(/^[^\r\n]+$/u)
  ),
});

const Sqlite = Schema.Struct({
  ...Project.fields,
  group: Schema.optional(Schema.Union([directory, Schema.Literal("")])),
});

const ArtifactStore = Schema.Struct({ packageDir: packageTarget });

const RpcApp = Schema.Struct({
  ...Project.fields,
  contractsDir: Schema.optional(
    Schema.Union([packageTarget, Schema.Literal("")])
  ),
});

const Adapter = Schema.Struct({
  ...Project.fields,
  contractsDir: packageTarget,
});

const drivers = {
  "@effect/sql-sqlite-bun": "4.2.2",
  "@effect/sql-sqlite-node": "4.2.2",
};

const platform = { "@effect/platform-bun": "catalog:effect" };

const Manifest = Schema.Struct({
  ...PackageDependencies.fields,
  imports: Schema.Record(Schema.String, Schema.Json),
});

type BackendTemplate =
  | "sqlite"
  | "rpc-app/contracts"
  | "rpc-app/server"
  | "cli"
  | "mcp";

const specialize = Effect.fn("Generator.specialize")(function* specialize(
  content: string,
  contractsPackage: string | undefined,
  template: BackendTemplate
) {
  const value: unknown = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Json)
  )(content);

  if (!Schema.is(Manifest)(value)) {
    return yield* failure("Invalid generated manifest");
  }

  if (template === "sqlite") {
    return json({
      ...value,
      imports: {
        "#sqlite": {
          bun: "@effect/sql-sqlite-bun/SqliteClient",
          default: "@effect/sql-sqlite-node/SqliteClient",
        },
        ...value.imports,
      },
      dependencies: Object.fromEntries(
        Object.keys(drivers).map((driver) => [driver, "catalog:effect"])
      ),
      devDependencies: { ...value.devDependencies, ...platform },
    });
  }

  return json({
    ...value,
    rpcContracts: template === "rpc-app/server" ? contractsPackage : undefined,
    dependencies:
      contractsPackage === undefined
        ? value.dependencies
        : { ...value.dependencies, [contractsPackage]: "workspace:*" },
  });
});

// Why: retain the package generator's validation, group handling, scripts and depth-aware configs in one plan.
const scaffold = Effect.fn("Generator.scaffold")(function* scaffold(
  project: typeof Sqlite.Type,
  template: BackendTemplate,
  contractsPackage?: string
) {
  const workspace = yield* Workspace;
  const { scope, testingPackage } = yield* workspace.identity;
  const kind = contractsPackage === undefined ? "library" : "app";
  const group = project.group ?? "";
  const libraries = group === "" ? "packages" : `packages/${group}`;
  const parent = contractsPackage === undefined ? libraries : "apps";
  const dir = `${parent}/${project.name}`;
  const packageName = `${scope}/${project.name}`;

  const replaced = new Set([
    "src/index.ts",
    "src/main.ts",
    "test/index.test.ts",
  ]);

  const add = Effect.fn("Generator.addBackendFile")(function* add(
    file: string,
    content: string | Uint8Array
  ) {
    const relative = file.slice(dir.length + 1);

    if (replaced.has(relative)) {
      return;
    }

    const output =
      relative === "package.json" && Schema.is(Schema.String)(content)
        ? yield* specialize(content, contractsPackage, template)
        : content;

    yield* workspace.add(file, output);
  });

  yield* createPackage(json({ ...project, kind })).pipe(
    Effect.provideService(Workspace, { ...workspace, add })
  );
  yield* workspace.tree(template, dir, {
    packageName,
    clientServiceKey: `${packageName}/Client`,
    name: project.name,
    testingPackage,
    contractsPackage: contractsPackage ?? "",
  });

  return { dir, packageName };
});

export const sqlite = Effect.fn("Generator.sqlite")(function* sqlite(
  input: string
) {
  const workspace = yield* Workspace;

  const project = yield* Schema.decodeEffect(Schema.fromJsonString(Sqlite))(
    input
  );

  const root = yield* workspace.rootPackage;
  const catalog = root.catalogs["effect"];

  for (const [name, version] of Object.entries(drivers)) {
    yield* ensure(
      catalog?.[name] === undefined || catalog[name] === version,
      `Conflicting catalogs.effect.${name}`
    );
  }

  yield* workspace.update(
    "package.json",
    json({
      ...root,
      catalogs: { ...root.catalogs, effect: { ...catalog, ...drivers } },
    })
  );
  yield* scaffold(project, "sqlite");
});

const library = Effect.fn("Generator.library")(function* library(
  target: string
) {
  const workspace = yield* Workspace;
  const dir = yield* workspace.requireSourcePackage(target);
  yield* ensure(
    dir.startsWith("packages/") && dir !== "packages/infra",
    `Expected a library: ${target}`
  );

  return dir;
});

export const artifactStore = Effect.fn("Generator.artifactStore")(
  function* artifactStore(input: string) {
    const workspace = yield* Workspace;

    const { packageDir } = yield* Schema.decodeEffect(
      Schema.fromJsonString(ArtifactStore)
    )(input);

    const dir = yield* library(packageDir);
    yield* workspace.requireNew(`${dir}/src/artifacts`);
    yield* workspace.addExports(
      dir,
      [
        "ArtifactId",
        "ArtifactMetadata",
        "ArtifactStore",
        "ArtifactStoreFailure",
        "stagedTransaction",
        "type ArtifactFailure",
        "type AtomicOperation",
        "type StageText",
      ],
      "#artifacts/artifacts"
    );
    yield* workspace.tree("artifact-store", dir, {
      packageName: yield* workspace.packageName(dir),
      testingPackage: (yield* workspace.identity).testingPackage,
    });
    const file = `${dir}/package.json`;
    const pkg = yield* workspace.fromFile(file, PackageDependencies);
    const current = pkg.devDependencies?.["@effect/platform-bun"];
    yield* ensure(
      current === undefined || current === "catalog:effect",
      "Conflicting @effect/platform-bun"
    );
    yield* workspace.update(
      file,
      json({ ...pkg, devDependencies: { ...pkg.devDependencies, ...platform } })
    );
  }
);

// Invariant: Workspace.register discovers disk plus one pending project. Include the
// paired library in the app's staged metadata without publishing either early.
const includeContracts = Effect.fn("Generator.includeContracts")(
  function* includeContracts(dir: string, name: string) {
    const workspace = yield* Workspace;

    const solution = yield* workspace.fromFile(
      "tsconfig.json",
      Schema.Struct({
        references: Schema.Array(Schema.Struct({ path: Schema.String })),
      })
    );

    const references = [...solution.references, { path: `./${dir}` }];
    references.sort((a, b) => a.path.localeCompare(b.path, "en"));
    yield* workspace.update("tsconfig.json", json({ ...solution, references }));

    const config = Schema.Struct({
      tasks: Schema.Record(
        Schema.String,
        Schema.Struct({
          dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
        })
      ),
    });

    for (const [file, targets] of [
      ["turbo.json", ["//#lint", "//#test:clean", "//#test:build"]],
      ["tooling/turbo.json", ["test", "test:workspace"]],
    ] as const) {
      const turbo = yield* workspace.fromFile(file, config);
      const tasks = { ...turbo.tasks };

      for (const target of targets) {
        const task = tasks[target];
        const deps = task?.dependsOn ?? [];
        const suffix = target === "//#test:clean" ? "#clean" : "#build";

        const managed = (dep: string) =>
          !dep.startsWith("//#") && dep.endsWith(suffix);

        const builds = [...deps.filter(managed), `${name}${suffix}`].toSorted();
        tasks[target] = {
          ...task,
          dependsOn: [...deps.filter((dep) => !managed(dep)), ...builds],
        };
      }

      yield* workspace.update(file, json({ ...turbo, tasks }));
    }
  }
);

const existingContracts = Effect.fn("Generator.existingContracts")(
  function* existingContracts(target: string, initialize: boolean) {
    const workspace = yield* Workspace;
    const dir = yield* library(target);
    const packageName = yield* workspace.packageName(dir);
    const index = yield* workspace.readText(`${dir}/src/index.ts`);

    const names = yield* Effect.try({
      try: () => new Bun.Transpiler({ loader: "ts" }).scan(index).exports,
      catch: generatorError,
    });

    const required = [
      "Api",
      "Client",
      "Item",
      "Key",
      "Missing",
      "Notes",
      "rpcClient",
      "httpClient",
      "liveClient",
      "settings",
    ];

    if (!required.every((name) => names.includes(name))) {
      yield* ensure(
        initialize,
        `Expected RPC contracts in ${dir}; run gen rpc-app first`
      );
      yield* workspace.addExports(
        dir,
        [...required, "type Payload", "type Success"],
        "#rpc"
      );
      yield* workspace.add(
        `${dir}/src/rpc.ts`,
        yield* workspace.template("rpc-app/contracts/src/index.ts", {
          packageName,
          clientServiceKey: `${packageName}/rpc/Client`,
        })
      );
    }

    return packageName;
  }
);

export const rpcApp = Effect.fn("Generator.rpcApp")(function* rpcApp(
  input: string
) {
  const { contractsDir, ...project } = yield* Schema.decodeEffect(
    Schema.fromJsonString(RpcApp)
  )(input);

  if (contractsDir !== undefined && contractsDir !== "") {
    yield* scaffold(
      project,
      "rpc-app/server",
      yield* existingContracts(contractsDir, true)
    );

    return;
  }

  const contracts = yield* scaffold(
    {
      name: `${project.name}-contracts`,
      description: `RPC contracts for ${project.name}`,
    },
    "rpc-app/contracts"
  );

  yield* scaffold(project, "rpc-app/server", contracts.packageName);
  yield* includeContracts(contracts.dir, contracts.packageName);
});

const adapter = (template: "cli" | "mcp") =>
  Effect.fn(`Generator.${template}`)(function* createAdapter(input: string) {
    const { contractsDir, ...project } = yield* Schema.decodeEffect(
      Schema.fromJsonString(Adapter)
    )(input);

    yield* scaffold(
      project,
      template,
      yield* existingContracts(contractsDir, false)
    );
  });

export const cli = adapter("cli");
export const mcp = adapter("mcp");
