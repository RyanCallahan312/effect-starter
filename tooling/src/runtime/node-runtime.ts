import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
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
  function* unwrapWindowsShim(
    candidate: string,
    directories: readonly string[]
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const shimDir = path.resolve(path.dirname(candidate)).toLowerCase();

    // Safety: strip the shim directory from child PATH so a mise/asdf shim
    // cannot recursively invoke itself when no managed runtime is installed.
    const childPath = directories
      .filter((dir) => path.resolve(dir).toLowerCase() !== shimDir)
      .join(";");

    const { code, stdout } = yield* childOutput(
      ChildProcess.make(
        "cmd.exe",
        ["/d", "/c", candidate, "-p", "process.execPath"],
        {
          env: {
            PATH: childPath,
            Path: undefined,
            CI: "1",
            MISE_AUTO_INSTALL: "0",
            MISE_NOT_FOUND_AUTO_INSTALL: "0",
          },
          extendEnv: true,
          stdin: "ignore",
        }
      )
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ code: 1, stdout: "", stderr: "" }))
    );

    const resolved = stdout.trim();

    if (code !== 0 || resolved === "" || !(yield* fs.exists(resolved))) {
      return yield* NodeBinaryNotFound.make();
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

      const info = yield* fs.stat(candidate).pipe(
        Effect.catchReasons("PlatformError", {
          NotFound: () => Effect.void,
          PermissionDenied: () => Effect.void,
        })
      );

      if (info?.type === "File" && (windows || isExecutable(info.mode))) {
        return candidate;
      }
    }
  }

  return yield* NodeBinaryNotFound.make();
});

const make = Effect.gen(function* makeNodeRuntime() {
  const path = yield* Path.Path;
  const windows = path.sep === "\\";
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
      ? yield* unwrapWindowsShim(candidate, directories)
      : candidate;

  const nodeChildEnv = (
    extra: Readonly<Record<string, string | undefined>> = {}
  ): Record<string, string | undefined> => {
    const env = windows ? { Path: undefined, ...extra } : extra;

    return options === ""
      ? { ...env, PATH: searchPath }
      : { ...env, PATH: searchPath, NODE_OPTIONS: options };
  };

  return { node, nodeChildEnv };
});

export class NodeRuntime extends Context.Service<
  NodeRuntime,
  Effect.Success<typeof make>
>()("@starter/tooling/runtime/node-runtime/NodeRuntime") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
