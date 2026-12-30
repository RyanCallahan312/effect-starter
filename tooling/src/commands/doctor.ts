import { Config, Console, Effect, FileSystem, Option, Path } from "effect";
import { ChildProcess } from "effect/process";

import {
  ToolchainError,
  readCanonicalPins,
  readMiseBun,
} from "#commands/toolchain-sync";
import { childOutput } from "#runtime/child-output";
import { NodeRuntime } from "#runtime/node-runtime";

const MIN_NODE_MAJOR = 24;
const MIN_NODE_MINOR = 13;
const MIN_NODE_PATCH = 1;

export const parseSemver = (raw: string) => {
  const match = /^v?(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)/u.exec(
    raw.trim()
  );

  if (!match?.groups) {
    return Option.none();
  }

  return Option.some({
    major: Number(match.groups["major"]),
    minor: Number(match.groups["minor"]),
    patch: Number(match.groups["patch"]),
  });
};

export const satisfiesNodeFloor = (raw: string): boolean => {
  const parsed = parseSemver(raw);

  if (Option.isNone(parsed)) {
    return false;
  }

  const { major, minor, patch } = parsed.value;

  return (
    major > MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR &&
      (minor > MIN_NODE_MINOR ||
        (minor === MIN_NODE_MINOR && patch >= MIN_NODE_PATCH)))
  );
};

export const isShimPath = (filePath: string): boolean =>
  /[\\/]shims(?:[\\/]|$)/iu.test(filePath) || /\.(?:cmd|bat)$/iu.test(filePath);

const findFirstOnPath = Effect.fn("Doctor.findFirstOnPath")(
  function* findFirstOnPath(
    directories: readonly string[],
    candidates: readonly string[]
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    for (const dir of directories) {
      for (const name of candidates) {
        const file = path.resolve(dir, name);

        if (yield* fs.exists(file)) {
          return Option.some(file);
        }
      }
    }

    return Option.none<string>();
  }
);

const checkBunVersionPins = (
  actual: string,
  pinnedBun: string,
  miseBun: string | null,
  miseFile: string
): readonly string[] => {
  const problems: string[] = [];

  if (miseBun === null) {
    problems.push(
      `mise.toml does not declare [tools] bun = "${pinnedBun}". Run \`bun run toolchain:sync\` to align the toolchain.`
    );
  } else if (miseBun !== pinnedBun) {
    problems.push(
      `Toolchain pins disagree: packageManager requires bun@${pinnedBun} but mise.toml pins bun = "${miseBun}". Run \`bun run toolchain:sync\` to align them.`
    );
  }

  if (actual !== pinnedBun || (miseBun !== null && actual !== miseBun)) {
    const expected =
      miseBun !== null && miseBun !== pinnedBun
        ? `bun@${pinnedBun} (packageManager) and mise.toml bun = "${miseBun}"`
        : `bun@${pinnedBun} (packageManager and mise.toml)`;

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

  if (isShimPath(process.execPath)) {
    problems.push(
      `Bun is executing through a shim path (${process.execPath}). Put the direct Bun install directory first on PATH and spawn Bun via process.execPath.`
    );
  }

  return problems;
};

const checkMiseTrust = Effect.fn("Doctor.checkMiseTrust")(
  function* checkMiseTrust(miseFile: string, directories: readonly string[]) {
    const fs = yield* FileSystem.FileSystem;

    if (!(yield* fs.exists(miseFile))) {
      return Option.none<string>();
    }

    const windows = process.platform === "win32";

    const miseBin = yield* findFirstOnPath(
      directories,
      windows ? ["mise.exe", "mise.cmd", "mise"] : ["mise"]
    );

    if (Option.isNone(miseBin)) {
      return Option.none<string>();
    }

    const result = yield* childOutput(
      ChildProcess.make(miseBin.value, ["trust", "--show"], {
        env: {
          CI: "1",
          MISE_AUTO_INSTALL: "0",
          MISE_NOT_FOUND_AUTO_INSTALL: "0",
        },
        extendEnv: true,
        stdin: "ignore",
      })
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ code: 0, stdout: "", stderr: "" }))
    );

    const output = `${result.stdout}\n${result.stderr}`;

    if (/:\s*untrusted\b/iu.test(output) || /is not trusted\b/iu.test(output)) {
      return Option.some(
        `mise.toml is not trusted in this directory. Run \`mise trust "${miseFile}"\` before running mise commands.`
      );
    }

    return Option.none<string>();
  }
);

