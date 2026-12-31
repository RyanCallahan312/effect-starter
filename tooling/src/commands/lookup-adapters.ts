import { Effect, FileSystem, Path, Schema } from "effect";

import { workspacePatterns } from "#workspace-discovery";

const hasTypes = Schema.is(Schema.Struct({ types: Schema.String }));
const isString = Schema.is(Schema.String);

const dependencies = Schema.optional(
  Schema.Record(Schema.String, Schema.String)
);

const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      dependencies,
      devDependencies: dependencies,
      optionalDependencies: dependencies,
      peerDependencies: dependencies,
      exports: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    })
  )
);

const manifestAt = Effect.fn("LookupApi.manifestAt")(function* manifestAt(
  dir: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* decodeManifest(
    yield* fs.readFileString(path.join(dir, "package.json"))
  );
});

const declaredAdapters = Effect.fn("LookupApi.declaredAdapters")(
  function* declaredAdapters(
    root: string,
    requested: ReadonlySet<string>,
    short: boolean
  ) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const patterns = yield* Effect.try({
      try: () => workspacePatterns(root),
      catch: () => "Invalid workspace patterns",
    });

    const files = yield* Effect.forEach(
      patterns,
      (pattern) => fs.glob(`${pattern}/package.json`, { root }),
      { concurrency: 4 }
    );

    const manifests = new Set(["package.json", ...files.flat()]);

    const refs = yield* Effect.forEach(
      manifests,
      (file) =>
        Effect.gen(function* declarations() {
          const dir = path.dirname(path.join(root, file));
          const manifest = yield* manifestAt(dir);

          return Object.keys({
            ...manifest.dependencies,
            ...manifest.devDependencies,
            ...manifest.optionalDependencies,
            ...manifest.peerDependencies,
          })
            .filter(
              (pkg) =>
                /^@effect\/[a-z0-9-]+$/u.test(pkg) &&
                (short || requested.has(pkg))
            )
            .map((pkg) => ({ pkg, dir }));
        }).pipe(Effect.orElseSucceed(() => [])),
      { concurrency: 8 }
    );

    return refs.flat();
  }
);

// Invariant: use only the link visible to the declaring package, never the isolated store.
const installedAt = Effect.fn("LookupApi.installedAt")(function* installedAt(
  root: string,
  dir: string,
  pkg: string
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const local = path.join(dir, "node_modules", pkg);

  return yield* fs.realPath(
    (yield* fs.exists(local)) ? local : path.join(root, "node_modules", pkg)
  );
});

// Compat: Effect publishes ./dist/*.js with adjacent declarations and more specific null exclusions.
const exposed = (
  exports: Readonly<Record<string, Schema.Json>>,
  file: string
) => {
  const name = file.slice(0, -".d.ts".length);
  const key = name === "index" ? "." : `./${name}`;

  const [pattern] = Object.keys(exports)
    .filter((item) => {
      const [prefix, suffix] = item.split("*");

      return (
        prefix !== undefined &&
        suffix !== undefined &&
        key.startsWith(prefix) &&
        key.endsWith(suffix)
      );
    })
    .toSorted((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);

  const route = Object.hasOwn(exports, key) ? key : pattern;

  if (route === undefined) {
    return false;
  }

  const target = exports[route];

  const value = hasTypes(target) ? target.types : target;

  if (!isString(value)) {
    return false;
  }

  const star = route.indexOf("*");

  const resolved =
    star === -1
      ? value
      : value.replace(
          "*",
          key.slice(star, key.length - route.length + star + 1)
        );

  return resolved === `./dist/${name}.js` || resolved === `./dist/${file}`;
};

const adapterFiles = Effect.fn("LookupApi.adapterFiles")(function* adapterFiles(
  pkg: string,
  packageRoot: string,
  explicit: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* manifestAt(packageRoot);
  const routes = manifest.exports;

  if (manifest.name !== pkg || !routes) {
    return [];
  }

  const root = path.join(packageRoot, "dist");
  const files = yield* fs.glob(explicit ? "**/*.d.ts" : "*.d.ts", { root });

  return files
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) => !file.split("/").includes("internal") && exposed(routes, file)
    )
    .map((file) => ({ file, pkg, root, packageRoot }));
});

export const discoverAdapters = Effect.fn("LookupApi.discoverAdapters")(
  function* discoverAdapters(root: string, filters: readonly string[]) {
    const requested = new Set(
      filters.map((filter) => filter.split("/").slice(0, 2).join("/"))
    );

    const refs = yield* declaredAdapters(
      root,
      requested,
      filters.some((filter) => !filter.startsWith("@"))
    );

    const installs = yield* Effect.forEach(
      refs,
      ({ dir, pkg }) =>
        installedAt(root, dir, pkg).pipe(
          Effect.map((location) => [{ pkg, location }]),
          Effect.orElseSucceed(() => [])
        ),
      { concurrency: 8 }
    );

    const roots = new Map<string, Set<string>>();

    for (const { pkg, location } of installs.flat()) {
      const locations = roots.get(pkg) ?? new Set<string>();
      locations.add(location);
      roots.set(pkg, locations);
    }

    // Safety: distinct physical installs cannot be distinguished by the public package specifier.
    const files = yield* Effect.forEach(
      roots,
      ([pkg, locations]) => {
        const [location] = locations;

        return locations.size === 1 && location !== undefined
          ? adapterFiles(pkg, location, requested.has(pkg)).pipe(
              Effect.orElseSucceed(() => [])
            )
          : Effect.succeed([]);
      },
      { concurrency: 4 }
    );

    return files.flat();
  },
  Effect.orElseSucceed(() => [])
);
