import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { BunServices } from "@effect/platform-bun";
import { describe, it, test } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Path } from "effect";
import * as Schema from "effect/Schema";

import { publishArguments, tagArguments } from "../src/commands/release.ts";
import { NodeRuntime } from "../src/runtime/node-runtime.ts";
import {
  readManifest,
  repoRoot,
  runChecked,
  writeManifest,
} from "./helpers.ts";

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

    assert.equal(runtime.node, binary);
    assert.equal(runtime.nodeChildEnv()["PATH"], dir);
  }).pipe(Effect.provide(BunServices.layer))
);

const packageTags = new Map([
  ["packages/infra", "infra"],
  ["packages/testing", "testing"],
]);

const packagesDir = path.join(repoRoot, "packages");
const testingRoot = path.join(packagesDir, "testing");

const runtimeDependencies = (manifest: ReturnType<typeof readManifest>) =>
  Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  });

const workspacePackages = () =>
  globSync(["apps/*/package.json", "packages/*/package.json"], {
    cwd: repoRoot,
  })
    .toSorted()
    .map((file) => {
      const manifestFile = path.join(repoRoot, file);
      const root = path.dirname(manifestFile);

      return {
        root,
        manifestFile,
        workspace: path.dirname(file).replaceAll("\\", "/"),
        dirName: path.basename(root),
        manifest: readManifest(readFileSync(manifestFile, "utf-8")),
      };
    });

