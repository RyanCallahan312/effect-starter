import { BunServices } from "@effect/platform-bun";
import { Config, Effect, Stdio } from "effect";

import { runVitestCli } from "#commands/run-vitest";
import { runMainStderr } from "#runtime/runtime-stderr";

const devNull = process.platform === "win32" ? "\\\\.\\nul" : "/dev/null";

runMainStderr(
  Effect.gen(function* testContracts() {
    const args = yield* (yield* Stdio.Stdio).args;

    const turbo = yield* Config.String("TURBO_HASH").pipe(
      Config.withDefault("")
    );

    // Why: Turbo has already run test:contracts before the unfiltered test task.
    const project =
      turbo !== "" && args.length === 0 ? ["--project", "artifacts"] : [];

    const explicitConfig =
      args[0] === "--config" &&
      (args[1] === "tooling/vitest.workspace.config.ts" ||
        args[1] === "tooling/vitest.generators.config.ts");

    yield* runVitestCli(
      explicitConfig
        ? []
        : ["--config", "tooling/vitest.config.ts", ...project],
      {
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
      },
      new URL("../../../", import.meta.url)
    );
  }).pipe(Effect.provide(BunServices.layer))
);
