import {
  Console,
  Effect,
  FileSystem,
  Path,
  Redacted,
  Runtime,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";
import { discoverWorkspaces } from "#workspace-discovery";

export class FixFailed extends Schema.TaggedError<
  FixFailed,
  { readonly brand: unique symbol }
>()("FixFailed", {
  message: Schema.String,
  cause: Schema.optional(Schema.Redacted(Schema.Unknown)),
}) {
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

const verificationOwners = Effect.fn("Tooling.fix.verificationOwners")(
  function* verificationOwners(targets: readonly string[]) {
    if (targets.length === 0) {
      return yield* FixFailed.make({
        message: "fix --verify needs at least one workspace directory or file.",
      });
    }

    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const workspaces = yield* Effect.try({
      try: () => discoverWorkspaces(),
      catch: (cause) =>
        FixFailed.make({
          cause: Redacted.make(cause),
          message: "fix --verify could not read workspace manifests.",
        }),
    });

    const root = yield* fs.realPath(".");
    const dirs = new Set<string>();

    for (const target of targets) {
      const resolved = yield* fs.realPath(target).pipe(
        Effect.mapError((cause) =>
          FixFailed.make({
            cause: Redacted.make(cause),
            message: `fix --verify cannot resolve ${target}.`,
          })
        )
      );

      const relative = path.relative(root, resolved).replaceAll("\\", "/");

      const owner = workspaces.find(
        ({ dir }) => relative === dir || relative.startsWith(`${dir}/`)
      );

      if (
        owner?.canVerify !== true ||
        target.startsWith("-") ||
        path.relative(".", target).replaceAll("\\", "/") !== relative
      ) {
        return yield* FixFailed.make({
          message: `fix --verify needs literal paths in a workspace with typecheck and test scripts: ${target}.`,
        });
      }

      dirs.add(owner.dir);
    }

    return [...dirs];
  }
);

const verifyPackages = Effect.fn("Tooling.fix.verifyPackages")(
  function* verifyPackages(dirs: readonly string[]) {
    const tasks = dirs.flatMap((dir) =>
      ["typecheck", "test"].map((script) => ({ dir, script }))
    );

    const results = yield* Effect.forEach(
      tasks,
      Effect.fnUntraced(function* runCheck({ dir, script }) {
        const result = yield* runTool(["--cwd", dir, script]);

        return { name: `${dir} ${script}`, ...result };
      }),
      { concurrency: 2 }
    );

    const failed: string[] = [];

    for (const { code, name, stdout, stderr } of results) {
      if (code === 0) {
        yield* Console.log(`${name}: passed`);
      } else {
        failed.push(name);
        yield* Console.error(
          `${name} exited with code ${code}.\n${stdout}${stderr}`.trimEnd()
        );
      }
    }

    return failed;
  }
);

// Why: run oxfmt before oxlint --fix so long declarations wrap before spacing
// rules insert fixes, then run oxfmt once more to settle the final layout.
export const fixTargets = Effect.fn("Tooling.fix")(
  function* fixTargets(targets: readonly string[], verify: boolean) {
    const dirs = verify ? yield* verificationOwners(targets) : [];
    const firstFormat = yield* runTool(["oxfmt", "--write", ...targets]);

    if (firstFormat.code !== 0) {
      yield* emitOutput(firstFormat.stdout, firstFormat.stderr);

      return yield* FixFailed.make({
        message: `oxfmt --write exited with code ${firstFormat.code}.`,
      });
    }

    const flags = verify ? ["--max-warnings", "0"] : [];
    const lintFix = yield* runTool(["oxlint", "--fix", ...flags, ...targets]);

    const finalFormat = yield* runTool(["oxfmt", "--write", ...targets]);

    if (lintFix.code !== 0) {
      yield* emitOutput(lintFix.stdout, lintFix.stderr);
    }

    if (finalFormat.code !== 0) {
      yield* emitOutput(finalFormat.stdout, finalFormat.stderr);

      return yield* FixFailed.make({
        message: `oxfmt --write exited with code ${finalFormat.code}.`,
      });
    }

    const failures = verify ? yield* verifyPackages(dirs) : [];

    if (lintFix.code !== 0) {
      failures.unshift(`oxlint --fix exited with code ${lintFix.code}`);
    }

    if (failures.length > 0) {
      return yield* FixFailed.make({ message: `${failures.join("; ")}.` });
    }

    if (!verify) {
      yield* emitOutput(finalFormat.stdout, finalFormat.stderr);
    }
  },
  Effect.tapErrorTag("FixFailed", (failure) => Console.error(failure.message))
);
