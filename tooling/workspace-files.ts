import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";

export const workspaceRoot: string = path.resolve(import.meta.dirname, "..");

// Why: Oxlint and Vitest evaluate their configuration synchronously, including under Node.
export const workspaceFiles = (root: string) => ({
  read: (file: string) => readFileSync(path.join(root, file), "utf-8"),
  exists: (file: string) => existsSync(path.join(root, file)),
  manifests: (patterns: readonly string[]) =>
    globSync(
      patterns.map((pattern) => `${pattern}/package.json`),
      { cwd: root }
    )
      .map((file) => file.replaceAll("\\", "/"))
      .toSorted(),
});
