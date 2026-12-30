import {
  Console,
  Effect,
  FileSystem,
  Path,
  Runtime,
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";

export class TemplateCheckFailed extends Schema.TaggedError<
  TemplateCheckFailed,
  { readonly brand: unique symbol }
>()("TemplateCheckFailed", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const templateVariables = new Map([
  ["appSlug", "example-app"],
  ["breakThreshold", "90"],
  ["clientServiceKey", "@starter/sample/Client"],
  ["contracts", "@starter/api-contracts"],
  ["contractsDir", "packages/api-contracts"],
  ["contractsPackage", "@starter/api-contracts"],
  ["domain", "example.com"],
  ["e2eRoot", "apps/desk/e2e"],
  ["entity", "Invoice"],
  ["envPrefix", "EXAMPLE"],
  ["environment", ""],
  ["name", "sample"],
  ["packageName", "@starter/sample"],
  ["profile", "default"],
  ["rootDir", "packages/sample"],
  ["serverEntry", "./memory-server.ts"],
  ["sessionField", "session: Schema.String,"],
  ["testingPackage", "@starter/testing"],
]);

const renderTemplate = (source: string) =>
  source.replaceAll(
    /\{\{\s*(?<key>[A-Za-z0-9_]+)\s*\}\}/gu,
    (match: string, key: string) => templateVariables.get(key) ?? match
  );

const mapTemplateTarget = (targetRel: string): string => {
  if (targetRel === "slice/src/barrel.ts") {
    return "slice/src/sample/sample.ts";
  }

  if (targetRel.startsWith("slice/src/")) {
    return `slice/src/sample/${targetRel.slice("slice/src/".length)}`;
  }

  if (targetRel === "web/memory.ts") {
    return "web/base/src/transport.ts";
  }

  if (targetRel === "web/rpc.ts") {
    return "web/base/src/transport-rpc.ts";
  }

  if (targetRel === "web/rpc.spec.ts") {
    return "web/e2e/rpc.spec.ts";
  }

  if (targetRel.startsWith("oracles/root/tooling/")) {
    return targetRel.slice("oracles/root/".length);
  }

  if (targetRel.startsWith("mutation/tooling/")) {
    return targetRel.slice("mutation/".length);
  }

  if (targetRel === "mutation/stryker.config.ts") {
    return "stryker.config.ts";
  }

  return targetRel;
};

const oxlintConfigSource = Effect.fn("Templates.oxlintConfig")(
  function* oxlintConfigSource(
    configImport: string,
    root: string,
    allowedFacades: readonly string[]
  ) {
    const encodedImport = yield* encodeJson(configImport);
    const encodedRoot = yield* encodeJson(root);
    const encodedFacades = yield* encodeJson([...allowedFacades]);

    return `import config from ${encodedImport};

const repoRoot = ${encodedRoot};
const templateFacades = ${encodedFacades};
const facadeRule = config.rules?.["strict/no-incidental-facade"];
const existingFacades =
  Array.isArray(facadeRule) &&
  typeof facadeRule[1] === "object" &&
  facadeRule[1] !== null &&
  "allowedFacades" in facadeRule[1] &&
  Array.isArray(facadeRule[1].allowedFacades)
    ? facadeRule[1].allowedFacades
    : [];

export default {
  ...config,
  options: {
    ...config.options,
    typeAware: false,
  },
  ignorePatterns: (config.ignorePatterns ?? []).filter(
    (pattern) =>
      pattern !== "**/.cache" &&
      pattern !== "**/.cache/**" &&
      pattern !== "turbo/generators/templates/**"
  ),
  jsPlugins: (config.jsPlugins ?? []).map((plugin) =>
    typeof plugin === "string" && plugin.startsWith("./")
      ? repoRoot + "/" + plugin.slice(2)
      : plugin
  ),
  rules: {
    ...config.rules,
    "strict/no-incidental-facade": [
      "error",
      { allowedFacades: [...existingFacades, ...templateFacades] },
    ],
  },
};
`;
  }
);

const optionalStubs = `declare module "alchemy" {
  import type { Context, Effect, Layer } from "effect";
  export const Stack: <A, E, R, P>(
    name: string,
    options: { readonly providers: Layer.Layer<P, never, never>; readonly state: unknown },
    body: Effect.Effect<A, E, R>
  ) => Effect.Effect<{
    readonly output: A;
    readonly resources: Record<string, unknown>;
    readonly services: Context.Context<P>;
  }, E, Exclude<R, P>>;
  export const Scope: unknown;
}
declare module "alchemy/Stage" {
  import type { Context } from "effect";
  export class Stage extends Context.Service<Stage, string>()("alchemy/Stage") {}
}
declare module "alchemy/State" {
  export const localState: () => unknown;
}
declare module "alchemy/Alchemist" {
  import type { Layer } from "effect";
  export const layer: () => Layer.Layer<never>;
}
declare module "alchemy/Auth" {
  import type { Context, Effect, Layer } from "effect";
  export interface ProfileStoreShape {
    readonly createProfile: (name: string) => Effect.Effect<void>;
    readonly setProviderConfig: (
      profile: string,
      provider: string,
      config: Record<string, unknown>
    ) => Effect.Effect<void>;
    readonly current: Effect.Effect<{ readonly name: string }>;
  }
  export class ProfileStore extends Context.Service<ProfileStore, ProfileStoreShape>()(
    "alchemy/Auth/ProfileStore"
  ) {}
  export const ProfileStoreLive: Layer.Layer<ProfileStore>;
}
declare module "@alchemy.run/cloudflare" {
  import type { Context, Effect, Layer } from "effect";
  export class CloudflareEnvironment extends Context.Service<
    CloudflareEnvironment,
    Effect.Effect<{ readonly accountId: string }>
  >()("@alchemy.run/cloudflare/CloudflareEnvironment") {}
  export const providers: () => Layer.Layer<CloudflareEnvironment>;
  export const Worker: (
    id: string,
    props: Record<string, unknown>
  ) => Effect.Effect<unknown>;
  export const Access: {
    readonly Application: (
      id: string,
      props: Record<string, unknown>
    ) => Effect.Effect<{ readonly domain: string }>;
  };
  export const R2Bucket: unknown;
  export const D1Database: unknown;
  export const DurableObjectNamespace: unknown;
}
declare module "@distilled.cloud/cloudflare/zones" {
  import type { Effect } from "effect";
  export const listZones: (params: Record<string, unknown>) => Effect.Effect<{
    readonly result?: readonly { readonly account: { readonly id: string } }[];
  }>;
}
declare module "@distilled.cloud/cloudflare/workers" {
  import type { Effect } from "effect";
  export const listDomains: (params: Record<string, unknown>) => Effect.Effect<{
    readonly result?: unknown;
  }>;
}
declare module "@playwright/test" {
  export interface Locator {
    readonly click: () => Promise<void>;
    readonly fill: (value: string) => Promise<void>;
    readonly focus: () => Promise<void>;
    readonly filter: (options: Record<string, unknown>) => Locator;
    readonly first: () => Locator;
    readonly last: () => Locator;
    readonly nth: (index: number) => Locator;
    readonly count: () => Promise<number>;
    readonly textContent: () => Promise<string | null>;
    readonly innerText: () => Promise<string>;
    readonly allInnerTexts: () => Promise<string[]>;
    readonly all: () => Promise<Locator[]>;
    readonly boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
    readonly evaluate: <R>(fn: (el: Element) => R) => Promise<R>;
    readonly evaluateAll: <R>(fn: (els: Element[]) => R) => Promise<R>;
    readonly getByRole: (role: string, options?: Record<string, unknown>) => Locator;
    readonly getByLabel: (text: string | RegExp) => Locator;
    readonly getByText: (text: string | RegExp) => Locator;
    readonly locator: (selector: string) => Locator;
    readonly isVisible: () => Promise<boolean>;
    readonly waitFor: (options?: Record<string, unknown>) => Promise<void>;
  }
  export interface Route {
    readonly request: () => { readonly url: () => string };
    readonly abort: (errorCode?: string) => Promise<void>;
    readonly fulfill: (options: Record<string, unknown>) => Promise<void>;
    readonly continue: (options?: Record<string, unknown>) => Promise<void>;
  }
  export interface APIResponse {
    readonly ok: () => boolean;
    readonly status: () => number;
    readonly headers: () => Record<string, string>;
    readonly text: () => Promise<string>;
    readonly json: () => Promise<unknown>;
  }
  export interface APIRequestContext {
    readonly get: (url: string, options?: Record<string, unknown>) => Promise<APIResponse>;
    readonly post: (url: string, options?: Record<string, unknown>) => Promise<APIResponse>;
  }
  export interface ConsoleMessage {
    readonly type: () => string;
    readonly text: () => string;
  }
  export interface BrowserContext {
    readonly route: (
      url: string | RegExp,
      handler: (route: Route) => Promise<void> | void,
      options?: Record<string, unknown>
    ) => Promise<void>;
  }
  export interface Page {
    readonly context: () => BrowserContext;
    readonly goto: (url: string, options?: Record<string, unknown>) => Promise<unknown>;
    readonly reload: () => Promise<unknown>;
    readonly setViewportSize: (size: { width: number; height: number }) => Promise<void>;
    readonly getByRole: (role: string, options?: Record<string, unknown>) => Locator;
    readonly getByLabel: (text: string | RegExp) => Locator;
    readonly getByText: (text: string | RegExp) => Locator;
    readonly locator: (selector: string) => Locator;
    readonly route: (
      url: string | RegExp,
      handler: (route: Route) => Promise<void> | void,
      options?: Record<string, unknown>
    ) => Promise<void>;
    readonly evaluate: <R, A = undefined>(fn: (arg: A) => R, arg?: A) => Promise<R>;
    readonly keyboard: { readonly press: (key: string) => Promise<void> };
    readonly on: {
      (event: "pageerror", listener: (error: Error) => void): void;
      (event: "console", listener: (message: ConsoleMessage) => void): void;
      (event: string, listener: (...args: readonly never[]) => void): void;
    };
    readonly off: (event: string, listener: (...args: readonly never[]) => void) => void;
  }
  export interface Expectations {
    readonly toBe: (expected: unknown) => void;
    readonly toEqual: (expected: unknown) => void;
    readonly toContain: (expected: unknown) => void;
    readonly toBeDefined: () => void;
    readonly toBeUndefined: () => void;
    readonly toBeGreaterThan: (n: number) => void;
    readonly toBeGreaterThanOrEqual: (n: number) => void;
    readonly toBeLessThan: (n: number) => void;
    readonly toBeLessThanOrEqual: (n: number) => void;
    readonly toMatch: (pattern: string | RegExp) => void;
    readonly toBeVisible: () => Promise<void>;
    readonly toBeHidden: () => Promise<void>;
    readonly toBeFocused: () => Promise<void>;
    readonly toBeDisabled: () => Promise<void>;
    readonly toBeEnabled: () => Promise<void>;
    readonly toHaveText: (text: string | RegExp) => Promise<void>;
    readonly toContainText: (text: string | RegExp) => Promise<void>;
    readonly toHaveValue: (value: string | RegExp) => Promise<void>;
    readonly toHaveCount: (count: number) => Promise<void>;
    readonly toHaveAttribute: (name: string, value: string | RegExp) => Promise<void>;
    readonly not: Expectations;
  }
  export interface ExpectFn {
    (value: unknown, message?: string): Expectations;
    readonly poll: (fn: () => Promise<unknown> | unknown) => Expectations;
  }
  export const expect: ExpectFn;
  type FixtureFn<V, Args> = (args: Args, use: (value: V) => Promise<void>) => Promise<void>;
  export interface TestType<T extends Record<string, unknown>> {
    (title: string, fn: (fixtures: T) => Promise<void> | void): void;
    readonly describe: (title: string, fn: () => void) => void;
    readonly extend: <U extends Record<string, unknown>>(
      fixtures: { [K in keyof (T & U)]?: FixtureFn<(T & U)[K], T & U> }
    ) => TestType<T & U>;
  }
  export const test: TestType<{
    readonly page: Page;
    readonly request: APIRequestContext;
    readonly browserName: string;
  }>;
  export const defineConfig: (config: Record<string, unknown>) => Record<string, unknown>;
}
declare module "@systemfsoftware/stryker-js/config" {
  export type PartialStrykerOptions = Record<string, unknown>;
  export const defineConfig: (
    factory: (context: { readonly isCi: boolean }) => PartialStrykerOptions
  ) => PartialStrykerOptions;
}
declare module "@tanstack/oracles" {
  export const oracleProperty: unknown;
}
declare module "@effect/sql-sqlite-bun" {
  import type { Effect, Layer, Scope } from "effect";
  import type { Reactivity } from "effect/reactivity";
  import type { SqlClient, SqlError } from "effect/sql";
  export const make: (
    options: Record<string, unknown>
  ) => Effect.Effect<
    SqlClient.SqlClient,
    SqlError.SqlError,
    Reactivity.Reactivity | Scope.Scope
  >;
  export const layer: (
    options: Record<string, unknown>
  ) => Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>;
  export const SqliteClient: { readonly make: typeof make; readonly layer: typeof layer };
}
declare module "@effect/sql-sqlite-node" {
  export * from "@effect/sql-sqlite-bun";
}
declare module "server-only" {}
declare module "varlock" {
  export const ENV: Record<string, string | undefined>;
}
`;

export const checkTemplates = Effect.fn("Tooling.checkTemplates")(
  function* checkTemplates(groups: readonly string[]) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(".");
    const templatesRoot = path.join(root, "turbo/generators/templates");

    if (!(yield* fs.exists(templatesRoot))) {
      return yield* TemplateCheckFailed.make({
        message: `Templates directory not found: ${templatesRoot}`,
      });
    }

    const allFiles = yield* fs.glob("**/*.{ts,tsx,mts}.hbs", {
      root: templatesRoot,
    });

    const selected =
      groups.length === 0
        ? allFiles
        : allFiles.filter((file) => {
            const top = file.replaceAll("\\", "/").split("/")[0] ?? "";

            return groups.includes(top);
          });

    if (selected.length === 0) {
      return yield* TemplateCheckFailed.make({
        message: "No TypeScript template files matched.",
      });
    }

    const cacheRoot = path.join(root, ".cache/template-check");
    yield* fs.makeDirectory(cacheRoot, { recursive: true });

    const runDir = yield* fs.makeTempDirectoryScoped({
      directory: cacheRoot,
      prefix: "run-",
    });

    const packageRoots = new Set<string>();
    let needsToolingRuntime = false;

    const renderedPaths = yield* Effect.forEach(
      selected,
      (relativeHbs) =>
        Effect.gen(function* renderOne() {
          const normalized = relativeHbs.replaceAll("\\", "/");
          const rawRel = normalized.slice(0, -".hbs".length);
          const targetRel = mapTemplateTarget(rawRel);

          if (
            targetRel.startsWith("tooling/") ||
            targetRel === "stryker.config.ts"
          ) {
            needsToolingRuntime = true;
          }

          const source = yield* fs
            .stream(path.join(templatesRoot, normalized))
            .pipe(Stream.decodeText(), Stream.mkString);

          const outFile = path.join(runDir, targetRel);
          yield* fs.makeDirectory(path.dirname(outFile), { recursive: true });
          yield* fs.writeFileString(outFile, renderTemplate(source));

          const srcMarker = targetRel.indexOf("/src/");

          if (srcMarker !== -1) {
            packageRoots.add(path.join(runDir, targetRel.slice(0, srcMarker)));
          }

          return outFile;
        }),
      { concurrency: 8 }
    );

    if (needsToolingRuntime) {
      yield* fs.copy(
        path.join(root, "tooling/src"),
        path.join(runDir, "tooling/src")
      );
      yield* fs.copyFile(
        path.join(root, "tooling/workspace-files.ts"),
        path.join(runDir, "tooling/workspace-files.ts")
      );
      yield* fs.copyFile(
        path.join(root, "tooling/package.json"),
        path.join(runDir, "tooling/package.json")
      );
    }

    yield* Effect.forEach(
      [...packageRoots],
      (pkgDir) =>
        Effect.gen(function* writePackageManifest() {
          const pkgName = path.basename(pkgDir);

          const imports: Record<string, string> =
            pkgName === "sqlite"
              ? { "#sqlite": "./sqlite-stub.ts", "#*": "./src/*.ts" }
              : { "#*": "./src/*.ts" };

          if (pkgName === "sqlite") {
            yield* fs.writeFileString(
              path.join(pkgDir, "sqlite-stub.ts"),
              'export { layer, make } from "@effect/sql-sqlite-bun";\n'
            );
          }

          yield* fs.writeFileString(
            path.join(pkgDir, "package.json"),
            yield* encodeJson({
              name: `@starter/${pkgName}`,
              private: true,
              type: "module",
              imports,
            })
          );
        }),
      { concurrency: 8, discard: true }
    );

    const stubsFile = path.join(runDir, "optional-stubs.d.ts");
    yield* fs.writeFileString(stubsFile, optionalStubs);

    const testingSupport = path
      .relative(runDir, path.join(root, "packages/testing/support"))
      .replaceAll("\\", "/");

    const tsconfigFile = path.join(runDir, "tsconfig.json");

    yield* fs.writeFileString(
      tsconfigFile,
      yield* encodeJson({
        extends: path.join(root, "tsconfig.base.json"),
        compilerOptions: {
          composite: false,
          incremental: false,
          noEmit: true,
          rootDir: root,
          lib: ["ES2024", "DOM", "DOM.Iterable"],
          jsx: "preserve",
          types: ["bun"],
          allowImportingTsExtensions: true,
          rewriteRelativeImportExtensions: false,
          paths: {
            "@starter/testing": [`./${testingSupport}/index.ts`],
            "@starter/testing/*": [`./${testingSupport}/*.ts`],
            "@starter/api-contracts": ["./rpc-app/contracts/src/index.ts"],
          },
          plugins: [
            {
              name: "@effect/language-service",
              allowedExperimentalApis: ["effect/ui"],
              diagnosticSeverity: {
                deterministicKeys: "off",
              },
            },
          ],
        },
        files: [
          "optional-stubs.d.ts",
          ...renderedPaths.map((file) =>
            path.relative(runDir, file).replaceAll("\\", "/")
          ),
        ],
        include: [],
      })
    );

    const oxlintConfig = path.join(runDir, "oxlint.config.ts");

    const configImport = path
      .relative(runDir, path.join(root, "oxlint.config.ts"))
      .replaceAll("\\", "/");

    const relativeRendered = renderedPaths.map((file) =>
      path.relative(root, file).replaceAll("\\", "/")
    );

    const templateFacades = relativeRendered.filter((file) =>
      file.endsWith("/src/index.ts")
    );

    yield* fs.writeFileString(
      oxlintConfig,
      yield* oxlintConfigSource(
        configImport,
        root.replaceAll("\\", "/"),
        templateFacades
      )
    );

    const lintResult = yield* childOutput(
      ChildProcess.make(
        process.execPath,
        [
          "run",
          "oxlint",
          "--config",
          path.relative(root, oxlintConfig).replaceAll("\\", "/"),
          "--no-ignore",
          "--max-warnings=0",
          ...relativeRendered,
        ],
        { cwd: root, stdin: "ignore" }
      )
    );

    if (lintResult.code !== 0) {
      return yield* TemplateCheckFailed.make({
        message: `Template oxlint check failed:\n${lintResult.stdout}${lintResult.stderr}`,
      });
    }

    const tsResult = yield* childOutput(
      ChildProcess.make(
        process.execPath,
        ["run", "tsrs", "--noEmit", "-p", tsconfigFile],
        { cwd: root, stdin: "ignore" }
      )
    );

    if (tsResult.code !== 0) {
      return yield* TemplateCheckFailed.make({
        message: `Template tsrs check failed:\n${tsResult.stdout}${tsResult.stderr}`,
      });
    }

    return yield* Console.log(
      `check-templates: ${renderedPaths.length} template(s) passed oxlint and tsrs.`
    );
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.tapErrorTag("TemplateCheckFailed", (failure) =>
        Console.error(failure.message)
      )
    )
);
