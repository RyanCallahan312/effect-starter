import { Console, Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";
import { discoverWorkspaces } from "#workspace-discovery";

export class ReadmeTypecheckFailed extends Schema.TaggedError<
  ReadmeTypecheckFailed,
  { readonly brand: unique symbol }
>()("ReadmeTypecheckFailed", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

interface CodeFence {
  readonly source: string;
  readonly line: number;
  readonly extension: ".ts" | ".tsx";
  readonly code: string;
}

export const extractTypeScriptFences = (
  source: string,
  markdown: string
): readonly CodeFence[] => {
  const lines = markdown.split(/\r?\n/u);
  const fences: CodeFence[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const opening = /^\s*(?<marker>`{3,}|~{3,})(?<info>.*)$/u.exec(line);
    const marker = opening?.groups?.["marker"];

    if (marker === undefined) {
      continue;
    }

    const info = opening?.groups?.["info"]?.trim() ?? "";

    const closing = new RegExp(
      `^\\s*${marker[0]}{${marker.length},}\\s*$`,
      "u"
    );

    const start = index + 1;
    index = start;

    while (index < lines.length && !closing.test(lines[index] ?? "")) {
      index += 1;
    }

    if (
      /^(?:ts|tsx|typescript|mts)(?:\s|$)/iu.test(info) &&
      !/\b(?:no-check|skip|ignore)\b/iu.test(info)
    ) {
      fences.push({
        source,
        line: start + 1,
        extension: /^tsx\b/iu.test(info) ? ".tsx" : ".ts",
        code: lines.slice(start, index).join("\n"),
      });
    }
  }

  return fences;
};

const defaultMarkdownTargets = Effect.fn("ReadmeTypecheck.targets")(
  function* defaultMarkdownTargets(root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const candidates = [path.join(root, "README.md")];

    for (const { dir } of discoverWorkspaces(root)) {
      candidates.push(path.join(root, dir, "README.md"));
    }

    const existing = yield* Effect.forEach(
      candidates,
      (file) => fs.exists(file).pipe(Effect.map((ok) => (ok ? [file] : []))),
      { concurrency: 6 }
    );

    return existing.flat();
  }
);

export const typecheckReadme = Effect.fn("Tooling.typecheckReadme")(
  function* typecheckReadme(targets: readonly string[]) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(".");

    const files =
      targets.length === 0
        ? yield* defaultMarkdownTargets(root)
        : targets.map((target) => path.resolve(root, target));

    const extracted = yield* Effect.forEach(
      files,
      (file) =>
        fs
          .readFileString(file)
          .pipe(
            Effect.map((markdown) =>
              extractTypeScriptFences(
                path.relative(root, file).replaceAll("\\", "/"),
                markdown
              )
            )
          ),
      { concurrency: 6 }
    );

    const blocks = extracted.flat();

    if (blocks.length === 0) {
      return yield* Console.log(
        `typecheck-readme: 0 TypeScript code block(s) found across ${files.length} document(s).`
      );
    }

    const cacheRoot = path.join(root, ".cache/readme-typecheck");
    yield* fs.makeDirectory(cacheRoot, { recursive: true });

    const runDir = yield* fs.makeTempDirectoryScoped({
      directory: cacheRoot,
      prefix: "run-",
    });

    const generatedFiles = yield* Effect.forEach(
      blocks.map((block, index) => ({ block, index })),
      ({ block, index }) =>
        Effect.gen(function* writeBlock() {
          const stem = block.source
            .toLowerCase()
            .replaceAll(/[^a-z0-9]+/gu, "-")
            .replaceAll(/^-|-$/gu, "");

          const filename = `${stem}-line-${block.line}-${index}${block.extension}`;

          yield* fs.writeFileString(
            path.join(runDir, filename),
            `${block.code}\n`
          );

          return filename;
        }),
      { concurrency: 8 }
    );

    const tsconfigFile = path.join(runDir, "tsconfig.json");

    yield* fs.writeFileString(
      tsconfigFile,
      yield* encodeJson({
        extends: path.join(root, "tsconfig.base.json"),
        compilerOptions: {
          composite: false,
          incremental: false,
          noEmit: true,
          rootDir: runDir,
          jsx: "preserve",
          types: ["bun"],
          moduleDetection: "force",
          plugins: [
            {
              name: "@effect/language-service",
              allowedExperimentalApis: ["effect/ui"],
              diagnosticSeverity: {
                deterministicKeys: "off",
              },
            },
          ],
        },
        files: generatedFiles,
        include: [],
      })
    );

    const result = yield* childOutput(
      ChildProcess.make(
        process.execPath,
        ["run", "tsrs", "--noEmit", "--pretty", "false", "-p", tsconfigFile],
        { cwd: root, stdin: "ignore" }
      )
    );

    if (result.code !== 0) {
      return yield* ReadmeTypecheckFailed.make({
        message: `README TypeScript check failed:\n${result.stdout}${result.stderr}`,
      });
    }

    return yield* Console.log(
      `typecheck-readme: ${blocks.length} TypeScript code block(s) across ${files.length} document(s) passed tsrs.`
    );
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.tapErrorTag("ReadmeTypecheckFailed", (failure) =>
        Console.error(failure.message)
      )
    )
);
