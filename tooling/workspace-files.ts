import { existsSync, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { Effect, Path, Redacted, Schema } from "effect";

const loader = createRequire(import.meta.url);

export const pluginPath = (specifier: string): string =>
  loader.resolve(specifier);

export const workspaceRoot: string = path.resolve(import.meta.dirname, "..");

export class ModuleImportError extends Schema.TaggedError<
  ModuleImportError,
  { readonly brand: unique symbol }
>()("ModuleImportError", {
  specifier: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

export const loadWorkspaceModule = Effect.fn("Tooling.loadWorkspaceModule")(
  function* loadWorkspaceModule<
    S extends Schema.Top & { readonly DecodingServices: never },
  >(file: string, schema: S) {
    const paths = yield* Path.Path;
    const { href } = yield* paths.toFileUrl(file);

    const loaded = yield* Effect.tryPromise({
      try: async () => {
        const loadedModule: unknown = await import(href);

        return loadedModule;
      },
      catch: (cause) =>
        ModuleImportError.make({
          specifier: href,
          cause: Redacted.make(cause),
        }),
    });

    return yield* Schema.decodeUnknownEffect(schema)(loaded);
  }
);

// Why: Oxlint and Vitest evaluate their configuration synchronously, including under Node.
export const workspaceFiles = (root: string) => ({
  read: (file: string) => readFileSync(path.join(root, file), "utf-8"),
  exists: (file: string) => existsSync(path.join(root, file)),
  manifests: (patterns: readonly string[]) =>
    globSync(
      patterns.map((pattern) => `${pattern}/package.json`),
      { cwd: root }
    )
      .map((file) => file.replaceAll("\\", "/"))
      .toSorted(),
});
