import { BunPath, BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PathFilter,
  Redacted,
  Schema,
} from "effect";

import {
  publishArguments,
  qualifyPackedPackage,
  tagArguments,
  verifyCleanGitTree,
} from "../src/commands/release.ts";
import { NodeRuntime } from "../src/runtime/node-runtime.ts";
import { discoverWorkspaces } from "../src/workspace-discovery.ts";
import type { Manifest } from "./helpers.ts";
import {
  decodeManifest,
  encodeJson,
  parseToml,
  repoRoot,
  runChecked,
  writeFile,
  writeManifest,
} from "./helpers.ts";

class ModuleImportError extends Schema.TaggedError<
  ModuleImportError,
  { readonly brand: unique symbol }
>()("ModuleImportError", {
  specifier: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

class ModuleResolveError extends Schema.TaggedError<
  ModuleResolveError,
  { readonly brand: unique symbol }
>()("ModuleResolveError", {
  specifier: Schema.String,
  from: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

class ImportScanError extends Schema.TaggedError<
  ImportScanError,
  { readonly brand: unique symbol }
>()("ImportScanError", {
  file: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

const importModule = Effect.fn("PackageContract.importModule")(
  function* importModule<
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
        new ModuleImportError({
          specifier: href,
          cause: Redacted.make(cause),
        }),
    });

    return yield* Schema.decodeUnknownEffect(schema)(loaded);
  }
);

const resolveModule = Effect.fn("PackageContract.resolveModule")(
  function* resolveModule(specifier: string, from: string) {
    return yield* Effect.try({
      try: () => Bun.resolveSync(specifier, from),
      catch: (cause) =>
        new ModuleResolveError({
          specifier,
          from,
          cause: Redacted.make(cause),
        }),
    });
  }
);

const packageTags = new Map([
  ["packages/infra", "infra"],
  ["packages/testing", "testing"],
]);

const runtimeDependencies = (manifest: Manifest) =>
  Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  });

const decodeReferences = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      references: Schema.Array(Schema.Struct({ path: Schema.String })),
    })
  )
);

const IgnoreConfig = Schema.Struct({
  ignorePatterns: Schema.Array(Schema.String),
});

const LintConfigSchema = Schema.Struct({
  default: Schema.Struct({
    ...IgnoreConfig.fields,
    rules: Schema.Struct({
      "strict/no-incidental-facade": Schema.Tuple([
        Schema.Literal("error"),
        Schema.Struct({ allowedFacades: Schema.Array(Schema.String) }),
      ]),
    }),
    overrides: Schema.Array(
      Schema.Struct({
        files: Schema.Array(Schema.String),
        excludeFiles: Schema.optional(Schema.Array(Schema.String)),
        rules: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      })
    ),
  }),
});

const matches = (file: string, patterns: readonly string[]) =>
  patterns.some(
    (pattern) => !PathFilter.excludes(PathFilter.select(pattern), file)
  );

const effectiveRule = (
  config: typeof LintConfigSchema.Type.default,
  file: string,
  rule: string
) =>
  config.overrides.findLast(
    ({ files, excludeFiles, rules }) =>
      rules?.[rule] !== undefined &&
      matches(file, files) &&
      !matches(file, excludeFiles ?? [])
  )?.rules?.[rule];

const VitestSetupSchema = Schema.Struct({
  default: Schema.Struct({
    envDir: Schema.Literal(false),
    test: Schema.Struct({ setupFiles: Schema.Array(Schema.String) }),
  }),
});

const OracleConfigSchema = Schema.Struct({
  default: Schema.Struct({ envDir: Schema.Literal(false) }),
});

const decodeBunfigEnv = Schema.decodeUnknownEffect(
  Schema.Struct({ env: Schema.Literal(false) })
);

const decodeTurboTags = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ tags: Schema.Array(Schema.String) }))
);

const decodeVersion = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
);

