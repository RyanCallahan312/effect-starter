import { Console, Effect, FileSystem, Option, Path, Schema } from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";
import { discoverWorkspaces } from "#workspace-discovery";

export const AccessSchema = Schema.Literals(["public", "restricted"]);

export type Access = typeof AccessSchema.Type;

export const ReleaseOptionsSchema = Schema.Struct({
  dryRun: Schema.Boolean,
  access: Schema.Option(AccessSchema),
  tag: Schema.Option(Schema.String),
});

export type ReleaseOptions = typeof ReleaseOptionsSchema.Type;

const decodeChangeset = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ access: AccessSchema }))
);

export const tagArguments = ["run", "changeset", "git-tag"] as const;

const DependencyMap = Schema.Record(Schema.String, Schema.String);

const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
      private: Schema.optional(Schema.Boolean),
      exports: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, DependencyMap])
        )
      ),
      dependencies: Schema.optional(DependencyMap),
      devDependencies: Schema.optional(DependencyMap),
      peerDependencies: Schema.optional(DependencyMap),
      optionalDependencies: Schema.optional(DependencyMap),
    })
  )
);

class ReleaseFailed extends Schema.TaggedError<
  ReleaseFailed,
  { readonly brand: unique symbol }
>()("ReleaseFailed", { message: Schema.String }) {}

const secretPattern =
  /(?:^|\/)(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$))|\.(?:pem|key)$/iu;

const publishableDirectories = Effect.gen(function* publishableDirectories() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories: string[] = [];

  for (const { dir } of discoverWorkspaces()) {
    const file = `${dir}/package.json`;
    const manifest = yield* decodeManifest(yield* fs.readFileString(file));

    if (manifest.private !== true) {
      directories.push(path.resolve(path.dirname(file)));
    }
  }

  return directories;
});

export const publishArguments = (
  options: ReleaseOptions,
  defaultAccess: Access
): string[] => {
  const args = ["publish", options.dryRun ? "--dry-run" : "--recursive"];

  if (Option.isSome(options.tag)) {
    args.push("--tag", options.tag.value);
  }

  args.push(
    "--access",
    Option.getOrElse(options.access, () => defaultAccess)
  );

  return args;
};

const runCheckedTool = Effect.fn("Release.runCheckedTool")(
  function* runCheckedTool(
    command: string,
    args: readonly string[],
    cwd: string
  ) {
    const result = yield* childOutput(
      ChildProcess.make(command, args, {
        cwd,
        stdin: "ignore",
      })
    );

    if (result.code !== 0) {
      return yield* new ReleaseFailed({
        message: `${command} ${args.join(" ")} failed:\n${result.stdout}${result.stderr}`,
      });
    }

    return result;
  }
);

export const verifyCleanGitTree = Effect.fn("Release.verifyCleanGitTree")(
  function* verifyCleanGitTree(
    cwd: string,
    sourcePaths: readonly string[] = []
  ) {
    const status = yield* runCheckedTool(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      cwd
    );

    if (status.stdout.trim() !== "") {
      return yield* new ReleaseFailed({
        message: `Release requires a clean Git tree:\n${status.stdout}`,
      });
    }

    if (sourcePaths.length > 0) {
      const ignored = yield* runCheckedTool(
        "git",
        [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--",
          ...sourcePaths,
        ],
        cwd
      );

      if (ignored.stdout.trim() !== "") {
        return yield* new ReleaseFailed({
          message: `Ignored files under packed source paths:\n${ignored.stdout}`,
        });
      }
    }

    const indexed = yield* runCheckedTool("git", ["ls-files", "-v"], cwd);

    const hidden = indexed.stdout
      .split(/\r?\n/u)
      .filter((line) => line !== "" && !line.startsWith("H "));

    if (hidden.length > 0) {
      return yield* new ReleaseFailed({
        message: `Release cannot verify index entries marked assume-unchanged or skip-worktree:\n${hidden.join("\n")}`,
      });
    }

    const rev = yield* runCheckedTool("git", ["rev-parse", "HEAD"], cwd);

    return rev.stdout.trim();
  }
);

