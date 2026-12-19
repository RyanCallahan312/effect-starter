import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import { runVitestCli } from "#commands/run-vitest";
import { runMainStderr } from "#runtime/runtime-stderr";

const devNull = process.platform === "win32" ? "\\\\.\\nul" : "/dev/null";

runMainStderr(
  runVitestCli(
    ["--config", "tooling/vitest.config.ts"],
    {
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    },
    new URL("../../../", import.meta.url)
  ).pipe(Effect.provide(BunServices.layer))
);
