import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Runtime,
  Schema,
} from "effect";
import { format } from "oxfmt";
import { SyntaxKind } from "tsrs/ast";
import { createScanner } from "tsrs/ast/scanner";

import options from "../../oxfmt.config.ts";
import { workspacePlan } from "../../tooling/src/commands/workspace-sync.ts";
import { discoverWorkspaces } from "../../tooling/src/workspace-discovery.ts";

export class WorkspaceError extends Schema.TaggedError<
  WorkspaceError,
  { readonly brand: unique symbol }
>()("WorkspaceError", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export const failure = (message: string) => WorkspaceError.make({ message });

const hasMessage = Schema.is(Schema.Struct({ message: Schema.String }));
const isString = Schema.is(Schema.String);
const encoder = new TextEncoder();

export const ensure = (condition: boolean, message: string) =>
  condition ? Effect.void : Effect.fail(failure(message));

export const generatorError = (cause: unknown) =>
  failure(hasMessage(cause) ? cause.message : String(cause));

export const testingFile = "packages/testing/package.json";

type ManifestValue =
  | Schema.Json
  | { readonly [key: string]: ManifestValue | undefined };

const encodePrettyJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Unknown, { space: 2 })
);

export const json = (value: ManifestValue) => encodePrettyJson(value);

const strings = Schema.Record(Schema.String, Schema.String);

export const PackageDependencies = Schema.Struct({
  dependencies: Schema.optional(strings),
  devDependencies: Schema.optional(strings),
  peerDependencies: Schema.optional(strings),
});

const manifest = Schema.Struct({
  ...PackageDependencies.fields,
  name: Schema.String,
  workspaces: Schema.Array(Schema.String),
  catalogs: Schema.Record(Schema.String, strings),
  scripts: strings,
  devDependencies: strings,
  patchedDependencies: Schema.optional(strings),
});

export const slug = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  Schema.isMaxLength(63)
);

// Also protect copies of the starter that haven't been initialized with Git.
const reservedDirectories = new Set([
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "playwright-report",
  "src",
  "support",
  "test",
  "test-results",
  "tests",
]);

export const directory = slug.check(
  Schema.makeFilter(
    (value) => !reservedDirectories.has(value) || `Reserved directory: ${value}`
  ),
  Schema.makeFilter(
    (value) =>
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/u.test(value) ||
      `Reserved Windows device name: ${value}`
  )
);

const isDirectory = Schema.is(directory);

const normalizePackageDir = (value: string) =>
  value.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");

export const packageTarget = Schema.String.check(
  Schema.makeFilter((value) => {
    const normalized = normalizePackageDir(value);
    const parts = normalized.split("/");

    const valid =
      isDirectory(normalized) ||
      (((parts.length === 2 &&
        (parts[0] === "apps" || parts[0] === "packages")) ||
        (parts.length === 3 && parts[0] === "packages")) &&
        parts.slice(1).every(isDirectory));

    return valid || `Invalid package directory: ${value}`;
  })
);

// Locate the actual property rather than matching comments or depending on whitespace.
export const insertFirst = (
  text: string,
  property: string,
  content: string,
  open: SyntaxKind
) => {
  const scanner = createScanner(true, undefined, text);

  while (scanner.scan() !== SyntaxKind.EndOfFile) {
    if (
      scanner.getTokenValue() === property &&
      scanner.scan() === SyntaxKind.ColonToken &&
      scanner.scan() === open
    ) {
      const offset = scanner.getTokenEnd();

      return Effect.succeed(
        `${text.slice(0, offset)}\n${content},\n${text.slice(offset)}`
      );
    }
  }

  return Effect.fail(failure(`Missing configuration property: ${property}`));
};

type PlannedFile<A> = readonly [file: string, content: A];

