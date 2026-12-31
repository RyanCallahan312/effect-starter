import { BunServices } from "@effect/platform-bun";
import { expect, it, layer } from "@effect/vitest";
import { Effect, FileSystem } from "effect";

import { findEffectApiMatches } from "../src/commands/lookup-api.ts";
import { lookupRef, referenceSections } from "../src/commands/lookup-ref.ts";

it("lookup-ref keeps slugs stable at different depths and skips headings in both kinds of fence", () => {
  for (const marks of ["#", "##", "###", "####", "#####"]) {
    const text = [
      `${marks} File \`ownership\`!`,
      "````ts",
      "# Ignore",
      "```",
      "# Still ignored",
      "````",
      "~~~",
      "# Example",
      "~~~",
      `${marks}# Nested`,
      "Nested body",
    ].join("\n");

    const sections = referenceSections(`${text}\n${marks} Next\nMore`);
    expect(sections.map((section) => section.id)).toEqual([
      "file-ownership",
      "nested",
      "next",
    ]);
    expect(sections[0]?.text).toBe(text);
  }
});

it.effect(
  "lookup-ref rejects duplicate section IDs without choosing one by position",
  () =>
    Effect.gen(function* duplicate() {
      const fs = FileSystem.makeNoop({
        realPath: (path) => Effect.succeed(path),
        readDirectory: () => Effect.succeed(["doc.md"]),
        readFileString: () => Effect.succeed("## A\nOne\n### A\nTwo"),
      });

      const failure = yield* lookupRef(["testing/doc#a", "doc#a"], false).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.flip
      );

      expect(failure.message).toContain("ambiguous section");
      expect(failure.message).toContain("ambiguous document");
    }).pipe(Effect.provide(BunServices.layer))
);

layer(BunServices.layer, { excludeTestServices: true })(
  "lookup-api declaration index",
  (test) => {
    test.effect(
      "reads changed declarations at the same path and ignores non-public class fields",
      () =>
        Effect.gen(function* fresh() {
          const fs = yield* FileSystem.FileSystem;

          const find = (query: string, field: string) =>
            findEffectApiMatches(query).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                readFileString: () =>
                  Effect.succeed(
                    `export declare class Example { private hidden: string; protected secret: string; readonly ${field}: number; }`
                  ),
              })
            );

          const first = yield* find("Effect.Example.left", "left");
          const absent = yield* find("Effect.Example.left", "next");
          const next = yield* find("Effect.Example.next", "next");
          expect(first[0]?.signature).toBe("readonly left: number;");
          expect(absent).toEqual([]);
          expect(next[0]?.signature).toBe("readonly next: number;");
          expect(yield* find("Effect.Example.hidden", "next")).toEqual([]);
          expect(yield* find("Effect.Example.secret", "next")).toEqual([]);
        })
    );
  }
);