const checkNodeFloor = Effect.fn("Doctor.checkNodeFloor")(
  function* checkNodeFloor(hasPath: boolean) {
    if (!hasPath) {
      return {
        version: Option.none<string>(),
        problem: Option.none<string>(),
        advisory: Option.none<string>(),
      };
    }

    const runtime = yield* NodeRuntime.make.pipe(
      Effect.asSome,
      Effect.catchTag("NodeBinaryNotFound", () => Effect.succeedNone)
    );

    if (Option.isNone(runtime)) {
      return {
        version: Option.none<string>(),
        problem: Option.none<string>(),
        advisory: Option.some(
          "Advisory: Node.js >=24.13.1 was not found on PATH (optional for core workspace; required for Stryker, mutant-cafe, and @tanstack/oracles)."
        ),
      };
    }

    const result = yield* childOutput(
      ChildProcess.make(runtime.value.node, ["--version"], {
        stdin: "ignore",
      })
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ code: 1, stdout: "", stderr: "" }))
    );

    const version = result.stdout.trim();

    if (result.code !== 0 || !satisfiesNodeFloor(version)) {
      return {
        version: Option.some(version || "unknown"),
        problem: Option.some(
          `Node.js ${version || "unknown"} (${runtime.value.node}) is below the required floor >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}.`
        ),
        advisory: Option.none<string>(),
      };
    }

    return {
      version: Option.some(version),
      problem: Option.none<string>(),
      advisory: Option.none<string>(),
    };
  }
);

const checkWindowsLongpaths = Effect.fn("Doctor.checkWindowsLongpaths")(
  function* checkWindowsLongpaths(directories: readonly string[]) {
    if (process.platform !== "win32" || directories.length === 0) {
      return Option.none<string>();
    }

    const gitBin = yield* findFirstOnPath(directories, ["git.exe", "git.cmd"]);

    if (Option.isNone(gitBin)) {
      return Option.none<string>();
    }

    const result = yield* childOutput(
      ChildProcess.make(gitBin.value, ["config", "--get", "core.longpaths"], {
        stdin: "ignore",
      })
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ code: 0, stdout: "true", stderr: "" }))
    );

    if (result.stdout.trim().toLowerCase() !== "true") {
      return Option.some(
        "Advisory: Windows git config core.longpaths is not enabled. Run `git config --global core.longpaths true` to prevent long-path errors in worktrees and node_modules."
      );
    }

    return Option.none<string>();
  }
);

export const doctor = Effect.fn("Tooling.doctor")(
  function* doctor() {
    const path = yield* Path.Path;
    const pins = yield* readCanonicalPins();
    const miseBun = yield* readMiseBun();
    const actual = process.versions.bun;

    if (actual === undefined || actual === "") {
      return yield* ToolchainError.make({
        message: "Doctor requires Bun: process.versions.bun is unavailable.",
      });
    }

    const miseFile = path.resolve("mise.toml");

    const problems = [
      ...checkBunVersionPins(actual, pins.bun, miseBun, miseFile),
    ];

    const advisories: string[] = [];
    const windows = path.sep === "\\";
    const delimiter = windows ? ";" : ":";

    const ambientPath = yield* Config.String("PATH").pipe(
      Config.orElse(() => Config.String("Path")),
      Config.withDefault("")
    );

    const directories = ambientPath.split(delimiter).filter(Boolean);

    const firstBun = yield* findFirstOnPath(
      directories,
      windows ? ["bun.exe", "bun.cmd", "bun"] : ["bun"]
    );

    if (Option.isSome(firstBun) && isShimPath(firstBun.value)) {
      advisories.push(
        `Advisory: \`bun\` on PATH resolves to a shim (${firstBun.value}). Prepend "${path.dirname(process.execPath)}" to PATH for direct Bun execution.`
      );
    }

    const miseTrustProblem = yield* checkMiseTrust(miseFile, directories);

    if (Option.isSome(miseTrustProblem)) {
      problems.push(miseTrustProblem.value);
    }

    const nodeCheck = yield* checkNodeFloor(directories.length > 0);

    if (Option.isSome(nodeCheck.problem)) {
      problems.push(nodeCheck.problem.value);
    }

    if (Option.isSome(nodeCheck.advisory)) {
      advisories.push(nodeCheck.advisory.value);
    }

    const longpathsAdvisory = yield* checkWindowsLongpaths(directories);

    if (Option.isSome(longpathsAdvisory)) {
      advisories.push(longpathsAdvisory.value);
    }

    if (problems.length > 0) {
      return yield* ToolchainError.make({ message: problems.join("\n\n") });
    }

    const nodeSummary = Option.isSome(nodeCheck.version)
      ? ` Node ${nodeCheck.version.value} satisfies >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}.`
      : "";

    const lines = [
      `Toolchain doctor passed: Bun ${actual} (${process.execPath}) matches mise.toml bun = "${miseBun ?? pins.bun}" and packageManager bun@${pins.bun}.${nodeSummary}`,
      ...advisories,
    ];

    return yield* Console.log(lines.join("\n"));
  },
  (effect) =>
    effect.pipe(
      Effect.tapErrorTag("ToolchainError", (failure) =>
        Console.error(failure.message)
      )
    )
);
