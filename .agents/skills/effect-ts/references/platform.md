# Platform I/O, processes and encoding

Contents: [Services](#choose) · [Processes](#rules) · [Files](#file-publication-and-journals)

## Choose

Capture `FileSystem.FileSystem`, `Path.Path` or `ChildProcessSpawner.ChildProcessSpawner` in the [adapter factory](./services-layers.md#colocate-a-capability). Provide `@effect/platform-bun` in the app. Use `effect/encoding` for `Yaml`, `Zip`, `Hex`; `Bytes` for binary data. Map `PlatformError` to a typed error with a [redacted cause](../SKILL.md#boundary-rules).

## Rules

Use `ChildProcess.make(cmd, args, options)` from `effect/process`. Keep arguments separate. Use platform services instead of direct `node:fs`, `node:child_process` or `Bun.spawn`. `spawner.string` collects text without checking exit. Scope the handle and drain both pipes while waiting for exit.

```ts test
import { expect, it } from "@effect/vitest";
import {
  Context,
  Data,
  Effect,
  Layer,
  Redacted,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class GitError extends Schema.TaggedError<
  GitError,
  { readonly brand: unique symbol }
>()("GitError", {
  cause: Schema.Redacted(Schema.Unknown),
}) {}

const make = Effect.gen(function* makeGit() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return {
    headSha: Effect.fn("Git.headSha")(
      function* headSha() {
        const command = ChildProcess.make("git", ["rev-parse", "HEAD"]);
        const handle = yield* spawner.spawn(command);

        const { exitCode, stdout, stderr } = yield* Effect.all(
          {
            exitCode: handle.exitCode,
            stdout: handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            stderr: handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          },
          { concurrency: 3 }
        );

        if (exitCode !== 0) {
          return yield* Effect.fail({ exitCode, stderr });
        }

        return stdout.trim();
      },
      Effect.scoped,
      Effect.mapError((cause) => GitError.make({ cause: Redacted.make(cause) }))
    ),
  };
});

export class Git extends Context.Service<Git, Effect.Success<typeof make>>()(
  "app/Git"
) {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}

it.effect("rejects HEAD printed by an unborn repository", () =>
  Effect.gen(function* testHeadSha() {
    const code = ChildProcessSpawner.ExitCode(128);

    const { Exited } = Data.taggedEnum<ChildProcessSpawner.ExitStatus>();

    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(code),
          exitStatus: Effect.succeed(Exited({ code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.succeed("HEAD\n")),
          stderr: Stream.encodeText(
            Stream.succeed("fatal: unknown revision\n")
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        })
      )
    );

    const git = yield* Git.make.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
    );

    const error = yield* Effect.flip(git.headSha());
    expect(error).toBeInstanceOf(GitError);
    expect(Redacted.isRedacted(error.cause)).toBe(true);
  })
);
```

## File publication and journals

- `yield* fs.open(path, options)` is scoped. Stage on the destination filesystem. Hard-link for create-only; rename for replacement. Apply the required permission bits before publication, with an explicit policy for special bits.
- At the final `link`/`rename`, publish a competing winner or inspect the old destination. Catch a second check-then-rename or early unlink. Assert bytes, mode and cleanup. See [SQLite file ownership](./sqlite.md#file-ownership).
- Strict UTF-8: decode bytes with `new TextDecoder("utf-8", { fatal: true })` inside `Effect.try`; encode with `new TextEncoder().encode(text)`. `Stream.decodeText` permits replacement. Keep platform codecs in the adapter when a library lacks web globals.
- Serialize appends. Keep the wait interruptible; protect the commit and state handoff. Save the previous byte offset, `yield* file.writeAll(bytes)`, `yield* file.sync`, then publish. On failure, truncate to the saved offset and sync the rollback. If that also fails, stop admitting writes. Recovery needs durable evidence of the committed prefix; a complete line alone cannot prove success.
- Start with committed data. Inject a partial write, failed sync and failed rollback. Interrupt both during the write and while queued. Reopen after each; check the original prefix, subsequent appends and acknowledgements.
