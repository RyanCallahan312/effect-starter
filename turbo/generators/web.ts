import { Effect, Path, Schema } from "effect";

import { discoverWorkspaces } from "../../tooling/src/workspace-discovery.ts";
import {
  directory,
  ensure,
  failure,
  generatorError,
  installTestingReference,
  json,
  packageTarget,
  Workspace,
} from "./workspace.ts";

const Web = Schema.Struct({
  name: directory.check(
    Schema.makeFilter(
      (name) =>
        !["testing", "tooling", "infra"].includes(name) ||
        "Reserved package name"
    )
  ),
  description: Schema.NonEmptyString.check(
    Schema.isTrimmed(),
    Schema.isPattern(/^[^\r\n]+$/u)
  ),
  e2e: Schema.optional(Schema.Literals(["true", "false"])),
  contractsDir: Schema.optional(
    Schema.Union([packageTarget, Schema.Literal("")])
  ),
});

const playwright = Effect.fn("Generator.playwright")(function* playwright(
  name: string,
  dir: string
) {
  const workspace = yield* Workspace;
  const root = yield* workspace.rootPackage;
  const script = `e2e:${name}`;
  yield* ensure(
    !Object.hasOwn(root.scripts, script),
    `Existing script: ${script}`
  );
  const { testing } = root.catalogs;
  const run = `bun run ${script}`;
  const current = root.scripts["e2e"];
  yield* workspace.update(
    "package.json",
    json({
      ...root,
      catalogs: {
        ...root.catalogs,
        testing: { "@playwright/test": "1.66.1", ...testing },
      },
      scripts: {
        ...root.scripts,
        [script]: `bun run --cwd ${dir} e2e`,
        e2e: current === undefined ? run : `${current} && ${run}`,
      },
    })
  );
});

const rpcServer = Effect.fn("Generator.rpcServer")(function* rpcServer(
  contracts: string
) {
  const workspace = yield* Workspace;

  const projects = yield* Effect.try({
    try: () => discoverWorkspaces(),
    catch: generatorError,
  });

  for (const { dir, kind } of projects) {
    if (kind !== "app" || !Schema.is(directory)(dir.slice("apps/".length))) {
      continue;
    }

    const pkg = yield* workspace.fromFile(
      `${dir}/package.json`,
      Schema.Struct({ rpcContracts: Schema.optional(Schema.String) })
    );

    if (pkg.rpcContracts === contracts) {
      return dir;
    }
  }

  return yield* failure(`No server for ${contracts}; run gen rpc-app first`);
});

const browserLib = ["ES2024", "DOM", "DOM.Iterable"];

