import {
  Console,
  Effect,
  FileSystem,
  Option,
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

const hints = Effect.fn("Tooling.fix.hints")(function* hints(
  output: string,
  diagnose: boolean
) {
  if (diagnose && output.includes("anti-slop(require-readable-spacing)")) {
    yield* Console.error(
      "Spacing: run bun run fix <paths> to insert structural blank lines."
    );
  }

  if (output.includes("strict(no-name-comparison)")) {
    yield* Console.error(
      "Names: use the owner predicate or model the closed set with Schema.Literals and an exhaustive Match."
    );
  }

  if (/\bTS377030\b/u.test(output)) {
    yield* Console.error(
      "Effect: Trace the first unknown or any channel. Map boundary failures to a tagged error and keep requirements specific to service identifiers."
    );
  }
});

const typecheckManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.Struct({
        typecheck: Schema.String.check(Schema.isPattern(/\S/u)),
      }),
    })
  )
);

const verificationOwners = Effect.fn("Tooling.fix.verificationOwners")(
  function* verificationOwners(targets: readonly string[], diagnose: boolean) {
    const command = diagnose ? "fix --diagnose" : "fix --verify";
    const scripts = diagnose ? "typecheck" : "typecheck and test";

    if (targets.length === 0) {
      return yield* FixFailed.make({
        message: `${command} needs at least one workspace directory or file.`,
      });
    }

    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const workspaces = yield* Effect.try({
      try: () =>
        discoverWorkspaces().toSorted((a, b) => b.dir.length - a.dir.length),
      catch: (cause) =>
        FixFailed.make({
          cause: Redacted.make(cause),
          message: `${command} could not read workspace manifests.`,
        }),
    });

    const root = yield* fs.realPath(".");
    const dirs = new Set<string>();

    for (const target of targets) {
      const resolved = yield* fs.realPath(target).pipe(
        Effect.mapError((cause) =>
          FixFailed.make({
            cause: Redacted.make(cause),
            message: `${command} cannot resolve ${target}.`,
          })
        )
      );

      const relative = path.relative(root, resolved).replaceAll("\\", "/");

      const owner = workspaces.find(
        ({ dir }) => relative === dir || relative.startsWith(`${dir}/`)
      );

      if (
        !owner ||
        target.startsWith("-") ||
        path.relative(".", target).replaceAll("\\", "/") !== relative
      ) {
        return yield* FixFailed.make({
          message: `${command} needs literal paths inside a workspace: ${target}.`,
        });
      }

      if (!owner.canVerify && !dirs.has(owner.dir)) {
        const manifest = yield* fs.readFileString(
          path.join(owner.dir, "package.json")
        );

        if (!diagnose || Option.isNone(typecheckManifest(manifest))) {
          return yield* FixFailed.make({
            message: `${command} requires package scripts (${scripts}) in ${owner.dir}.`,
          });
        }
      }

      dirs.add(owner.dir);
    }

    return [...dirs];
  }
);

const verifyPackages = Effect.fn("Tooling.fix.verifyPackages")(
  function* verifyPackages(dirs: readonly string[], diagnose: boolean) {
    const scripts = diagnose ? ["typecheck"] : ["typecheck", "test"];

    const tasks = dirs.flatMap((dir) =>
      scripts.map((script) => ({ dir, script }))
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
        yield* hints(stdout + stderr, diagnose);
        yield* Console.error(
          `${name} exited with code ${code}.\n${stdout}${stderr}`.trimEnd()
        );
      }
    }

    return failed;
  }
);

const format = Effect.fn("Tooling.fix.format")(function* format(
  targets: readonly string[]
) {
  const result = yield* runTool(["oxfmt", "--write", ...targets]);

  if (result.code !== 0) {
    yield* emitOutput(result.stdout, result.stderr);

    return yield* FixFailed.make({
      message: `oxfmt --write exited with code ${result.code}.`,
    });
  }
});

const lintTargets = Effect.fn("Tooling.fix.lintTargets")(function* lintTargets(
  targets: readonly string[],
  verify: boolean,
  diagnose: boolean
) {
  const flags = verify || diagnose ? ["--max-warnings", "0"] : [];
  const failures = new Set<string>();

  // Why: a native fix can lengthen a binding so Oxfmt wraps it and creates a
  // new spacing violation. Allow two safe passes, then only report leftovers.
  for (const pass of [1, 2, 3]) {
    const readOnly = diagnose || pass === 3;
    const action = readOnly ? ["oxlint"] : ["oxlint", "--fix"];
    const lint = yield* runTool([...action, ...flags, ...targets]);

    if (lint.code !== 0) {
      failures.add(`${action.join(" ")} exited with code ${lint.code}`);
      yield* hints(lint.stdout + lint.stderr, diagnose);
      yield* emitOutput(lint.stdout, lint.stderr);
    }

    if (readOnly) {
      break;
    }

    const layout = yield* runTool(["oxfmt", "--check", ...targets]);

    if (layout.code === 0) {
      if (!verify && failures.size === 0) {
        yield* emitOutput(layout.stdout, layout.stderr);
      }

      break;
    }

    // Invariant: Oxfmt exits 1 for a formatting difference, 2 for tool errors.
    if (layout.code !== 1) {
      yield* emitOutput(layout.stdout, layout.stderr);

      return yield* FixFailed.make({
        message: `oxfmt --check exited with code ${layout.code}.`,
      });
    }

    yield* format(targets);
  }

  return [...failures];
});

// Why: wrap long declarations before Oxlint computes structural spacing.
export const fixTargets = Effect.fn("Tooling.fix")(
  function* fixTargets(
    targets: readonly string[],
    verify: boolean,
    diagnoseOnly?: boolean
  ) {
    const diagnose = diagnoseOnly === true;

    if (verify && diagnose) {
      return yield* FixFailed.make({
        message: "fix --verify and --diagnose cannot be combined.",
      });
    }

    const checking = verify || diagnose;
    const dirs = checking ? yield* verificationOwners(targets, diagnose) : [];

    if (!diagnose) {
      yield* format(targets);
    }

    const failures = yield* lintTargets(targets, verify, diagnose);

    if (checking) {
      failures.push(...(yield* verifyPackages(dirs, diagnose)));
    }

    if (failures.length > 0) {
      return yield* FixFailed.make({ message: `${failures.join("; ")}.` });
    }
  },
  Effect.tapErrorTag("FixFailed", (failure) => Console.error(failure.message))
);
