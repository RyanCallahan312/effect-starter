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

- `yield* fs.open(path, options)` is scoped. Stage on the destination filesystem. Own the temp directory via `fs.makeTempDirectoryScoped` **before** opening a file inside it. Close the staged handle before publication. Hard-link for create-only; rename for replacement. Apply required permission bits first and define a policy for special bits.
- At `link`/`rename`, create a competing winner or inspect the old destination. Assert bytes, mode and cleanup even if staging fails. See [SQLite ownership](./sqlite.md#file-ownership).
- Strict UTF-8: `new TextDecoder("utf-8", { fatal: true }).decode(bytes)` in `Effect.try`. `Stream.decodeText` permits replacement. Use `new TextEncoder().encode(text)` in the platform adapter; portable libraries lack web globals.
- [Single-writer journals](./journals.md): atomically replace a staged and synced file, or maintain a durable commit boundary. A rejected append can survive failed truncation. Block persistence and check subscribers before and after release.
