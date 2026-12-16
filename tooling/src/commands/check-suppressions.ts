import { Effect, Path, Runtime, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { NodeRuntime } from "#runtime/node-runtime";

class SuppressionCheckFailed extends Schema.TaggedError<
  SuppressionCheckFailed,
  { readonly brand: unique symbol }
>()("SuppressionCheckFailed", { code: Schema.Int }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

// Compat: TypeScript 7 no longer exposes a standalone source parser. Oxlint's
// in-memory parser requires Node and exposes comments before directive filtering.
export const checkSuppressions = Effect.fn("Tooling.checkSuppressions")(
  function* checkSuppressions(targets: readonly string[]) {
    const { node } = yield* NodeRuntime.make;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const command = ChildProcess.make(
      node,
      [
        path.join(import.meta.dirname, "../runtime/suppression-comments.ts"),
        ...targets,
      ],
      { stdin: "ignore", stdout: "inherit", stderr: "inherit" }
    );

    const code = yield* spawner.exitCode(command);

    if (code !== 0) {
      return yield* new SuppressionCheckFailed({ code });
    }

    return yield* Effect.void;
  }
);
