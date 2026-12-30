import { Console, Effect, Runtime, Schema } from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";

export class FixFailed extends Schema.TaggedError<
  FixFailed,
  { readonly brand: unique symbol }
>()("FixFailed", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

const runTool = Effect.fn("Tooling.fix.runTool")(function* runTool(
  args: readonly string[]
) {
  return yield* childOutput(
    ChildProcess.make(process.execPath, ["run", ...args], { stdin: "ignore" })
  );
});

const emitOutput = Effect.fn("Tooling.fix.emitOutput")(function* emitOutput(
  stdout: string,
  stderr: string
) {
  if (stdout.trim().length > 0) {
    yield* Console.log(stdout.trimEnd());
  }

  if (stderr.trim().length > 0) {
    yield* Console.error(stderr.trimEnd());
  }
});

// Why: run oxfmt before oxlint --fix so long declarations wrap before spacing
// rules insert fixes, then run oxfmt once more to settle the final layout.
export const fixTargets = Effect.fn("Tooling.fix")(
  function* fixTargets(targets: readonly string[]) {
    const firstFormat = yield* runTool(["oxfmt", "--write", ...targets]);

    if (firstFormat.code !== 0) {
      yield* emitOutput(firstFormat.stdout, firstFormat.stderr);

      return yield* FixFailed.make({
        message: `oxfmt --write exited with code ${firstFormat.code}.`,
      });
    }

    const lintFix = yield* runTool(["oxlint", "--fix", ...targets]);
    const finalFormat = yield* runTool(["oxfmt", "--write", ...targets]);

    if (lintFix.code !== 0) {
      yield* emitOutput(lintFix.stdout, lintFix.stderr);

      return yield* FixFailed.make({
        message: `oxlint --fix exited with code ${lintFix.code}.`,
      });
    }

    if (finalFormat.code !== 0) {
      yield* emitOutput(finalFormat.stdout, finalFormat.stderr);

      return yield* FixFailed.make({
        message: `oxfmt --write exited with code ${finalFormat.code}.`,
      });
    }

    yield* emitOutput(finalFormat.stdout, finalFormat.stderr);
  },
  Effect.tapErrorTag("FixFailed", (failure) => Console.error(failure.message))
);
