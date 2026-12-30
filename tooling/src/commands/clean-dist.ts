import {
  Effect,
  FileSystem,
  Path,
  Redacted,
  Result,
  Runtime,
  Schema,
} from "effect";

import { retryCleanup } from "#runtime/clean-retry";

export class CleanDistError extends Schema.TaggedError<
  CleanDistError,
  { readonly brand: unique symbol }
>()("CleanDistError", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

const defaultRoot = (path: Path.Path) =>
  path.resolve(import.meta.dirname, "../../..");

export const cleanDist = Effect.fn("Tooling.cleanDist")(function* cleanDist(
  targetDir: string | undefined,
  repoRoot?: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const root =
    repoRoot === undefined ? defaultRoot(path) : path.resolve(repoRoot);

  const cwd =
    targetDir === undefined ? path.resolve(".") : path.resolve(targetDir);

  const relative = path.relative(root, cwd);
  const parts = relative.split(path.sep);

  if (
    path.isAbsolute(relative) ||
    parts.includes("..") ||
    parts.length < 2 ||
    (parts[0] !== "apps" && parts[0] !== "packages") ||
    !(yield* fs.exists(path.join(cwd, "package.json")))
  ) {
    return yield* CleanDistError.make({
      message: "Run clean-dist in a package or app directory",
    });
  }

  const output = path.resolve(cwd, "dist");

  const remove = () => fs.remove(output, { force: true, recursive: true });
  const initial = yield* Effect.result(remove());

  if (Result.isSuccess(initial)) {
    return yield* Effect.void;
  }

  return yield* retryCleanup(Redacted.make(initial.failure), remove);
});
