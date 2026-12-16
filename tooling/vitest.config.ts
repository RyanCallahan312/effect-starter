import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  test: {
    fileParallelism: false,
    include: [
      "tooling/{test,oracles,mutation}/**/*.test.ts",
      "turbo/generators/**/*.test.ts",
    ],
    setupFiles: ["packages/testing/support/setup.ts"],
    testTimeout: 60_000,
  },
});