export const web = Effect.fn("Generator.web")(function* web(input: string) {
  const workspace = yield* Workspace;
  const path = yield* Path.Path;
  const args = yield* Schema.decodeEffect(Schema.fromJsonString(Web))(input);
  const dir = `apps/${args.name}`;
  const rootDir = workspace.rootDir(dir);
  const e2e = args.e2e !== "false";
  const { scope, testingPackage } = yield* workspace.identity;
  const name = `${scope}/${args.name}`;
  yield* workspace.requireNew(dir);
  yield* workspace.requireNew(`packages/${args.name}`);

  let contractsDir = "";
  let contracts = "";

  if (args.contractsDir !== undefined && args.contractsDir !== "") {
    const source = yield* workspace.requireSourcePackage(args.contractsDir);
    yield* ensure(
      source.startsWith("packages/") &&
        !["packages/testing", "packages/infra"].includes(source),
      "Expected a contracts library"
    );
    contracts = yield* workspace.packageName(source);
    yield* ensure(
      /^@[a-z0-9._-]+\/[a-z0-9-]+$/u.test(contracts),
      "Expected scoped contracts package"
    );

    contractsDir = path.relative(dir, source).replaceAll("\\", "/");
  }

  const server = contracts ? yield* rpcServer(contracts) : "";

  const entry = server
    ? path.relative(dir, `${server}/src/main.ts`).replaceAll("\\", "/")
    : "";

  const values = {
    name: args.name,
    rootDir,
    testingPackage,
    contracts,
    contractsDir,
    e2eRoot: workspace.rootDir(`${dir}/e2e`),
    serverEntry: entry ? `../${entry}` : "server.ts",
    sessionField: contracts ? "session: Schema.NonEmptyString," : "",
  };

  yield* workspace.tree("web/base", dir, values);
  yield* workspace.add(
    `${dir}/src/transport.ts`,
    yield* workspace.template(
      contracts ? "web/rpc.ts" : "web/memory.ts",
      values
    )
  );

  for (const file of [
    "test/architecture.test.ts",
    "test/tsconfig.json",
    "vitest.config.ts",
  ]) {
    yield* workspace.add(
      `${dir}/${file}`,
      yield* workspace.template(`package/${file}`, values)
    );
  }

  if (e2e) {
    yield* playwright(args.name, dir);

    yield* workspace.add(
      `${dir}/e2e/${contracts ? "rpc.spec" : "server"}.ts`,
      yield* workspace.template(
        contracts ? "web/rpc.spec.ts" : "web/memory-server.ts",
        values
      )
    );

    yield* workspace.tree("web/e2e", `${dir}/e2e`, values);
  }

  const clean = `bun -e "import { rmSync } from 'node:fs'; rmSync('dist', { force: true, recursive: true, maxRetries: 5, retryDelay: 50 })"`;
  yield* workspace.add(
    `${dir}/package.json`,
    json({
      name,
      description: args.description,
      private: true,
      version: "0.0.0",
      type: "module",
      imports: {
        "#*": {
          types: "./src/*.ts",
          bun: "./src/*.ts",
          development: "./src/*.ts",
          default: "./dist/*.js",
        },
      },
      scripts: {
        clean,
        build: `${clean} && tsrs -b --force && bun run bundle.ts`,
        dev: "turbo watch build --filter=.",
        start: entry ? `RPC_PUBLIC_DIR=dist/public bun ${entry}` : undefined,
        typecheck: `tsrs --noEmit --tsBuildInfoFile .cache/typecheck.tsbuildinfo && tsrs -p tsconfig.test.json${e2e ? " && tsrs -p e2e" : ""}`,
        test: "strict-vitest",
        e2e: e2e
          ? "turbo run build --filter=. && tsrs -p e2e && playwright test --config e2e/playwright.config.ts"
          : undefined,
      },
      dependencies: contracts
        ? { effect: "catalog:effect", [contracts]: "workspace:*" }
        : { effect: "catalog:effect" },
      devDependencies: {
        "@effect/platform-bun": "catalog:effect",
        "@effect/vitest": "catalog:testing",
        "@playwright/test": e2e ? "catalog:testing" : undefined,
        [testingPackage]: "workspace:*",
        "@types/bun": "catalog:typescript",
        tsrs: "catalog:typescript",
        vitest: "catalog:testing",
      },
    })
  );

  const effectUiPlugin = [
    {
      name: "@effect/language-service",
      allowedExperimentalApis: ["effect/ui"],
    },
  ];

  yield* workspace.add(
    `${dir}/tsconfig.json`,
    json({
      extends: `${rootDir}/tsconfig.base.json`,
      compilerOptions: { lib: browserLib, plugins: effectUiPlugin },
      include: ["src"],
    })
  );
  yield* workspace.add(
    `${dir}/tsconfig.test.json`,
    json({
      extends: `${rootDir}/tsconfig.test.json`,
      compilerOptions: { lib: browserLib, plugins: effectUiPlugin },
      include: ["src", "test", "vitest.config.ts", "bundle.ts"],
    })
  );
  yield* workspace.add(
    `${dir}/turbo.json`,
    json({
      $schema: "https://turborepo.com/schema.json",
      extends: ["//"],
      tags: ["app"],
    })
  );
  yield* installTestingReference(
    "web-and-e2e",
    "| Mounted Effect UI logic, persisted-mutation E2E, responsive legibility | `Story`, `HtmlPlay`, `TestHtmlHost`, Playwright persisted-mutation & viewport checks | [Web and E2E](./references/web-and-e2e.md) |",
    { testingPackage }
  );
  yield* workspace.register(dir, name, true);
});
