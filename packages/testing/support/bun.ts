import { Config, Effect, FileSystem, Path, Schema } from "effect";

export class BunBinaryNotFound extends Schema.TaggedError<
  BunBinaryNotFound,
  { readonly brand: unique symbol }
>()("BunBinaryNotFound", {}) {
  override readonly message =
    "No executable Bun installation found on the runner's PATH.";
}

const isExecutable = (mode: number) =>
  [1, 8, 64].some((place) => Math.floor(mode / place) % 2 === 1);

// Why: Node searches a default system path when the child has no PATH.
// Resolve Bun in the runner without forwarding its environment to a child.
/** Finds the absolute path to an executable Bun binary from the runner environment. */
export const resolveBun = Effect.fn("Testing.resolveBun")(function* resolveBun(
  runner?: Readonly<Record<string, string | undefined>>
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = path.sep === "\\";
  const delimiter = windows ? ";" : ":";
  const binary = windows ? "bun.exe" : "bun";

  const searchPath =
    runner === undefined
      ? yield* Config.String("PATH").pipe(
          Config.orElse(() => Config.String("Path")),
          Config.withDefault("")
        )
      : (runner["PATH"] ?? runner["Path"] ?? "");

  for (const directory of searchPath.split(delimiter)) {
    if (!path.isAbsolute(directory)) {
      continue;
    }

    const candidate = path.join(directory, binary);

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

  return yield* BunBinaryNotFound.make();
});
