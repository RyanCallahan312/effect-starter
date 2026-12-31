import { Console, Effect, FileSystem, Path, Runtime, Schema } from "effect";

class LookupRefError extends Schema.TaggedError<
  LookupRefError,
  { readonly brand: unique symbol }
>()("LookupRefError", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

// Compat: keep anchor spelling aligned with the skills' check-links.ts.
const slug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/(?<ticks>`+)(?<span>.*?)\1|<[^>]+>/gu, "$2")
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(/\s/gu, "-");

export const referenceSections = (markdown: string) => {
  const lines = markdown.split(/\r?\n/u);
  let fence = "";
  const headings: { id: string; depth: number; start: number }[] = [];

  for (const [start, line] of lines.entries()) {
    if (fence !== "") {
      const close = /^ {0,3}(?<close>`+|~+)\s*$/u.exec(line)?.[1];

      if (close?.startsWith(fence) === true) {
        fence = "";
      }

      continue;
    }

    fence = /^ {0,3}(?<open>`{3,}|~{3,})/u.exec(line)?.[1] ?? "";

    const [, marks, title] =
      /^ {0,3}(?<depth>#{1,6})\s+(?<heading>.+?)\s*#*\s*$/u.exec(line) ?? [];

    if (marks !== undefined && title !== undefined) {
      headings.push({ id: slug(title), depth: marks.length, start });
    }
  }

  return headings.map(({ id, depth, start }, index) => {
    const end = headings
      .slice(index + 1)
      .find((next) => next.depth <= depth)?.start;

    return {
      id,
      line: start + 1,
      text: lines.slice(start, end).join("\n").trimEnd(),
    };
  });
};

const documents = Effect.fn("LookupRef.documents")(function* documents(
  skill: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const root = path.resolve(
    import.meta.dirname,
    "../../../.agents/skills",
    skill,
    "references"
  );

  const files = yield* fs.readDirectory(root);

  return files
    .filter((name) => /^[\w-]+\.md$/u.test(name))
    .map((name) => ({
      id: name.slice(0, -3),
      skill,
      file: path.join(root, name),
      root,
    }));
});

export const lookupRef = Effect.fn("Tooling.lookupRef")(
  function* lookupRef(targets: readonly string[], list: boolean) {
    const fs = yield* FileSystem.FileSystem;

    const path = yield* Path.Path;

    const docs = [
      ...(yield* documents("effect-ts")),
      ...(yield* documents("testing")),
    ];

    const errors: string[] = [];

    if (targets.length === 0) {
      if (!list) {
        return yield* LookupRefError.make({
          message: "Provide document#section or use --list.",
        });
      }

      yield* Console.log(
        docs
          .map((doc) => `${doc.skill}/${doc.id}`)
          .toSorted()
          .join("\n")
      );

      return;
    }

    for (const target of targets) {
      const [id, section, extra] = target.split("#");

      const found = docs.filter(
        (doc) => id === doc.id || id === `${doc.skill}/${doc.id}`
      );

      const [doc] = found;

      if (!doc || found.length !== 1) {
        errors.push(
          `${target}: ${doc ? "ambiguous document; prefix with effect-ts/ or testing/" : "unknown document"}; use --list.`
        );
        continue;
      }

      if (
        extra !== undefined ||
        (list ? section !== undefined : section === undefined || section === "")
      ) {
        errors.push(`${target}: use document#section or --list ${id}.`);
        continue;
      }

      const canonical = yield* fs.realPath(doc.file);

      if (path.dirname(canonical) !== (yield* fs.realPath(doc.root))) {
        errors.push(`${target}: outside reference directory.`);
        continue;
      }

      const sections = referenceSections(yield* fs.readFileString(canonical));

      if (list) {
        yield* Console.log(
          sections.map((item) => `${id}#${item.id}`).join("\n")
        );
        continue;
      }

      const hits = sections.filter((item) => item.id === section);
      const [hit] = hits;

      if (!hit || hits.length !== 1) {
        errors.push(
          `${target}: ${hit ? "ambiguous" : "unknown"} section; use --list ${id}.`
        );
        continue;
      }

      yield* Console.log(
        `${doc.skill}/references/${doc.id}.md:${hit.line}\n${hit.text}`
      );
    }

    if (errors.length > 0) {
      return yield* LookupRefError.make({ message: errors.join("\n") });
    }
  },
  Effect.tapErrorTag("LookupRefError", (failure) =>
    Console.error(failure.message)
  )
);
