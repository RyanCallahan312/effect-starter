import { Effect, FileSystem, Path, Schema } from "effect";

import { repoRoot } from "./helpers.ts";

class OutsideRepository extends Schema.TaggedError<
  OutsideRepository,
  { readonly brand: unique symbol }
>()("OutsideRepository", { parent: Schema.String }) {}

export const scopedTransientDir = Effect.fn("Contracts.scopedTransientDir")(
  function* scopedTransientDir(directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* repoRoot();
    const parent = path.resolve(directory);
    const relative = path.relative(root, parent);

    if (path.isAbsolute(relative) || relative.split(path.sep).includes("..")) {
      return yield* OutsideRepository.make({ parent });
    }

    let current = root;

    for (const part of relative.split(path.sep).filter(Boolean)) {
      const dir = path.join(current, part);
      current = dir;

      // Why: another worker may be between checking a workspace or cache
      // parent and allocating its own child, even when the parent is empty.
      if (path.dirname(dir) === root || part === ".cache") {
        yield* fs.makeDirectory(dir, { recursive: true });
        continue;
      }

      // Invariant: own only directories this scope created. Non-recursive removal
      // atomically preserves siblings added before the scope closes.
      yield* Effect.acquireRelease(
        fs.makeDirectory(dir).pipe(
          Effect.as(true),
          Effect.catchReason("PlatformError", "AlreadyExists", () =>
            Effect.succeed(false)
          )
        ),
        (created) =>
          created
            ? fs.remove(dir, { force: true }).pipe(
                Effect.catchReason(
                  "PlatformError",
                  "DirectoryNotEmpty",
                  () => Effect.void
                ),
                Effect.orDie
              )
            : Effect.void
      );
    }

    return yield* fs.makeTempDirectoryScoped({
      directory: parent,
      prefix: "contract-fixture-",
    });
  }
);
