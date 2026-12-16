#!/usr/bin/env bun
import nodePath from "node:path";

import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  markdownBlocks,
  markdownFiles,
  repoRoot,
  runCheck,
  SkillError,
} from "./_shared.ts";

const packagesRoot = nodePath.join(repoRoot, "packages");

const runTool = (name: string, args: string[]) =>
  ChildProcess.make(process.execPath, ["run", name, ...args], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });

const platformImport =
  /\b(?:from\s*|import\s*\(?\s*)["'](?:@effect\/platform-bun(?:\/|["'])|node:|bun["':/])/u;

const invalidExample = (message: string) =>
  new SkillError({ message: `typecheck-examples: ${message}` });

const checkExamples = Effect.gen(function* checkExamples() {
  const { join, basename, relative } = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const { files: documents } = yield* markdownFiles();
  const examples: { filename: string; code: string; platform: boolean }[] = [];

  for (const { source, markdown } of documents) {
    for (const block of markdownBlocks(markdown)) {
      if (
        block.kind !== "fence" ||
        !/^(?:ts|typescript|mts|tsx)(?:\s|$)/iu.test(block.info)
      ) {
        continue;
      }

      if (!block.closed) {
        return yield* invalidExample(
          `${source}:${block.line - 1} unclosed TypeScript fence`
        );
      }

      const test = block.info.split(/\s+/u).includes("test");
      const extension = /^tsx\b/iu.test(block.info) ? ".tsx" : ".ts";

      const stem = basename(source, ".md")
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "-");

      const name = `${stem}-line-${block.line}-${examples.length}`;
      examples.push({
        code: block.text,
        platform: test || platformImport.test(block.text),
        filename: test
          ? `test/${name}.test${extension}`
          : `src/${name}${extension}`,
      });
    }
  }

  if (examples.length === 0) {
    return yield* invalidExample("no TypeScript examples found");
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // Why: packages/* activates source and test overrides; .cache skips both checks.
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: packagesRoot,
    prefix: "effect-skill-examples-",
  });

  yield* fs.makeDirectory(join(directory, "src"));
  yield* fs.makeDirectory(join(directory, "test"));

  for (const example of examples) {
    yield* fs.writeFileString(
      join(directory, example.filename),
      `${example.code}\n`
    );
  }

  const baseConfigPath = join(repoRoot, "tsconfig.base.json");

  const writeTsconfig = (path: string, files: string[], platform: boolean) =>
    fs.writeFileString(
      path,
      JSON.stringify(
        {
          extends: baseConfigPath,
          compilerOptions: {
            composite: false,
            incremental: false,
            noEmit: true,
            rootDir: directory,
            jsx: "preserve",
            moduleDetection: "force",
            types: platform ? ["bun"] : [],
          },
          files,
        },
        null,
        2
      )
    );

  const files = examples.map((example) => example.filename);
  const paths = files.map((file) => relative(repoRoot, join(directory, file)));
  yield* writeTsconfig(
    join(directory, "tsconfig.json"),
    files,
    examples.some((example) => example.platform)
  );

  const run = Effect.fnUntraced(function* run(name: string, args: string[]) {
    const code = yield* spawner.exitCode(runTool(name, args));

    if (code !== 0) {
      return yield* invalidExample(`${name} failed with exit code ${code}`);
    }

    return yield* Effect.void;
  });

  yield* run("tooling", ["check-suppressions", ...paths]);

  for (const batch of ["portable", "platform"]) {
    const platform = batch === "platform";
    const group = examples.filter((example) => example.platform === platform);

    if (!group.length) {
      continue;
    }

    const config = join(directory, `tsconfig-${batch}.json`);
    yield* writeTsconfig(
      config,
      group.map((example) => example.filename),
      platform
    );
    yield* run("tsc", ["--project", config]);
  }

  yield* run("oxlint", [
    "--config",
    "oxlint.config.ts",
    "--no-ignore",
    "--max-warnings",
    "0",
    ...paths,
  ]);

  if (
    process.argv.includes("--test") &&
    files.some((file) => file.startsWith("test/"))
  ) {
    // Why: Restrict discovery to this run while retaining the shared log checks.
    const vitestConfig = join(directory, "vitest.config.mjs");
    yield* fs.writeFileString(
      vitestConfig,
      'export default { envDir: false, test: { include: ["test/*.test.{ts,tsx}"], setupFiles: ["../testing/support/setup.ts"] } }\n'
    );

    yield* run("strict-vitest", [
      "--root",
      directory,
      "--config",
      vitestConfig,
    ]);
  }

  return `typecheck-examples: ${examples.length} isolated TypeScript example(s) compile and pass Oxlint`;
});

runCheck(Effect.scoped(checkExamples));
