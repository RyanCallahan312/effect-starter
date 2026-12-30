import {
  Effect,
  FileSystem,
  Path,
  Redacted,
  Runtime,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { parseSync } from "oxc-parser";

const prohibited =
  /@effect-diagnostics|@ts-(?:ignore|nocheck|expect-error)\b|(?:oxlint|eslint)-disable|\b(?:v8|c8|istanbul)\s+ignore\b|\b(?:biome|oxfmt|prettier)-ignore\b/iu;

const ignored = new Set(["node_modules", "dist", ".cache", ".turbo", ".git"]);

const artifacts = /^(?:reports|\.stryker-tmp)$/u;

class SuppressionsFound extends Schema.TaggedError<
  SuppressionsFound,
  { readonly brand: unique symbol }
>()("SuppressionsFound", { count: Schema.Int }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

class SuppressionParseFailed extends Schema.TaggedError<
  SuppressionParseFailed,
  { readonly brand: unique symbol }
>()("SuppressionParseFailed", {
  file: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {
  override readonly [Runtime.errorExitCode] = 1;

  override get message() {
    return `Failed to parse ${this.file} for suppression comments.`;
  }
}

const parseSuppressions = Effect.fnUntraced(function* parseSuppressions(
  filename: string,
  code: string
) {
  if (!prohibited.test(code)) {
    return [];
  }

  const parsed = yield* Effect.try({
    try: () => parseSync(filename, code),
    catch: (cause) =>
      SuppressionParseFailed.make({
        file: filename,
        cause: Redacted.make(cause),
      }),
  });

  if (parsed.errors.length > 0) {
    return yield* SuppressionParseFailed.make({
      file: filename,
      cause: Redacted.make(parsed.errors.map((error) => error.message)),
    });
  }

  const findings: string[] = [];
  let line = 1;
  let lineStart = 0;
  let cursor = 0;

  // Why: Oxc reports comment offsets in source order. Walk each gap once,
  // counting CRLF as one line break and both ECMAScript Unicode separators.
  for (const { start, value } of parsed.comments) {
    if (!prohibited.test(value)) {
      continue;
    }

    for (const match of code
      .slice(cursor, start)
      .matchAll(/\r\n?|[\n\u2028\u2029]/gu)) {
      line += 1;
      lineStart = cursor + match.index + match[0].length;
    }

    cursor = start;
    findings.push(
      `${filename}:${line}:${start - lineStart + 1}: prohibited suppression\n`
    );
  }

  return findings;
});

// Why: TypeScript 7 no longer exposes a standalone parser, and oxlint filters
// disable directives before JS rules run. oxc-parser runs natively in Bun.
export const checkSuppressions = Effect.fn("Tooling.checkSuppressions")(
  function* checkSuppressions(targets: readonly string[]) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stdio = yield* Stdio.Stdio;
    const pending = [...targets];
    let findings = 0;

    const scanFile = Effect.fn("Tooling.scanFile")(function* scanFile(
      file: string
    ) {
      const code = yield* fs.readFileString(file);

      const matches = yield* parseSuppressions(file, code);

      if (matches.length > 0) {
        yield* Stream.fromIterable(matches).pipe(Stream.run(stdio.stderr()));
        findings += matches.length;
      }
    });

    while (true) {
      const target = pending.pop();

      if (target === undefined) {
        break;
      }

      if ((yield* fs.stat(target)).type !== "Directory") {
        yield* scanFile(target);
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
          yield* scanFile(file);
        }
      }
    }

    yield* findings > 0
      ? SuppressionsFound.make({ count: findings })
      : Effect.void;
  }
);
