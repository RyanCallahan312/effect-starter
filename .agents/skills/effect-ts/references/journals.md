# Single-writer journals

Contents: [Commit](#commit-point) · [Faults](#recovery-tests)

## Commit point

For small logs, serialize validation, staging, replacement and publication. Keep admission interruptible. Flush and close the new file before an atomic, same-volume rename. Check the destination still exists at rename entry. Fail sync after a full write and verify unchanged bytes, live state and deliveries before retry and after reopening. The rename commits; pair it with infallible state installation and subscriber wakeup. Recover lost replies by ID.

A scoped temp directory can **die on release** after the rename. Own its removal explicitly: report typed cleanup failures separately, preserve the original outcome, and reclaim abandoned private staging on startup under exclusive ownership. This example creates private files; preserving ACLs and surviving power loss need platform-specific guarantees.

```ts test
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  Number as Num,
  Path,
  PlatformError,
  Ref,
} from "effect";
import { expect } from "vitest";

const replace = Effect.fn("Journal.replace")(function* replace(
  target: string,
  write: (
    file: FileSystem.File
  ) => Effect.Effect<void, PlatformError.PlatformError>,
  install: Effect.Effect<void>,
  onCleanupFailure: Effect.Effect<void> = Effect.logWarning(
    "Journal staging cleanup failed"
  )
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const dir = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory: path.dirname(target) }),
    (folder) =>
      fs
        .remove(folder, { recursive: true })
        .pipe(Effect.catch(() => onCleanupFailure))
  );

  const stage = path.join(dir, "next");

  yield* Effect.scoped(
    Effect.gen(function* writeAndClose() {
      const file = yield* fs.open(stage, { flag: "wx", mode: 0o600 });
      yield* write(file);
      yield* file.sync;
    })
  );

  yield* fs
    .rename(stage, target)
    .pipe(Effect.andThen(install), Effect.uninterruptible);
}, Effect.scoped);

const fault = (method: string) =>
  PlatformError.badArgument({ module: "FileSystem", method });

it.live("keeps the prior state on failure and the receipt after commit", () =>
  Effect.gen(function* retryReplacement() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const target = path.join(dir, "log");
    yield* fs.writeFileString(target, "1\n");
    const head = yield* Ref.make(1);
    const notices = yield* Ref.make(0);
    const bytes = new TextEncoder().encode("1\n2\n");
    const publish = Ref.set(head, 2);

    const save = replace(
      target,
      (f) => f.writeAll(bytes),
      publish,
      Ref.update(notices, Num.increment)
    );

    const partial = fault("writeAll");

    const failed = replace(
      target,
      (f) =>
        f
          .writeAll(bytes.subarray(0, 3))
          .pipe(Effect.andThen(Effect.fail(partial))),
      publish
    );

    const denied = fault("rename");

    const blocked = save.pipe(
      Effect.updateService(FileSystem.FileSystem, (real) =>
        FileSystem.makeNoop({ ...real, rename: () => Effect.fail(denied) })
      )
    );

    for (const [operation, problem] of [
      [failed, partial],
      [blocked, denied],
    ] as const) {
      expect(yield* Effect.flip(operation)).toBe(problem);
      expect(yield* fs.readDirectory(dir)).toEqual(["log"]);
      expect(yield* fs.readFileString(target)).toBe("1\n");
      expect(yield* Ref.get(head)).toBe(1);
    }

    const busy = fault("remove");

    const committed = yield* save.pipe(
      Effect.updateService(FileSystem.FileSystem, (real) =>
        FileSystem.makeNoop({ ...real, remove: () => Effect.fail(busy) })
      ),
      Effect.exit
    );

    expect(Exit.isSuccess(committed)).toBe(true);
    expect(yield* Ref.get(notices)).toBe(1);
    expect(yield* fs.readFileString(target)).toBe("1\n2\n");
    expect(yield* Ref.get(head)).toBe(2);
  }).pipe(Effect.provide(Layer.merge(BunFileSystem.layer, BunPath.layer)))
);
```

## Recovery tests

[Compound failure control](../../../../packages/testing/test/journal.test.ts): inject a second fault in rollback. Inspect bytes and reopen **before retry** with `observeRestart` from `@starter/testing/behavior`. Keep a separate same-process retry test. A fallback truncate in a test covers a bounded failure; persistent I/O errors require a restart protocol that can identify the durable prefix or stop safely.

- For large in-place appends, a complete line can remain after a failed sync **and** failed truncation. Use a durable committed offset or generation, validate the committed prefix and discard only a known uncommitted suffix. Stop admission on uncertain state.
- After a prior commit, inject partial writes, sync, rename and cleanup faults separately. Check the old bytes at the rename boundary. Verify response, staging contents, live state and same-ID retry before reopening. Count actual writes on replay. Interrupt both a queued writer and, separately, the active writer. Inject [`interruptAt`](../../testing/references/effect-native-and-concurrency.md#behavior-probes) after the real rename, before publication. Check the pending reader wakes, replay writes nothing and a second commit preserves both receipts on reopen.
- Put an invalid UTF-8 byte **inside** an otherwise valid terminated record. Start the real app. Require failure before readiness and byte-for-byte preservation including the torn tail.
- Gate persistence. Prove a connected reader receives no event before release with an independent protocol round trip. Then verify the exact event and no duplicates on retry. See [socket delivery](./http.md#websockets).
