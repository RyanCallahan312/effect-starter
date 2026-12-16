import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";

const Access = Schema.Literals(["public", "restricted"]);

const decodeChangeset = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ access: Access }))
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

  for (const parent of ["apps", "packages"]) {
    if (!(yield* fs.exists(parent))) {
      continue;
    }

    for (const entry of (yield* fs.readDirectory(parent)).toSorted()) {
      const directory = path.resolve(parent, entry);
      const file = path.join(directory, "package.json");

      if (yield* fs.exists(file)) {
        const manifest = yield* decodeManifest(yield* fs.readFileString(file));

        if (manifest.private !== true) {
          directories.push(directory);
        }
      }
    }
  }

  return directories;
});

// Bun's recursive publisher checks versions against the registry and orders
// dependencies. Preview each public package separately to avoid registry I/O.
export const publishArguments = (
  args: readonly string[],
  access: typeof Access.Type
) => {
  const flags = args.filter(
    (arg) => arg !== "--dry-run" && arg !== "--recursive" && arg !== "-r"
  );

  if (!flags.some((arg) => arg === "--access" || arg.startsWith("--access="))) {
    flags.push("--access", access);
  }

  return [
    "publish",
    args.includes("--dry-run") ? "--dry-run" : "--recursive",
    ...flags,
  ];
};

const runBun = Effect.fn("Release.runBun")(function* runBun(
  args: readonly string[],
  cwd: string
) {
  // Compat: Bun requires an auth token even for local, non-publishing previews.
  const env = args.includes("--dry-run") ? { NPM_CONFIG_TOKEN: "dry-run" } : {};

  const { code, stdout, stderr } = yield* childOutput(
    ChildProcess.make(process.execPath, args, {
      cwd,
      env,
      extendEnv: true,
      stdin: "ignore",
    })
  );

  if (code !== 0) {
    return yield* new ReleaseFailed({ message: `${stdout}${stderr}` });
  }

  if (stdout.trim() !== "") {
    yield* Console.log(stdout.trimEnd());
  }

  if (stderr.trim() !== "") {
    yield* Console.error(stderr.trimEnd());
  }

  return yield* Effect.void;
});

export const release = Effect.fn("Release.main")(function* release(
  args: readonly string[]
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

  const command = publishArguments(args, access);

  if (args.includes("--dry-run")) {
    for (const directory of directories) {
      yield* runBun(command, directory);
    }

    return;
  }

  yield* runBun(command, ".");
  yield* runBun(tagArguments, ".");
});
