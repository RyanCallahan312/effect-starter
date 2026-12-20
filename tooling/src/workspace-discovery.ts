import { Schema } from "effect";

import { workspaceFiles } from "../workspace-files.ts";

const readRoot = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      workspaces: Schema.Array(Schema.NonEmptyString),
    })
  )
);

const readPackage = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.NonEmptyString,
      scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    })
  )
);

export const workspacePatterns = (root = ".") =>
  readRoot(workspaceFiles(root).read("package.json")).workspaces.map(
    (pattern) =>
      pattern.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "")
  );

const kindOf = (dir: string) => {
  if (dir === "tooling") {
    return "tooling";
  }

  return dir.startsWith("apps/") ? "app" : "library";
};

export const discoverWorkspaces = (
  root = ".",
  patterns: readonly string[] = workspacePatterns(root)
) => {
  const files = workspaceFiles(root);
  const manifests = files.manifests(patterns);

  return [...new Set(manifests)].map((file) => {
    const dir = file.slice(0, -"/package.json".length);
    const { name, scripts } = readPackage(files.read(file));
    const sourceRoots = [`${dir}/src`, `${dir}/support`].filter(files.exists);

    return {
      name,
      dir,
      kind: kindOf(dir),
      hasBuild: scripts?.["build"] !== undefined,
      sourceRoots,
      hasTests: files.exists(`${dir}/vitest.config.ts`),
      hasProject: files.exists(`${dir}/tsconfig.json`),
    };
  });
};