describe("package artifact and runtime contract", () => {
  const packages = workspacePackages();
  const testingPkg = packages.find((pkg) => pkg.root === testingRoot);
  assert.ok(testingPkg, "packages/testing must exist");

  const artifactPackages = packages.filter(
    ({ manifest }) =>
      manifest.scripts?.["build"] !== undefined ||
      manifest.exports !== undefined
  );

  const exportedPackages = artifactPackages.filter(
    (pkg) => pkg.manifest.exports !== undefined
  );

  test("every workspace uses shared test, project, lint and boundary wiring", async () => {
    const { references } = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({
          references: Schema.Array(Schema.Struct({ path: Schema.String })),
        })
      )
    )(readFileSync(path.join(repoRoot, "tsconfig.json"), "utf-8"));

    const { default: lintConfig } = Schema.decodeUnknownSync(
      Schema.Struct({
        default: Schema.Struct({
          overrides: Schema.Array(
            Schema.Struct({
              files: Schema.Array(Schema.String),
              rules: Schema.optional(
                Schema.Record(Schema.String, Schema.Unknown)
              ),
            })
          ),
        }),
      })
    )(
      await import(pathToFileURL(path.join(repoRoot, "oxlint.config.ts")).href)
    );

    const setup = Schema.Struct({
      default: Schema.Struct({
        envDir: Schema.Literal(false),
        test: Schema.Struct({ setupFiles: Schema.Array(Schema.String) }),
      }),
    });

    const tags = Schema.fromJsonString(
      Schema.Struct({ tags: Schema.Array(Schema.String) })
    );

    await Promise.all(
      packages.map(async ({ root, manifest, workspace }) => {
        assert.equal(manifest.scripts?.["test"], "strict-vitest", workspace);

        const bunfig = Bun.TOML.parse(
          readFileSync(path.join(root, "bunfig.toml"), "utf-8")
        );

        Schema.decodeUnknownSync(Schema.Struct({ env: Schema.Literal(false) }))(
          bunfig
        );
        const oracle = path.join(root, "vitest.oracle.config.ts");

        if (existsSync(oracle)) {
          Schema.decodeUnknownSync(
            Schema.Struct({
              default: Schema.Struct({ envDir: Schema.Literal(false) }),
            })
          )(await import(pathToFileURL(oracle).href));
        }

        const config = Schema.decodeUnknownSync(setup)(
          await import(pathToFileURL(path.join(root, "vitest.config.ts")).href)
        );

        assert.ok(
          config.default.test.setupFiles.some(
            (file) =>
              path.resolve(root, file) ===
              path.join(testingRoot, "support/setup.ts")
          ),
          `${workspace}: missing shared setup.ts`
        );
        assert.ok(
          references.some((ref) => path.resolve(repoRoot, ref.path) === root),
          `${workspace}: missing tsconfig.json reference`
        );

        const source = `${workspace}/${root === testingRoot ? "support" : "src"}`;

        const override = lintConfig.overrides.find((entry) =>
          entry.files.some(
            (pattern) =>
              pattern.startsWith(`${source}/`) &&
              new Bun.Glob(pattern).match(`${source}/nested/module.ts`)
          )
        );

        assert.deepEqual(
          override?.rules?.["strict/prefer-source-imports"],
          ["error", { rootDir: source }],
          `${workspace}: missing oxlint source override`
        );

        const tag = workspace.startsWith("apps/")
          ? "app"
          : packageTags.get(workspace);

        if (tag !== undefined) {
          const turbo = Schema.decodeSync(tags)(
            readFileSync(path.join(root, "turbo.json"), "utf-8")
          );

          assert.deepEqual(turbo.tags, [tag], workspace);
        }
      })
    );
  });

  test("non-testing workspaces keep test dependencies out of runtime manifests", () => {
    const forbidden = new Set([
      testingPkg.manifest.name,
      "vitest",
      "@effect/vitest",
      "@tanstack/oracles",
      "fast-check",
    ]);

    for (const { root, manifest } of packages) {
      if (root === testingRoot) {
        continue;
      }

      for (const dep of runtimeDependencies(manifest)) {
        assert.ok(
          !forbidden.has(dep) && !/^@[^/]+\/testing$/u.test(dep),
          `${manifest.name} must not ship testing dependency ${dep}`
        );
      }
    }
  });

  test("emitted JavaScript imports only declared runtime dependencies", () => {
    const scanner = new Bun.Transpiler({ loader: "js", target: "node" });
    const leaks: string[] = [];

    for (const { root, manifest, workspace } of artifactPackages) {
      const allowed = [manifest.name, ...runtimeDependencies(manifest)];
      const files = globSync("dist/**/*.{js,mjs,cjs}", { cwd: root });
      assert.ok(
        files.length > 0,
        `${workspace}: build before checking emitted imports`
      );

      for (const file of files) {
        const imports = scanner.scanImports(
          readFileSync(path.join(root, file), "utf-8")
        );

        for (const { path: specifier } of imports) {
          if (
            specifier === "bun:test" ||
            (!["./", "../", "#", "node:", "bun:"].some((prefix) =>
              specifier.startsWith(prefix)
            ) &&
              !allowed.some(
                (dep) => specifier === dep || specifier.startsWith(`${dep}/`)
              ))
          ) {
            leaks.push(`${workspace}/${file}: ${specifier}`);
          }
        }
      }
    }

    assert.deepEqual(leaks, []);
  });
  test("live release delegates unpublished version selection to Bun", () => {
    assert.deepEqual(tagArguments, ["run", "changeset", "git-tag"]);
    assert.deepEqual(
      publishArguments(["--recursive", "-r", "--dry-run"], "restricted"),
      ["publish", "--dry-run", "--access", "restricted"]
    );
    assert.deepEqual(
      publishArguments(["--recursive", "-r", "--tag", "next"], "public"),
      ["publish", "--recursive", "--tag", "next", "--access", "public"]
    );
    assert.deepEqual(publishArguments(["--access=restricted"], "public"), [
      "publish",
      "--recursive",
      "--access=restricted",
    ]);
  });

  it.live("release previews public libraries offline", () =>
    Effect.gen(function* previewRelease() {
      const paths = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;

      const scratch = yield* fs.makeTempDirectoryScoped({
        prefix: "starter-release-",
      });

      const library = paths.join(scratch, "packages", "library");
      const helper = paths.join(scratch, "packages", "helper");

      yield* writeManifest(scratch, {
        private: true,
        workspaces: ["packages/*"],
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

      yield* fs.makeDirectory(paths.join(scratch, ".changeset"));
      yield* fs.writeFileString(
        paths.join(scratch, ".changeset/config.json"),
        JSON.stringify({ access: "restricted" })
      );

      const restricted = yield* runChecked(
        "bun",
        [paths.join(repoRoot, "tooling/src/cli.ts"), "release", "--dry-run"],
        scratch
      );

      assert.equal(restricted.stderr, "");
      assert.match(restricted.stdout, /Access: restricted/u);

      const preview = yield* runChecked(
        "bun",
        [
          paths.join(repoRoot, "tooling/src/cli.ts"),
          "release",
          "--dry-run",
          "--recursive",
          "--tag",
          "next",
          "--access=public",
        ],
        scratch
      );

      assert.equal(preview.stderr, "");
      assert.match(preview.stdout, /@fixture\/library@2\.0\.0/u);
      assert.match(preview.stdout, /Access: public/u);
      assert.match(preview.stdout, /Tag: next/u);
      assert.doesNotMatch(preview.stdout, /@fixture\/helper/u);
    }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
    "packed tarballs include every export target and leak no protocol ranges",
    () =>
      Effect.gen(function* verifyTarballs() {
        const paths = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;

        const scratch = yield* fs.makeTempDirectoryScoped({
          prefix: "effect-starter-pack-",
        });

        for (const pkg of exportedPackages) {
          const { exports } = pkg.manifest;
          assert.ok(exports, `${pkg.manifest.name} must declare exports`);
          assert.ok(
            Object.keys(exports).length > 0,
            `${pkg.manifest.name} must have non-empty exports`
          );

          if (pkg.root !== testingRoot) {
            for (const subpath of Object.keys(exports)) {
              assert.ok(
                subpath !== "./testing" && !subpath.endsWith("/testing"),
                `${pkg.manifest.name} must not expose a testing subpath export: ${subpath}`
              );
            }
          }

          const tarball = paths.join(scratch, `${pkg.dirName}.tgz`);
          yield* runChecked(
            "bun",
            ["pm", "pack", "--ignore-scripts", "--filename", tarball],
            pkg.root
          );
          assert.ok(
            yield* fs.exists(tarball),
            "bun pm pack must produce tarball"
          );

          const { stdout: listing } = yield* runChecked(
            "tar",
            ["-tzf", tarball],
            scratch
          );

          const entries = new Set(
            listing
              .split(/\r?\n/u)
              .map((entry) => entry.trim())
              .filter(Boolean)
          );

          for (const entry of entries) {
            assert.doesNotMatch(
              entry,
              /(?:^|\/)(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$))|\.(?:pem|key)$/iu,
              `${pkg.manifest.name}: packed ${entry}`
            );
          }

          const { stdout: packedManifestText } = yield* runChecked(
            "tar",
            ["-xOf", tarball, "package/package.json"],
            scratch
          );

          const manifest = readManifest(packedManifestText);
          assert.equal(manifest.name, pkg.manifest.name);
          assert.deepEqual(manifest.exports, exports);

          for (const [subpath, target] of Object.entries(
            manifest.exports ?? {}
          )) {
            assert.match(
              target,
              /^\.\//u,
              `export ${subpath} target must be relative: ${target}`
            );
            const archiveEntry = `package/${target.slice(2)}`;
            assert.ok(
              entries.has(archiveEntry),
              `packed tarball is missing export target ${archiveEntry} for ${subpath}`
            );
          }

          for (const group of [
            manifest.dependencies,
            manifest.devDependencies,
            manifest.peerDependencies,
            manifest.optionalDependencies,
          ]) {
            for (const [dep, range] of Object.entries(group ?? {})) {
              assert.ok(
                !range.startsWith("catalog:") &&
                  !range.startsWith("workspace:"),
                `packed manifest leaked protocol version for ${dep}: ${range}`
              );
            }
          }
        }
      }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
    "built entrypoints load cleanly in fresh isolated Bun with zero noise",
    () =>
      Effect.gen(function* loadEntrypoints() {
        const paths = yield* Path.Path;

        for (const pkg of exportedPackages) {
          const entry = pkg.manifest.exports?.["."];

          if (pkg.root === testingRoot) {
            assert.equal(entry, "./dist/index.js");
            assert.equal(pkg.manifest.exports?.["./setup"], "./dist/setup.js");
          }

          if (entry === undefined || entry === "") {
            continue;
          }

          const url = (yield* paths.toFileUrl(paths.join(pkg.root, entry)))
            .href;

          const script = [
            `const built = await import(${JSON.stringify(url)});`,
            `const api = await import(${JSON.stringify(pkg.manifest.name)});`,
            'if (built !== api) throw new Error("Public export bypasses the built entrypoint");',
          ].join("\n");

          const result = yield* runChecked("bun", ["--eval", script], pkg.root);
          assert.equal(
            result.stdout,
            "",
            "isolated import must emit no stdout"
          );
          assert.equal(
            result.stderr,
            "",
            "isolated import must emit no stderr"
          );
        }
      }).pipe(Effect.provide(BunServices.layer))
  );

  test("workspace packages and adapters resolve the same single Effect installation", () => {
    const fromRoot = createRequire(path.join(repoRoot, "package.json"));

    const fromPlatformBun = createRequire(
      fromRoot.resolve("@effect/platform-bun/package.json")
    );

    const rootEffect = realpathSync(fromRoot.resolve("effect/package.json"));

    const platformEffect = realpathSync(
      fromPlatformBun.resolve("effect/package.json")
    );

    assert.equal(platformEffect, rootEffect);

    for (const manifestFile of [
      path.join(repoRoot, "tooling/package.json"),
      ...packages.map((pkg) => pkg.manifestFile),
    ]) {
      const fromPkg = createRequire(manifestFile);
      const pkgEffect = realpathSync(fromPkg.resolve("effect/package.json"));
      assert.equal(pkgEffect, rootEffect);
    }

    const rootVersion = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
    )(readFileSync(rootEffect, "utf-8")).version;

    assert.ok(rootVersion.length > 0);
  });
});
