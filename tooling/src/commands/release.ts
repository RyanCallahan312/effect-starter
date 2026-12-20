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

const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ private: Schema.optional(Schema.Boolean) })
  )
);

class ReleaseFailed extends Schema.TaggedError<
  ReleaseFailed,
  { readonly brand: unique symbol }
>()("ReleaseFailed", { message: Schema.String }) {}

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

  yield* runBun(command, ".");
  yield* runBun(tagArguments, ".");
});