const loadWorkspacePackages = Effect.fn(
  "PackageContract.loadWorkspacePackages"
)(function* loadWorkspacePackages() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const root = yield* repoRoot();
  const testingRoot = paths.join(root, "packages", "testing");

  const files = discoverWorkspaces(root).flatMap(({ kind, dir }) =>
    kind === "tooling" ? [] : [`${dir}/package.json`]
  );

  const packages = yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* readEntry() {
        const manifestFile = paths.join(root, file);
        const pkgRoot = paths.dirname(manifestFile);

        return {
          root: pkgRoot,
          manifestFile,
          workspace: paths.dirname(file).replaceAll("\\", "/"),
          dirName: paths.basename(pkgRoot),
          manifest: yield* decodeManifest(
            yield* fs.readFileString(manifestFile)
          ),
        };
      }),
    { concurrency: 6 }
  );

  const testingPkg = packages.find((pkg) => pkg.root === testingRoot);
  expect(testingPkg, "packages/testing must exist").toBeDefined();

  const artifactPackages = packages.filter(
    ({ manifest }) =>
      manifest.scripts?.["build"] !== undefined ||
      manifest.exports !== undefined
  );

  const exportedPackages = artifactPackages.filter(
    (pkg) => pkg.manifest.exports !== undefined
  );

  return {
    root,
    testingRoot,
    testingPkg,
    packages,
    artifactPackages,
    exportedPackages,
  };
});

