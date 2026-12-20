import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

import { projectIgnores } from "./tooling/src/ignores.ts";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [...ultracite.ignorePatterns, ...projectIgnores],
});
