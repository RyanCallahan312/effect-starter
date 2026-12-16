import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Effect, FileSystem, Layer, Path } from "effect";
import { RuleTester } from "oxlint/plugins-dev";

const prohibited =
  /@effect-diagnostics|@ts-(?:ignore|nocheck|expect-error)\b|(?:oxlint|eslint)-disable/iu;

const ignored = new Set(["node_modules", "dist", ".cache", ".turbo", ".git"]);

const artifacts =
  /^(?:reports|\.stryker-tmp|turbo\/generators\/templates|packages\/effect-skill-examples-[^/]*)$/u;

const parser = new RuleTester({
  languageOptions: { parserOptions: { ignoreNonFatalErrors: true } },
});

const check = (filename: string, code: string) => {
  if (!prohibited.test(code)) {
    return;
  }

  parser.run(
    "suppression-comments",
    {
      create({ sourceCode }) {
        for (const comment of sourceCode.getAllComments()) {
          if (prohibited.test(comment.value)) {
            const { line, column } = comment.loc.start;
            process.stderr.write(
              `${filename}:${line}:${column + 1}: prohibited suppression\n`
            );
            process.exitCode = 1;
          }
        }

        return {};
      },
    },
    { valid: [{ filename, code }], invalid: [] }
  );
};

// Compat: These subpaths expose the shared Node implementations without loading
// the Bun runtime. Oxlint's RuleTester must run under Node.
const scan = Effect.gen(function* scan() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending = process.argv.slice(2);

  while (pending.length > 0) {
    const target = pending.pop();

    if (target === undefined) {
      break;
    }

    if ((yield* fs.stat(target)).type !== "Directory") {
      check(target, yield* fs.readFileString(target));
      continue;
    }

    for (const entry of yield* fs.readDirectoryEntries(target)) {
      const file = path.join(target, entry.name);

      if (entry.type === "Directory") {
        const relative = path.relative(".", file).replaceAll("\\", "/");

        if (!ignored.has(entry.name) && !artifacts.test(relative)) {
          pending.push(file);
        }
      } else if (
        entry.type === "File" &&
        /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file)
      ) {
        check(file, yield* fs.readFileString(file));
      }
    }
  }
});

await Effect.runPromise(
  scan.pipe(Effect.provide(Layer.merge(BunFileSystem.layer, BunPath.layer)))
);