layer(BunServices.layer, { excludeTestServices: true })(
  "package artifact and runtime contract",
  (it) => {
    it.effect("resolves Node from a Windows-style Path-only provider", () =>
      Effect.gen(function* resolveNode() {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();

        const binary = paths.join(
          dir,
          process.platform === "win32" ? "node.exe" : "node"
        );

        yield* fs.writeFileString(binary, "", { mode: 0o755 });

        const runtime = yield* NodeRuntime.make.pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ Path: dir }))
          )
        );

        expect(runtime.node).toBe(binary);
        expect(runtime.nodeChildEnv()["PATH"]).toBe(dir);
      })
    );

    for (const [platform, paths, searchPath, expected] of [
      [
        "Windows",
        BunPath.layerWin32,
        "C:\\bun-node-tmp;C:\\bin",
        "C:\\bin\\node.exe",
      ],
      ["POSIX", BunPath.layerPosix, "/bun-node-tmp:/bin", "/bin/node"],
    ] as const) {
      it.effect(
        `resolves Node and preserves existing options on ${platform}`,
        () =>
          Effect.gen(function* nodeOptions() {
            const fs = yield* FileSystem.FileSystem;
            const stat = yield* fs.stat(import.meta.filename);

            const resolve = (options: string) =>
              NodeRuntime.make.pipe(
                Effect.provide(
                  Layer.mergeAll(
                    paths,
                    FileSystem.layerNoop({
                      stat: () => Effect.succeed({ ...stat, mode: 0o755 }),
                    }),
                    ConfigProvider.layer(
                      ConfigProvider.fromUnknown({
                        PATH: searchPath,
                        NODE_OPTIONS: options,
                      })
                    )
                  )
                )
              );

            const runtime = yield* resolve("--no-warnings");
            expect(runtime.node).toBe(expected);
            expect(runtime.nodeChildEnv()["NODE_OPTIONS"]).toBe(
              "--no-warnings"
            );
            const clean = yield* resolve("");
            expect(clean.nodeChildEnv()).not.toHaveProperty("NODE_OPTIONS");
          })
      );
    }

    it.effect(
      "every workspace uses shared test, project, lint and boundary wiring",
      () =>
        Effect.gen(function* checkWorkspaceWiring() {
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;

          const { root, testingRoot, packages } =
            yield* loadWorkspacePackages();

          const { references } = yield* decodeReferences(
            yield* fs.readFileString(paths.join(root, "tsconfig.json"))
          );

          const { default: lintConfig } = yield* importModule(
            paths.join(root, "oxlint.config.ts"),
            LintConfigSchema
          );

          const { default: formatConfig } = yield* importModule(
            paths.join(root, "oxfmt.config.ts"),
            Schema.Struct({ default: IgnoreConfig })
          );

          const exclusions = [
            lintConfig.ignorePatterns,
            formatConfig.ignorePatterns,
          ];

          for (const ignored of exclusions) {
            for (const file of [
              ".agents/skills/private.ts",
              ".claude/private.ts",
              "turbo/generators/templates/package/example.ts",
            ]) {
              expect(matches(file, ignored), file).toBe(true);
            }
          }

          yield* Effect.forEach(
            packages,
            ({ root: pkgRoot, manifest, workspace }) =>
              Effect.gen(function* checkPackage() {
                expect(manifest.scripts?.["test"], workspace).toBe(
                  "strict-vitest"
                );

                const bunfig = yield* parseToml(
                  yield* fs.readFileString(paths.join(pkgRoot, "bunfig.toml"))
                );

                yield* decodeBunfigEnv(bunfig);

                const oracle = paths.join(pkgRoot, "vitest.oracle.config.ts");

                if (yield* fs.exists(oracle)) {
                  yield* importModule(oracle, OracleConfigSchema);
                }

                const config = yield* importModule(
                  paths.join(pkgRoot, "vitest.config.ts"),
                  VitestSetupSchema
                );

                expect(
                  config.default.test.setupFiles.some(
                    (file) =>
                      paths.resolve(pkgRoot, file) ===
                      paths.join(testingRoot, "support/setup.ts")
                  ),
                  `${workspace}: missing shared setup.ts`
                ).toBe(true);

                expect(
                  references.some(
                    (ref) => paths.resolve(root, ref.path) === pkgRoot
                  ),
                  `${workspace}: missing tsconfig.json reference`
                ).toBe(true);

                const source = `${workspace}/${pkgRoot === testingRoot ? "support" : "src"}`;

                const module = `${source}/nested/module.ts`;
                const sample = `${workspace}/test/nested/module.test.ts`;

                for (const ignored of exclusions) {
                  expect(matches(module, ignored), module).toBe(false);
                  expect(matches(sample, ignored), sample).toBe(false);
                }

                expect(
                  effectiveRule(
                    lintConfig,
                    module,
                    "strict/prefer-source-imports"
                  ),
                  `${workspace}: missing oxlint source override`
                ).toEqual(["error", { rootDir: source }]);
                expect(
                  effectiveRule(
                    lintConfig,
                    sample,
                    "package-tests/no-manual-runner"
                  ),
                  sample
                ).toBe("error");
                expect(
                  effectiveRule(
                    lintConfig,
                    module,
                    "package-tests/no-manual-runner"
                  ),
                  module
                ).toBeUndefined();

                const [, policy] =
                  lintConfig.rules["strict/no-incidental-facade"];

                expect(
                  matches(`${source}/index.ts`, policy.allowedFacades),
                  source
                ).toBe(true);

                const tag = workspace.startsWith("apps/")
                  ? "app"
                  : packageTags.get(workspace);

                if (tag !== undefined) {
                  const turbo = yield* decodeTurboTags(
                    yield* fs.readFileString(paths.join(pkgRoot, "turbo.json"))
                  );

                  expect(turbo.tags, workspace).toEqual([tag]);
                }
              }),
            { concurrency: 6, discard: true }
          );
        })
    );

    it.effect(
      "non-testing workspaces keep test dependencies out of runtime manifests",
      () =>
        Effect.gen(function* checkRuntimeManifests() {
          const { testingRoot, testingPkg, packages } =
            yield* loadWorkspacePackages();

          const forbidden = new Set([
            "vitest",
            "@effect/vitest",
            "@tanstack/oracles",
            "fast-check",
          ]);

          if (testingPkg !== undefined) {
            forbidden.add(testingPkg.manifest.name);
          }

          for (const { root: pkgRoot, manifest } of packages) {
            if (pkgRoot === testingRoot) {
              continue;
            }

            for (const dep of runtimeDependencies(manifest)) {
              expect(
                !forbidden.has(dep) && !/^@[^/]+\/testing$/u.test(dep),
                `${manifest.name} must not ship testing dependency ${dep}`
              ).toBe(true);
            }
          }
        })
    );

    it.effect(
      "emitted JavaScript imports only declared runtime dependencies",
      () =>
        Effect.gen(function* checkEmittedImports() {
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;
          const { artifactPackages } = yield* loadWorkspacePackages();
          const scanner = new Bun.Transpiler({ loader: "js", target: "node" });
          const leaks: string[] = [];

          for (const {
            root: pkgRoot,
            manifest,
            workspace,
          } of artifactPackages) {
            const allowed = [manifest.name, ...runtimeDependencies(manifest)];

            const files = yield* fs.glob("dist/**/*.{js,mjs,cjs}", {
              root: pkgRoot,
            });

            expect(
              files.length > 0,
              `${workspace}: build before checking emitted imports`
            ).toBe(true);

            for (const file of files) {
              const source = yield* fs.readFileString(
                paths.join(pkgRoot, file)
              );

              const imports = yield* Effect.try({
                try: () => scanner.scanImports(source),
                catch: (cause) =>
                  new ImportScanError({
                    file: `${workspace}/${file}`,
                    cause: Redacted.make(cause),
                  }),
              });

              for (const { path: specifier } of imports) {
                if (
                  specifier === "bun:test" ||
                  (!["./", "../", "#", "node:", "bun:"].some((prefix) =>
                    specifier.startsWith(prefix)
                  ) &&
                    !allowed.some(
                      (dep) =>
                        specifier === dep || specifier.startsWith(`${dep}/`)
                    ))
                ) {
                  leaks.push(`${workspace}/${file}: ${specifier}`);
                }
              }
            }
          }

          expect(leaks).toEqual([]);
        })
    );

    it.effect(
      "live release delegates unpublished version selection to Bun",
      () =>
        Effect.sync(() => {
          expect(tagArguments).toEqual(["run", "changeset", "git-tag"]);
          expect(
            publishArguments(
              { dryRun: true, access: Option.none(), tag: Option.none() },
              "restricted"
            )
          ).toEqual(["publish", "--dry-run", "--access", "restricted"]);
          expect(
            publishArguments(
              {
                dryRun: false,
                access: Option.none(),
                tag: Option.some("next"),
              },
              "public"
            )
          ).toEqual([
            "publish",
            "--recursive",
            "--tag",
            "next",
            "--access",
            "public",
          ]);
          expect(
            publishArguments(
              {
                dryRun: false,
                access: Option.some("restricted"),
                tag: Option.none(),
              },
              "public"
            )
          ).toEqual(["publish", "--recursive", "--access", "restricted"]);
        })
    );

    it.effect("release previews public libraries offline", () =>
      Effect.gen(function* previewRelease() {
        const paths = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* repoRoot();

        const scratch = yield* fs.makeTempDirectoryScoped({
          prefix: "starter-release-",
        });

        const library = paths.join(scratch, "packages", "shared", "library");
        const helper = paths.join(scratch, "packages", "helper");

        yield* writeManifest(scratch, {
          private: true,
          workspaces: ["packages/*", "packages/shared/*"],
          catalogs: { effect: { effect: "4.2.1" } },
        });
        yield* writeManifest(helper, {
          name: "@fixture/helper",
          version: "1.2.3",
          private: true,
        });
        yield* writeManifest(library, {
          name: "@fixture/library",
          version: "2.0.0",
          devDependencies: {
            "@fixture/helper": "workspace:*",
            effect: "catalog:effect",
          },
          peerDependencies: { effect: "catalog:effect" },
        });

        yield* writeFile(
          scratch,
          ".changeset/config.json",
          yield* encodeJson({ access: "restricted" })
        );

        const restricted = yield* runChecked(
          "bun",
          [paths.join(root, "tooling/src/cli.ts"), "release", "--dry-run"],
          { cwd: scratch }
        );

        expect(restricted.stderr).toBe("");
        expect(restricted.stdout).toMatch(/Access: restricted/u);

        const preview = yield* runChecked(
          "bun",
          [
            paths.join(root, "tooling/src/cli.ts"),
            "release",
            "--dry-run",
            "--recursive",
            "--tag",
            "next",
            "--access=public",
          ],
          { cwd: scratch }
        );

        expect(preview.stderr).toBe("");
        expect(preview.stdout).toMatch(/@fixture\/library@2\.0\.0/u);
        expect(preview.stdout).toMatch(/Access: public/u);
        expect(preview.stdout).toMatch(/Tag: next/u);
        expect(preview.stdout).not.toMatch(/@fixture\/helper/u);
      })
    );

    it.effect(
      "release qualification verifies clean Git trees and packed tarballs",
      () =>
        Effect.gen(function* verifyQualification() {
          const paths = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;

          const scratch = yield* fs.makeTempDirectoryScoped({
            prefix: "starter-qualify-",
          });

          const git = (args: readonly string[]) =>
            runChecked("git", args, { cwd: scratch });

          const commit = [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--quiet",
            "--no-gpg-sign",
          ];

          yield* git(["init", "--quiet"]);
          yield* writeFile(scratch, ".gitignore", "*.local\n");
          yield* writeManifest(scratch, {
            name: "@fixture/public",
            version: "1.0.0",
            type: "module",
            files: ["dist/**/*.js"],
            exports: {
              ".": "./dist/index.js",
              "./package.json": "./package.json",
            },
          });
          yield* writeFile(scratch, "src/index.ts", "export const ok = 1;\n");
          yield* writeFile(scratch, "dist/index.js", "export const ok = 1;\n");
          yield* git(["add", "."]);
          yield* git([...commit, "-m", "initial"]);

          const sha = yield* verifyCleanGitTree(scratch, ["src"]);
          expect(sha).toMatch(/^[\da-f]{40}$/u);

          const qualified = yield* qualifyPackedPackage(scratch);
          expect(qualified.name).toBe("@fixture/public");
          expect(qualified.version).toBe("1.0.0");
          expect(qualified.sha256).toMatch(/^[\da-f]{64}$/u);

          yield* writeFile(scratch, "src/ignored.local", "ignored\n");

          const ignoredError = yield* Effect.flip(
            verifyCleanGitTree(scratch, ["src"])
          );

          expect(ignoredError.message).toContain("Ignored files under packed");
          yield* fs.remove(paths.join(scratch, "src/ignored.local"));

          yield* writeFile(scratch, "untracked.txt", "dirty\n");
          const dirtyError = yield* Effect.flip(verifyCleanGitTree(scratch));
          expect(dirtyError.message).toContain("clean Git tree");
          yield* fs.remove(paths.join(scratch, "untracked.txt"));

          yield* fs.remove(paths.join(scratch, "dist/index.js"));

          const missingExport = yield* Effect.flip(
            qualifyPackedPackage(scratch)
          );

          expect(missingExport.message).toContain("missing export target");
        })
    );

    it.effect(
      "packed tarballs include every export target and leak no protocol ranges",
      () =>
        Effect.gen(function* verifyTarballs() {
          const paths = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;

          const { testingRoot, exportedPackages } =
            yield* loadWorkspacePackages();

          const scratch = yield* fs.makeTempDirectoryScoped({
            prefix: "effect-starter-pack-",
          });

          yield* Effect.forEach(
            exportedPackages,
            (pkg) =>
              Effect.gen(function* verifyTarball() {
                const { exports } = pkg.manifest;
                expect(
                  exports,
                  `${pkg.manifest.name} must declare exports`
                ).toBeDefined();

                if (exports === undefined) {
                  return;
                }

                expect(
                  Object.keys(exports).length > 0,
                  `${pkg.manifest.name} must have non-empty exports`
                ).toBe(true);

                if (pkg.root !== testingRoot) {
                  for (const subpath of Object.keys(exports)) {
                    expect(
                      subpath !== "./testing" && !subpath.endsWith("/testing"),
                      `${pkg.manifest.name} must not expose a testing subpath export: ${subpath}`
                    ).toBe(true);
                  }
                }

                const packageScratch = paths.join(scratch, pkg.workspace);
                yield* fs.makeDirectory(packageScratch, { recursive: true });

                const tarball = paths.join(
                  packageScratch,
                  `${pkg.dirName}.tgz`
                );

                yield* runChecked(
                  "bun",
                  ["pm", "pack", "--ignore-scripts", "--filename", tarball],
                  { cwd: pkg.root }
                );
                expect(
                  yield* fs.exists(tarball),
                  "bun pm pack must produce tarball"
                ).toBe(true);

                const { stdout: listing } = yield* runChecked(
                  "tar",
                  ["-tzf", tarball],
                  { cwd: packageScratch }
                );

                const entries = new Set(
                  listing
                    .split(/\r?\n/u)
                    .map((entry) => entry.trim())
                    .filter(Boolean)
                );

                for (const entry of entries) {
                  expect(
                    entry,
                    `${pkg.manifest.name}: packed ${entry}`
                  ).not.toMatch(
                    /(?:^|\/)(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$))|\.(?:pem|key)$/iu
                  );
                }

                const { stdout: packedManifestText } = yield* runChecked(
                  "tar",
                  ["-xOf", tarball, "package/package.json"],
                  { cwd: packageScratch }
                );

                const manifest = yield* decodeManifest(packedManifestText);
                expect(manifest.name).toBe(pkg.manifest.name);
                expect(manifest.exports).toEqual(exports);

                for (const [subpath, target] of Object.entries(
                  manifest.exports ?? {}
                )) {
                  expect(
                    target,
                    `export ${subpath} target must be relative: ${target}`
                  ).toMatch(/^\.\//u);
                  const archiveEntry = `package/${target.slice(2)}`;
                  expect(
                    entries.has(archiveEntry),
                    `packed tarball is missing export target ${archiveEntry} for ${subpath}`
                  ).toBe(true);
                }

                for (const group of [
                  manifest.dependencies,
                  manifest.devDependencies,
                  manifest.peerDependencies,
                  manifest.optionalDependencies,
                ]) {
                  for (const [dep, range] of Object.entries(group ?? {})) {
                    expect(
                      !range.startsWith("catalog:") &&
                        !range.startsWith("workspace:"),
                      `packed manifest leaked protocol version for ${dep}: ${range}`
                    ).toBe(true);
                  }
                }
              }),
            { concurrency: 6, discard: true }
          );
        })
    );

    it.effect(
      "built entrypoints load cleanly in fresh isolated Bun with zero noise",
      () =>
        Effect.gen(function* loadEntrypoints() {
          const paths = yield* Path.Path;

          const { testingRoot, exportedPackages } =
            yield* loadWorkspacePackages();

          yield* Effect.forEach(
            exportedPackages,
            (pkg) =>
              Effect.gen(function* loadEntrypoint() {
                const entry = pkg.manifest.exports?.["."];

                if (pkg.root === testingRoot) {
                  expect(entry).toBe("./dist/index.js");
                  expect(pkg.manifest.exports?.["./setup"]).toBe(
                    "./dist/setup.js"
                  );
                }

                if (entry === undefined || entry === "") {
                  return;
                }

                const url = (yield* paths.toFileUrl(
                  paths.join(pkg.root, entry)
                )).href;

                const script = [
                  `const built = await import(${yield* encodeJson(url)});`,
                  `const api = await import(${yield* encodeJson(pkg.manifest.name)});`,
                  'if (built !== api) throw new Error("Public export bypasses the built entrypoint");',
                ].join("\n");

                const result = yield* runChecked("bun", ["--eval", script], {
                  cwd: pkg.root,
                });

                expect(
                  result.stdout,
                  "isolated import must emit no stdout"
                ).toBe("");
                expect(
                  result.stderr,
                  "isolated import must emit no stderr"
                ).toBe("");
              }),
            { concurrency: 6, discard: true }
          );
        })
    );

    it.effect(
      "workspace packages and adapters resolve the same single Effect installation",
      () =>
        Effect.gen(function* checkSingleEffect() {
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;
          const { root, packages } = yield* loadWorkspacePackages();

          const rootEffect = yield* fs.realPath(
            yield* resolveModule("effect/package.json", root)
          );

          const platformBun = yield* resolveModule(
            "@effect/platform-bun/package.json",
            root
          );

          const platformEffect = yield* fs.realPath(
            yield* resolveModule(
              "effect/package.json",
              paths.dirname(platformBun)
            )
          );

          expect(platformEffect).toBe(rootEffect);

          for (const dir of [
            paths.join(root, "tooling"),
            ...packages.map((pkg) => pkg.root),
          ]) {
            const pkgEffect = yield* fs.realPath(
              yield* resolveModule("effect/package.json", dir)
            );

            expect(pkgEffect).toBe(rootEffect);
          }

          const { version: rootVersion } = yield* decodeVersion(
            yield* fs.readFileString(rootEffect)
          );

          expect(rootVersion.length > 0).toBe(true);
        })
    );
  }
);
