import { Console, Effect, Path } from "effect";

import {
  ToolchainError,
  readCanonicalPins,
  readMiseBun,
} from "#commands/toolchain-sync";

export const doctor = Effect.fn("Tooling.doctor")(
  function* doctor() {
    const path = yield* Path.Path;
    const pins = yield* readCanonicalPins();
    const miseBun = yield* readMiseBun();
    const actual = process.versions.bun;

    if (actual === undefined || actual === "") {
      return yield* new ToolchainError({
        message: "Doctor requires Bun: process.versions.bun is unavailable.",
      });
    }

    const problems: string[] = [];

    if (miseBun === null) {
      problems.push(
        `mise.toml does not declare [tools] bun = "${pins.bun}". Run \`bun run toolchain:sync\` to align the toolchain.`
      );
    } else if (miseBun !== pins.bun) {
      problems.push(
        `Toolchain pins disagree: packageManager requires bun@${pins.bun} but mise.toml pins bun = "${miseBun}". Run \`bun run toolchain:sync\` to align them.`
      );
    }

    const runtimeMismatch =
      actual !== pins.bun || (miseBun !== null && actual !== miseBun);

    if (runtimeMismatch) {
      const miseFile = path.resolve("mise.toml");

      const expected =
        miseBun !== null && miseBun !== pins.bun
          ? `bun@${pins.bun} (packageManager) and mise.toml bun = "${miseBun}"`
          : `bun@${pins.bun} (packageManager and mise.toml)`;

      problems.push(
        [
          `Bun runtime mismatch: running Bun ${actual} (${process.execPath}), but this workspace requires ${expected}.`,
          "Git worktrees carry their own mise.toml, so trust this worktree's config before rerunning:",
          `  mise trust "${miseFile}"`,
          "  mise install",
          "  mise exec -- bun --version",
          "Then run commands through mise, or put the directory reported by `mise which bun` first on PATH.",
          "If packageManager and mise.toml disagree, run `bun run toolchain:sync` first.",
        ].join("\n")
      );
    }

    if (problems.length > 0) {
      return yield* new ToolchainError({ message: problems.join("\n\n") });
    }

    return yield* Console.log(
      `Toolchain doctor passed: Bun ${actual} matches mise.toml bun = "${miseBun ?? pins.bun}" and packageManager bun@${pins.bun}.`
    );
  },
  (effect) =>
    effect.pipe(
      Effect.tapErrorTag("ToolchainError", (failure) =>
        Console.error(failure.message)
      )
    )
);
