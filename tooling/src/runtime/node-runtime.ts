import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Runtime,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";

export class NodeBinaryNotFound extends Schema.TaggedError<
  NodeBinaryNotFound,
  { readonly brand: unique symbol }
>()("NodeBinaryNotFound", {}) {
  override readonly [Runtime.errorExitCode] = 1;

  override readonly message =
    "Install Node.js ^24.13.1 or >=26.0.0 to run Node-based tooling (Stryker, mutant-cafe, and @tanstack/oracles).";
}

const unwrapWindowsShim = Effect.fn("NodeRuntime.unwrapWindowsShim")(
  function* unwrapWindowsShim(candidate: string, searchPath: string) {
    const fs = yield* FileSystem.FileSystem;

    const { code, stdout } = yield* childOutput(
      ChildProcess.make(
        "cmd.exe",
        ["/d", "/c", candidate, "-p", "process.execPath"],
        { env: { PATH: searchPath }, extendEnv: true, stdin: "ignore" }
      )
    );

    const resolved = stdout.trim();

    if (code !== 0 || resolved === "" || !(yield* fs.exists(resolved))) {
      return yield* new NodeBinaryNotFound();
    }

    return resolved;
  }
);

const isExecutable = (mode: number) =>
  [1, 8, 64].some((place) => Math.floor(mode / place) % 2 === 1);

const findNode = Effect.fn("NodeRuntime.findNode")(function* findNode(
  directories: readonly string[],
  windows: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binaries = windows ? ["node.exe", "node.cmd", "node.bat"] : ["node"];

  for (const directory of directories) {
    for (const binary of binaries) {
      const candidate = path.resolve(directory, binary);
      const info = yield* Effect.option(fs.stat(candidate));

      if (
        Option.isSome(info) &&
        info.value.type === "File" &&
        (windows || isExecutable(info.value.mode))
      ) {
        return candidate;
      }
    }
  }

  return yield* new NodeBinaryNotFound();
});

const make = Effect.gen(function* makeNodeRuntime() {
  const path = yield* Path.Path;
  const windows = process.platform === "win32";
  const delimiter = windows ? ";" : ":";

  const ambientPath = yield* Config.String("PATH").pipe(
    Config.orElse(() => Config.String("Path")),
    Config.withDefault("")
  );

  const options = yield* Config.String("NODE_OPTIONS").pipe(
    Config.withDefault("")
  );

  // The root bunfig prepends a temporary Node alias. Mutation workers need real Node.
  const directories = ambientPath
    .split(delimiter)
    .filter((dir) => dir !== "" && !path.basename(dir).startsWith("bun-node-"));

  const searchPath = directories.join(delimiter);
  const candidate = yield* findNode(directories, windows);

  const node =
    windows && /\.(?:cmd|bat)$/iu.test(candidate)
      ? yield* unwrapWindowsShim(candidate, searchPath)
      : candidate;

  const preload = yield* path.toFileUrl(
    path.resolve(import.meta.dirname, "windows-preload.mjs")
  );

  const flags = [options.trim()];

  if (windows && !options.includes(preload.href)) {
    flags.push(`--import ${preload.href}`);
  }

  const nodeChildEnv = (
    extra: Readonly<Record<string, string | undefined>> = {}
  ): Record<string, string | undefined> => {
    const nodeOptions = flags.filter(Boolean).join(" ");

    return nodeOptions === ""
      ? { ...extra, PATH: searchPath }
      : { ...extra, PATH: searchPath, NODE_OPTIONS: nodeOptions };
  };

  return { node, nodeChildEnv };
});

export class NodeRuntime extends Context.Service<
  NodeRuntime,
  Effect.Success<typeof make>
>()("tooling/NodeRuntime") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
