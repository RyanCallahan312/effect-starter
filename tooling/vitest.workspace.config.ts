import { defineConfig } from "vitest/config";

import { discoverWorkspaces } from "./src/workspace-discovery.ts";
import { artifactTests, shared } from "./vitest.config.ts";

export default defineConfig({
  envDir: false,
  test: {
    pool: "forks",
    projects: [
      ...discoverWorkspaces().flatMap(({ dir, kind, hasTests }) =>
        kind !== "tooling" && hasTests ? [`${dir}/vitest.config.ts`] : []
      ),
      {
        extends: true,
        test: {
          ...shared,
          name: "artifacts",
          include: artifactTests,
        },
      },
    ],
  },
});