const exportTargetStrings = (
  exports: Readonly<Record<string, string | Readonly<Record<string, string>>>>
): readonly string[] =>
  Object.values(exports).flatMap((entry) =>
    Schema.is(Schema.String)(entry) ? [entry] : Object.values(entry)
  );

export const qualifyPackedPackage = Effect.fn("Release.qualifyPackedPackage")(
  function* qualifyPackedPackage(directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const scratch = yield* fs.makeTempDirectoryScoped({
      prefix: "starter-release-pack-",
    });

    const tarball = path.join(scratch, `${path.basename(directory)}.tgz`);

    yield* runCheckedTool(
      process.execPath,
      ["pm", "pack", "--ignore-scripts", "--filename", tarball],
      directory
    );

    const bytes = yield* fs.readFile(tarball);

    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

    const { stdout: listing } = yield* runCheckedTool(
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
      if (secretPattern.test(entry)) {
        return yield* new ReleaseFailed({
          message: `Packed archive for ${directory} contains secret file: ${entry}`,
        });
      }
    }

    const { stdout: packedManifestText } = yield* runCheckedTool(
      "tar",
      ["-xOf", tarball, "package/package.json"],
      scratch
    );

    const manifest = yield* decodeManifest(packedManifestText);

    for (const group of [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.peerDependencies,
      manifest.optionalDependencies,
    ]) {
      for (const [dep, range] of Object.entries(group ?? {})) {
        if (range.startsWith("catalog:") || range.startsWith("workspace:")) {
          return yield* new ReleaseFailed({
            message: `Packed manifest for ${manifest.name ?? directory} leaked protocol range for ${dep}: ${range}`,
          });
        }
      }
    }

    for (const target of exportTargetStrings(manifest.exports ?? {})) {
      if (!target.startsWith("./")) {
        return yield* new ReleaseFailed({
          message: `Packed manifest export target must be relative: ${target}`,
        });
      }

      const archiveEntry = `package/${target.slice(2)}`;

      if (!entries.has(archiveEntry)) {
        return yield* new ReleaseFailed({
          message: `Packed archive for ${manifest.name ?? directory} is missing export target ${archiveEntry}`,
        });
      }
    }

    return {
      name: manifest.name ?? path.basename(directory),
      version: manifest.version ?? "0.0.0",
      sha256,
    };
  },
  Effect.scoped
);

const runBun = Effect.fn("Release.runBun")(function* runBun(
  args: readonly string[],
  cwd: string,
  dryRun?: boolean
) {
  // Compat: Bun requires an auth token even for local, non-publishing previews.
  const env = dryRun === true ? { NPM_CONFIG_TOKEN: "dry-run" } : {};

  const { code, stdout, stderr } = yield* childOutput(
    ChildProcess.make(process.execPath, args, {
      cwd,
      env,
      extendEnv: true,
      stdin: "ignore",
    })
  );

  yield* code === 0
    ? Effect.void
    : new ReleaseFailed({ message: `${stdout}${stderr}` });

  if (stdout.trim() !== "") {
    yield* Console.log(stdout.trimEnd());
  }

  if (stderr.trim() !== "") {
    yield* Console.error(stderr.trimEnd());
  }
});

export const release = Effect.fn("Release.main")(function* release(
  options: ReleaseOptions
) {
  const directories = yield* publishableDirectories;

  if (directories.length === 0) {
    yield* Console.log("No public workspaces to publish.");

    return;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const { access } = yield* decodeChangeset(
    yield* fs.readFileString(".changeset/config.json")
  );

  const command = publishArguments(options, access);

  if (options.dryRun) {
    for (const directory of directories) {
      yield* runBun(command, directory, options.dryRun);
    }

    return;
  }

  const sourcePaths = directories
    .map((directory) => path.join(path.relative(".", directory), "src"))
    .map((entry) => entry.replaceAll("\\", "/"));

  const sourceSha = yield* verifyCleanGitTree(".", sourcePaths);

  for (const directory of directories) {
    const qualified = yield* qualifyPackedPackage(directory);
    yield* Console.log(
      `Verified ${qualified.name}@${qualified.version} (${qualified.sha256}) at ${sourceSha}`
    );
  }

  yield* runBun(command, ".");
  yield* runBun(tagArguments, ".");
});
