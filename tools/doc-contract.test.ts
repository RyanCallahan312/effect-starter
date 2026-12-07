import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import * as Schema from "effect/Schema";

const repoRoot = path.resolve(import.meta.dirname, "..");

const PackageJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    name: Schema.String,
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  })
);

const TurboJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    tasks: Schema.Record(Schema.String, Schema.Struct({})),
  })
);

const readPackage = (file: string) =>
  Schema.decodeSync(PackageJsonSchema)(readFileSync(file, "utf-8"));

const slugifyHeading = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/`(?<inner>[^`]+)`/gu, "$<inner>")
    .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
    .replaceAll(/\s+/gu, "-");

const collectHeadings = (markdown: string): ReadonlySet<string> => {
  const headings = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;

  for (const line of markdown.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    const match = /^#{1,6}\s+(?<heading>.+?)\s*#*$/u.exec(line);
    const heading = match?.groups?.["heading"];

    if (heading === undefined) {
      continue;
    }

    const base = slugifyHeading(heading);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    headings.add(count === 0 ? base : `${base}-${count}`);
  }

  return headings;
};

const extractMarkdownLinks = (
  markdown: string
): readonly { readonly line: number; readonly target: string }[] => {
  const links: { readonly line: number; readonly target: string }[] = [];
  let inFence = false;

  for (const [index, line] of markdown.split(/\r?\n/u).entries()) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    for (const match of line.matchAll(
      /!?\[[^\]]*\]\((?<target>[^)\s]+)(?:\s+"[^"]*")?\)/gu
    )) {
      const target = match.groups?.["target"];

      if (target !== undefined) {
        links.push({ line: index + 1, target });
      }
    }
  }

  return links;
};

describe("repository doc and metadata contracts", () => {
  const rootManifest = readPackage(path.join(repoRoot, "package.json"));

  const workspacePackages = readdirSync(path.join(repoRoot, "packages"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) =>
      readPackage(path.join(repoRoot, "packages", entry.name, "package.json"))
    );

  test("every turbo.json task resolves to a root or workspace script", () => {
    const turbo = Schema.decodeSync(TurboJsonSchema)(
      readFileSync(path.join(repoRoot, "turbo.json"), "utf-8")
    );

    const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));

    const workspaceScripts = new Set(
      workspacePackages.flatMap((pkg) => Object.keys(pkg.scripts ?? {}))
    );

    for (const task of Object.keys(turbo.tasks)) {
      if (task.startsWith("//#")) {
        const script = task.slice("//#".length);
        assert.ok(
          rootScripts.has(script),
          `turbo.json root task "${task}" is missing from root package.json scripts`
        );
      } else {
        assert.ok(
          workspaceScripts.has(task),
          `turbo.json task "${task}" is missing from workspace package scripts`
        );
      }
    }
  });

  test("documented bun run commands resolve to real scripts or installed bins", () => {
    const docs = ["README.md", "AGENTS.md", ".changeset/README.md"];
    const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));
    const binDir = path.join(repoRoot, "node_modules/.bin");
    const bins = new Set(existsSync(binDir) ? readdirSync(binDir) : []);

    for (const doc of docs) {
      const text = readFileSync(path.join(repoRoot, doc), "utf-8");

      for (const match of text.matchAll(
        /\bbun run (?<script>[A-Za-z0-9:._-]+)/gu
      )) {
        const script = match.groups?.["script"];

        if (script === undefined || script.startsWith("-")) {
          continue;
        }

        assert.ok(
          rootScripts.has(script) || bins.has(script),
          `${doc} references "bun run ${script}", which is not in root scripts or node_modules/.bin`
        );
      }
    }
  });

  test("relative Markdown links and heading anchors in root docs resolve", () => {
    const docs = [
      "README.md",
      "AGENTS.md",
      ".changeset/README.md",
      "advanced-effect-design-patterns.md",
    ];

    const headingCache = new Map<string, ReadonlySet<string>>();

    const headingsOf = (file: string) => {
      const cached = headingCache.get(file);

      if (cached) {
        return cached;
      }

      const computed = collectHeadings(readFileSync(file, "utf-8"));
      headingCache.set(file, computed);

      return computed;
    };

    for (const doc of docs) {
      const docPath = path.join(repoRoot, doc);
      const text = readFileSync(docPath, "utf-8");

      for (const { line, target } of extractMarkdownLinks(text)) {
        if (/^(?:https?:|mailto:|tel:)/u.test(target)) {
          continue;
        }

        const [filePart = "", anchorPart] = target.split("#", 2);

        const resolved =
          filePart === ""
            ? docPath
            : path.resolve(path.dirname(docPath), filePart);

        const relative = path.relative(repoRoot, resolved);

        assert.ok(
          !relative.startsWith("..") && !path.isAbsolute(relative),
          `${doc}:${line} link escapes repository root: ${target}`
        );
        assert.ok(
          existsSync(resolved),
          `${doc}:${line} broken relative link: ${target}`
        );

        if (anchorPart !== undefined && anchorPart !== "") {
          const headings = headingsOf(resolved);
          assert.ok(
            headings.has(anchorPart),
            `${doc}:${line} missing anchor "#${anchorPart}" in ${relative}`
          );
        }
      }
    }
  });

  test("effect-ts skill docs match the pinned @effect/tsgo version", () => {
    const tsgoVersion = rootManifest.devDependencies?.["@effect/tsgo"];
    assert.ok(tsgoVersion, "root devDependencies must declare @effect/tsgo");

    const installedVersionDoc = readFileSync(
      path.join(
        repoRoot,
        ".agents/skills/effect-ts/references/installed-version.md"
      ),
      "utf-8"
    );

    assert.ok(
      installedVersionDoc.includes(`@effect/tsgo@${tsgoVersion}`),
      `installed-version.md should reference @effect/tsgo@${tsgoVersion}`
    );
  });
});