const make = Effect.gen(function* makeWorkspace() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const keyOf = (file: string) => path.resolve(file);
  const edits = new Map<string, PlannedFile<string>>();
  const additions = new Map<string, PlannedFile<string | Uint8Array>>();

  const readText = Effect.fn("Workspace.readText")(function* readText(
    file: string
  ) {
    return edits.get(keyOf(file))?.[1] ?? (yield* fs.readFileString(file));
  });

  const fromFile = Effect.fn("Workspace.fromFile")(function* fromFile<T>(
    file: string,
    schema: Schema.Schema<T>
  ) {
    const text = yield* readText(file);

    // Why: decoding a Struct would drop unrelated manifest keys.
    const value: unknown = yield* Effect.try({
      try: () => Bun.JSONC.parse(text),
      catch: generatorError,
    });

    if (!Schema.is(schema)(value)) {
      return yield* failure(`Invalid configuration: ${file}`);
    }

    return value;
  });

  const rootPackage = fromFile("package.json", manifest);

  const packageName = Effect.fn("Workspace.packageName")(function* packageName(
    dir: string
  ) {
    const pkg = yield* fromFile(
      `${dir}/package.json`,
      Schema.Struct({ name: Schema.NonEmptyString })
    );

    return pkg.name;
  });

  const identity = Effect.gen(function* identity() {
    const name = yield* packageName("packages/testing");

    if (!name.startsWith("@") || !name.endsWith("/testing")) {
      return yield* failure("Expected a scoped testing package");
    }

    return { testingPackage: name, scope: name.slice(0, -8) };
  }).pipe(Effect.withSpan("Workspace.identity"));

  const entryType = (target: string) =>
    fs.lstat(target).pipe(
      Effect.map((info) => info.type),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined)
    );

  const requireNew = Effect.fn("Workspace.requireNew")(function* requireNew(
    file: string
  ) {
    yield* ensure(
      (yield* entryType(file)) === undefined,
      `Already exists: ${file}`
    );
  });

  const requireSourcePackage = Effect.fn("Workspace.requireSourcePackage")(
    function* requireSourcePackage(
      input: string,
      { requireIndex = true }: { readonly requireIndex?: boolean } = {}
    ) {
      const packageDir = normalizePackageDir(input);

      const workspaces = yield* Effect.try({
        try: () => discoverWorkspaces(),
        catch: generatorError,
      });

      const candidates = workspaces.flatMap(({ dir, kind }) =>
        kind !== "tooling" &&
        (dir === packageDir ||
          (!packageDir.includes("/") && dir.endsWith(`/${packageDir}`)))
          ? [dir]
          : []
      );

      let dir: string | undefined;

      for (const candidate of candidates) {
        if ((yield* entryType(candidate)) === "Directory") {
          yield* ensure(
            dir === undefined,
            `Ambiguous package directory: ${packageDir} (specify ${candidates.join(" or ")})`
          );
          dir = candidate;
        }
      }

      if (
        dir === undefined ||
        (yield* entryType(`${dir}/src`)) !== "Directory"
      ) {
        return yield* failure(`Expected a source package: ${packageDir}`);
      }

      if (requireIndex) {
        yield* ensure(
          (yield* entryType(`${dir}/src/index.ts`)) === "File",
          `Expected a source package with src/index.ts: ${dir}`
        );
      }

      return dir;
    }
  );

  const template = Effect.fn("Workspace.template")(function* template(
    file: string,
    values: Readonly<Record<string, string>> = {}
  ) {
    const text = yield* readText(
      path.resolve("turbo/generators/templates", `${file}.hbs`)
    );

    let missing: string | undefined;

    const rendered = text.replaceAll(
      /\{\{(?<key>\w+)\}\}/gu,
      (_, key: string) => {
        const value = Object.hasOwn(values, key) ? values[key] : undefined;

        if (value === undefined) {
          missing ??= key;
        }

        return value ?? "";
      }
    );

    if (missing !== undefined) {
      return yield* failure(`Missing ${missing} in ${file}`);
    }

    return rendered;
  });

  const update = Effect.fn("Workspace.update")(function* update(
    file: string,
    text: string
  ) {
    yield* ensure(
      (yield* entryType(file)) === "File",
      `Expected a file: ${file}`
    );

    edits.set(keyOf(file), [file, text]);
  });

  const addExports = Effect.fn("Workspace.addExports")(function* addExports(
    dir: string,
    names: readonly string[],
    source: string
  ) {
    const index = `${dir}/src/index.ts`;
    const text = yield* readText(index);

    const existing = yield* Effect.try({
      try: () => new Bun.Transpiler({ loader: "ts" }).scan(text).exports,
      catch: generatorError,
    });

    const duplicate = names.find((name) => existing.includes(name));

    if (duplicate !== undefined) {
      return yield* failure(`Already exported by ${dir}: ${duplicate}`);
    }

    return yield* update(
      index,
      `${text}\nexport { ${names.join(", ")} } from "${source}";\n`
    );
  });

  const add = Effect.fn("Workspace.add")(function* add(
    file: string,
    content: string | Uint8Array
  ) {
    yield* requireNew(file);

    const key = keyOf(file);

    yield* ensure(!additions.has(key), `Duplicate output: ${file}`);
    additions.set(key, [file, content]);
  });

  const tree = Effect.fn("Workspace.tree")(function* tree(
    folder: string,
    destination: string,
    values: Readonly<Record<string, string>>
  ) {
    const root = path.resolve("turbo/generators/templates", folder);
    const files = yield* fs.readDirectory(root, { recursive: true });

    for (const file of files) {
      if (file.endsWith(".hbs")) {
        const relative = file.slice(0, -4).replaceAll("\\", "/");
        yield* add(
          path.join(destination, relative).replaceAll("\\", "/"),
          yield* template(`${folder}/${relative}`, values)
        );
      }
    }
  });

  const register = Effect.fn("Workspace.register")(function* register(
    dir: string,
    name: string,
    hasBuild: boolean
  ) {
    yield* add(`${dir}/bunfig.toml`, "env = false\n");

    const { workspaces } = yield* rootPackage;

    const changes = yield* workspacePlan(
      {
        name,
        dir,
        hasBuild,
        hasProject: true,
      },
      workspaces
    ).pipe(Effect.mapError(generatorError));

    for (const { file, text } of changes) {
      yield* update(file, text);
    }
  });

  const rootDir = (dir: string) =>
    path.relative(dir, ".").replaceAll("\\", "/");

  const clearPlan = Effect.sync(() => {
    edits.clear();
    additions.clear();
  });

  const runPlan = Effect.fn("Workspace.runPlan")(function* runPlan<E, R>(
    plan: Effect.Effect<void, E, R>
  ) {
    yield* Effect.addFinalizer(() => clearPlan);
    yield* plan;

    const outputs = yield* Effect.forEach(
      [...additions.values(), ...edits.values()],
      ([file, text]) =>
        Effect.gen(function* formatOutput() {
          if (
            !isString(text) ||
            /\.(?:schema|toml|patch)$/u.test(file) ||
            path.basename(file) === ".gitignore"
          ) {
            return [file, text] as const;
          }

          const result = yield* Effect.tryPromise({
            try: format.bind(undefined, file, text, options),
            catch: generatorError,
          });

          if (result.errors.length > 0) {
            return yield* failure(
              `Cannot format ${file}: ${encodePrettyJson(result.errors)}`
            );
          }

          return [file, result.code] as const;
        }),
      { concurrency: 8 }
    );

    for (const [file, content] of outputs) {
      const bytes = isString(content) ? encoder.encode(content) : content;

      if (edits.has(keyOf(file))) {
        yield* fs.writeFile(file, bytes);
      } else {
        const parent = path.dirname(file);

        if (parent !== ".") {
          yield* fs.makeDirectory(parent, { recursive: true });
        }

        yield* Effect.acquireRelease(
          fs.writeFile(file, bytes, { flag: "wx" }),
          (_, exit) =>
            Exit.isFailure(exit)
              ? fs.remove(file, { force: true }).pipe(Effect.ignore)
              : Effect.void
        );
      }
    }

    return `Wrote ${outputs.length} files`;
  }, Effect.scoped);

  return {
    fromFile,
    readBytes: fs.readFile,
    readText,
    rootPackage,
    identity,
    requireNew,
    entryType,
    requireSourcePackage,
    packageName,
    addExports,
    template,
    update,
    add,
    tree,
    register,
    rootDir,
    runPlan,
  };
});

export class Workspace extends Context.Service<
  Workspace,
  Effect.Success<typeof make>
>()("effect-starter/turbo/generators/workspace") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}

export const installTestingReference = Effect.fn(
  "Generator.installTestingReference"
)(function* installTestingReference(
  name: "oracles-and-mutation" | "web-and-e2e",
  routerRow: string,
  values?: Readonly<Record<string, string>>
) {
  const fs = yield* FileSystem.FileSystem;
  const workspace = yield* Workspace;
  const reference = `.agents/skills/testing/references/${name}.md`;

  if (!(yield* fs.exists(reference))) {
    yield* workspace.add(
      reference,
      yield* workspace.template(`testing/${name}.md`, values)
    );
  }

  const skill = ".agents/skills/testing/SKILL.md";

  if (yield* fs.exists(skill)) {
    const current = yield* workspace.readText(skill);

    if (!current.includes(`./references/${name}.md`)) {
      const marker = "\nSee the [shared harness]";

      const updated = current.includes(marker)
        ? current.replace(marker, `${routerRow}\n${marker}`)
        : `${current.trimEnd()}\n${routerRow}\n`;

      yield* workspace.update(skill, updated);
    }
  }
});
