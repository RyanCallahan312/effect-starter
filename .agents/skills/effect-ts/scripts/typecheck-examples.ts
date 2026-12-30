#!/usr/bin/env bun

import {
  Clock,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  markdownBlocks,
  markdownFiles,
  repoRoot,
  runCheck,
  SkillError,
} from "./_shared.ts";

const ownerMarkerName = ".effect-skill-examples-owner";
const ownerMarkerContent = "effect-skill-examples\n";
const staleRunAgeMs = Duration.toMillis(Duration.days(1));

const encodeJsonString = Schema.encodeSync(
  Schema.fromJsonString(Schema.String)
);

const encodePrettyJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Json, { space: 2 })
);

const oxlintConfigSource = (configImport: string, root: string) =>
  `import config from ${encodeJsonString(configImport)};

const repoRoot = ${encodeJsonString(root)};

export default {
  ...config,
  ignorePatterns: (config.ignorePatterns ?? []).filter(
    (pattern) => pattern !== "**/.cache" && pattern !== "**/.cache/**"
  ),
  jsPlugins: (config.jsPlugins ?? []).map((plugin) =>
    typeof plugin === "string" && plugin.startsWith("./")
      ? repoRoot + "/" + plugin.slice(2)
      : plugin
  ),
};
`;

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
  SkillError.make({ message: `typecheck-examples: ${message}` });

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

  const sweepStaleRuns = Effect.fnUntraced(function* sweepStaleRuns(
    root: string
  ) {
    const entries = yield* fs
      .readDirectoryEntries(root)
      .pipe(Effect.orElseSucceed(() => []));

    const cutoff = (yield* Clock.currentTimeMillis) - staleRunAgeMs;

    for (const entry of entries) {
      if (entry.type !== "Directory") {
        continue;
      }

      const candidate = join(root, entry.name);
      const directoryInfo = yield* fs.lstat(candidate).pipe(Effect.option);

      if (
        Option.isNone(directoryInfo) ||
        directoryInfo.value.type !== "Directory"
      ) {
        continue;
      }

      const markerPath = join(candidate, ownerMarkerName);
      const markerInfo = yield* fs.lstat(markerPath).pipe(Effect.option);

      if (Option.isNone(markerInfo) || markerInfo.value.type !== "File") {
        continue;
      }

      const marker = yield* fs.readFileString(markerPath).pipe(Effect.option);

      if (Option.isNone(marker) || marker.value !== ownerMarkerContent) {
        continue;
      }

      const directoryMtime = directoryInfo.value.mtime;
      const markerMtime = markerInfo.value.mtime;

      if (Option.isNone(directoryMtime) || Option.isNone(markerMtime)) {
        continue;
      }

      // Why: only sweeps crashed runs far past any legitimate execution time.
      const newestActivity = Math.max(
        directoryMtime.value.getTime(),
        markerMtime.value.getTime()
      );

      if (newestActivity >= cutoff) {
        continue;
      }

      yield* fs
        .remove(candidate, { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
  });

  const examplesCacheRoot = join(repoRoot, ".cache", "effect-skill-examples");
  yield* fs.makeDirectory(examplesCacheRoot, { recursive: true });
  yield* sweepStaleRuns(examplesCacheRoot);

  const directory = yield* fs.makeTempDirectoryScoped({
    directory: examplesCacheRoot,
    prefix: "run-",
  });

  yield* fs.writeFileString(
    join(directory, ownerMarkerName),
    ownerMarkerContent
  );

  // Why: a package-shaped subtree matches workspace Oxlint presets from the
  // run-local config without rewriting the root config's globs.
  const projectDirectory = join(directory, "packages", "effect-skill-examples");
  yield* fs.makeDirectory(join(projectDirectory, "src"), { recursive: true });
  yield* fs.makeDirectory(join(projectDirectory, "test"), { recursive: true });

  for (const example of examples) {
    yield* fs.writeFileString(
      join(projectDirectory, example.filename),
      `${example.code}\n`
    );
  }

  const baseConfigPath = join(repoRoot, "tsconfig.base.json");

  const writeTsconfig = (path: string, files: string[], platform: boolean) =>
    fs.writeFileString(
      path,
      encodePrettyJson({
        extends: baseConfigPath,
        compilerOptions: {
          composite: false,
          incremental: false,
          noEmit: true,
          rootDir: projectDirectory,
          jsx: "preserve",
          moduleDetection: "force",
          types: platform ? ["bun"] : [],
          plugins: [
            {
              name: "@effect/language-service",
              allowedExperimentalApis: ["effect/ui"],
              barrelImportPackages: ["effect", "@effect/*"],
              namespaceImportPackages: [],
              pipeableMinArgCount: 3,
              diagnosticSeverity: {
                deterministicKeys: "off",
                forLoopPushToForEach: "error",
                mapMapErrorToMapBoth: "error",
                missedPipeableOpportunity: "error",
                newSchemaClass: "error",
                preferBarrelImport: "error",
                preferEffectNumber: "error",
                provideMergeAllToArray: "error",
                unnecessaryArrowBlock: "error",
              },
            },
          ],
        },
        files,
      })
    );

  const files = examples.map((example) => example.filename);

  const paths = files.map((file) =>
    relative(repoRoot, join(projectDirectory, file))
  );

  yield* writeTsconfig(
    join(projectDirectory, "tsconfig.json"),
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

    const config = join(projectDirectory, `tsconfig-${batch}.json`);
    yield* writeTsconfig(
      config,
      group.map((example) => example.filename),
      platform
    );
    yield* run("tsrs", ["--project", config]);
  }

  // Why: .cache is ignored by the root Oxlint config, and its overrides are
  // resolved from the config directory.
  const oxlintConfig = join(directory, "oxlint.config.ts");

  const configImport = relative(
    directory,
    join(repoRoot, "oxlint.config.ts")
  ).replaceAll("\\", "/");

  yield* fs.writeFileString(
    oxlintConfig,
    oxlintConfigSource(configImport, repoRoot.replaceAll("\\", "/"))
  );
  yield* run("oxlint", [
    "--config",
    relative(repoRoot, oxlintConfig).replaceAll("\\", "/"),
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
    const vitestConfig = join(projectDirectory, "vitest.config.mjs");

    const setupPath = relative(
      projectDirectory,
      join(repoRoot, "packages/testing/support/setup.ts")
    ).replaceAll("\\", "/");

    yield* fs.writeFileString(
      vitestConfig,
      `export default { envDir: false, test: { include: ["test/*.test.{ts,tsx}"], setupFiles: [${encodeJsonString(setupPath)}] } }\n`
    );

    yield* run("strict-vitest", [
      "--root",
      projectDirectory,
      "--config",
      vitestConfig,
    ]);
  }

  return `typecheck-examples: ${examples.length} isolated TypeScript example(s) compile and pass Oxlint`;
});

runCheck(Effect.scoped(checkExamples));
