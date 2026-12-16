import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  test: {
    include: [".agents/skills/effect-ts/scripts/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
