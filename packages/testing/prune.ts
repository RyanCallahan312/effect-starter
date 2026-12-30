// Why: tsc -b trusts build info even when outputs are missing, and does not
// delete outputs of removed sources. Check the tree before build or cache restore.
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const files = (root: string) =>
  existsSync(root)
    ? readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) =>
          path.relative(root, path.join(entry.parentPath, entry.name))
        )
    : [];

const expected = new Set(
  files("support")
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) =>
      [".js", ".js.map", ".d.ts", ".d.ts.map"].map(
        (suffix) => file.slice(0, -3) + suffix
      )
    )
);

const emitted = files("dist");

if (
  emitted.length !== expected.size ||
  emitted.some((file) => !expected.has(file))
) {
  rmSync(".cache/build.tsbuildinfo", { force: true });
  rmSync("dist", { force: true, recursive: true });
}
