import { defineConfig } from "vitest/config";

import { shared } from "./vitest.config.ts";

export default defineConfig({
  envDir: false,
  test: {
    ...shared,
    name: "generators",
    include: ["turbo/generators/**/*.test.ts"],
    maxWorkers: 8,
  },
});
