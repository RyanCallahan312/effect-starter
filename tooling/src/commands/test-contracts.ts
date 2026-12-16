import { devNull } from "node:os";

import { main } from "#commands/run-vitest";
import { runMainStderr } from "#runtime/runtime-stderr";

runMainStderr(
  main(
    ["--config", "tooling/vitest.config.ts", ...Bun.argv.slice(2)],
    {
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    },
    new URL("../../../", import.meta.url)
  )
);
