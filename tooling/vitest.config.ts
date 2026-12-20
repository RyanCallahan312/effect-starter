import { defineConfig } from "vitest/config";

export const artifactTests = ["tooling/test/package.test.ts"];

export const shared = {
  setupFiles: ["packages/testing/support/setup.ts"],
  testTimeout: 60_000,
};

export default defineConfig({
  envDir: false,
  test: {
    ...shared,
    maxWorkers: 8,
    projects: [
      {
        extends: true,
        test: {
          name: "contracts",
          maxConcurrency: 2,
          sequence: { concurrent: true },
          include: ["tooling/{test,oracles,mutation}/**/*.test.ts"],
          exclude: artifactTests,
        },
      },
      {
        extends: true,
        test: {
          name: "artifacts",
          include: artifactTests,
          // Invariant: workspace fixtures must close before Bun scans for packages.
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
