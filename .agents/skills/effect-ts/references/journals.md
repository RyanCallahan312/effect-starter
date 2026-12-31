# Single-writer journals

Contents: [Commit](#commit-point) · [Faults](#recovery-tests)

## Commit point

For small logs, atomic replacement rewrites the full file and leaves the previous version intact on staging failure. Serialize validation, staging, replacement and publication under one writer permit. Keep admission interruptible. Rebuild from the named file after a process crash. Use a private directory, immutable input bytes, a local filesystem with atomic same-volume replacement and an infallible in-memory `install` (state plus subscriber wakeup). The rename commits. A lost reply can require reconciliation by command ID.

This example creates private files. Preserving prior ACLs and surviving power loss require platform-specific metadata and directory durability guarantees. A post-rename error cannot promise rollback.

```ts test
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, PlatformError, Ref } from "effect";
import { expect } from "vitest";

const replace = Effect.fn("Journal.replace")(function* replace(
  target: string,
  bytes: Uint8Array,
  install: Effect.Effect<void>
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const dir = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(target),
  });

  const stage = path.join(dir, "next");

  yield* Effect.scoped(
    Effect.gen(function* writeAndClose() {
      const file = yield* fs.open(stage, { flag: "wx", mode: 0o600 });
      yield* file.writeAll(bytes);
      yield* file.sync;
    })
  );

  yield* fs
    .rename(stage, target)
    .pipe(Effect.andThen(install), Effect.uninterruptible);
}, Effect.scoped);

it.live("preserves the old file and live state on failure, then retries", () =>
  Effect.gen(function* retryReplacement() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const target = path.join(dir, "log");
    yield* fs.writeFileString(target, "1\n");
    const head = yield* Ref.make(1);
    const bytes = new TextEncoder().encode("1\n2\n");
    const save = replace(target, bytes, Ref.set(head, 2));

    const fault = PlatformError.badArgument({
      module: "FileSystem",
      method: "rename",
    });

    const rejected = save.pipe(
      Effect.updateService(FileSystem.FileSystem, (service) =>
        FileSystem.makeNoop({ ...service, rename: () => Effect.fail(fault) })
      )
    );

    expect(yield* Effect.flip(rejected)).toBe(fault);
    expect(yield* fs.readDirectory(dir)).toEqual(["log"]);
    expect(yield* fs.readFileString(target)).toBe("1\n");
    expect(yield* Ref.get(head)).toBe(1);

    yield* save;
    expect(yield* fs.readFileString(target)).toBe("1\n2\n");
    expect(yield* Ref.get(head)).toBe(2);
  }).pipe(Effect.provide(Layer.merge(BunFileSystem.layer, BunPath.layer)))
);
```

## Recovery tests

- For large in-place appends, a complete line can remain after a failed sync **and** failed truncation. Use a durable committed offset or generation, validate the committed prefix and discard only a known uncommitted suffix. Stop admission on uncertain state.
- Inject partial writes, failed sync and rollback failure after a prior commit. Check the caller's result, live state, retry in the same process and recovery from disk. Interrupt a queued writer before releasing its predecessor.
- Gate persistence. Prove a connected reader receives no event before release with an independent protocol round trip. Then verify the exact event and no duplicates on retry. See [socket delivery](./http.md#websockets).
