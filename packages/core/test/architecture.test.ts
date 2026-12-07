import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { SyntaxKind } from "typescript/unstable/ast";
import type { Node, SourceFile } from "typescript/unstable/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteralLikeNode,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import type { Project } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { describe, test } from "vitest";

const packageRoot = path.resolve(import.meta.dirname, "..");
const sourceRoot = path.join(packageRoot, "src");
const packageTsconfig = path.join(packageRoot, "tsconfig.json");

interface Edge {
  readonly from: string;
  readonly kind: "eager" | "lazy" | "type";
  readonly to: string;
}

const collectNodes = (source: SourceFile): readonly Node[] => {
  const nodes: Node[] = [];

  const visit = (node: Node) => {
    nodes.push(node);
    node.forEachChild(visit);
  };

  visit(source);

  return nodes;
};

const moduleUse = (node: Node) => {
  if (isImportDeclaration(node)) {
    // With verbatimModuleSyntax, even `import { type T }` emits `import {}`.
    return {
      kind:
        node.importClause?.phaseModifier === SyntaxKind.TypeKeyword
          ? "type"
          : "eager",
      target: node.moduleSpecifier,
    } as const;
  }

  if (isExportDeclaration(node)) {
    return {
      kind: node.isTypeOnly ? "type" : "eager",
      target: node.moduleSpecifier,
    } as const;
  }

  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
    return { kind: "type", target: node.argument.literal } as const;
  }

  if (
    isCallExpression(node) &&
    node.expression.kind === SyntaxKind.ImportKeyword
  ) {
    return { kind: "lazy", target: node.arguments[0] } as const;
  }
};

const resolvedEdges = async (
  project: Project,
  root: string
): Promise<readonly Edge[]> => {
  const { checker, program } = project;
  assert.equal(program.getCompilerOptions().verbatimModuleSyntax, true);

  const normalizedRoot = `${root.replaceAll(path.sep, "/")}/`;
  const allFileNames = await program.getSourceFileNames();

  const canonicalByPath = new Map(
    allFileNames.map((fileName) => [
      fileName.replaceAll(path.sep, "/").toLowerCase(),
      fileName,
    ])
  );

  const names = allFileNames.filter((name) =>
    name.replaceAll(path.sep, "/").startsWith(normalizedRoot)
  );

  const loaded = await Promise.all(
    names.map((name) => program.getSourceFile(name))
  );

  const sourceFiles = loaded.filter((file) => file !== undefined);

  const edges = await Promise.all(
    sourceFiles.flatMap((source) =>
      collectNodes(source).flatMap((node) => {
        const use = moduleUse(node);

        if (!use?.target || !isStringLiteralLikeNode(use.target)) {
          return [];
        }

        const specifier = use.target.text;

        return checker
          .getSymbolAtLocation(use.target)
          .then((symbol): Edge | undefined => {
            const rawPath = symbol?.declarations?.[0]?.path;

            const targetFile =
              rawPath === undefined
                ? undefined
                : (canonicalByPath.get(
                    rawPath.replaceAll(path.sep, "/").toLowerCase()
                  ) ?? rawPath);

            if (targetFile === undefined) {
              assert.ok(
                !/^\.\.?\//u.test(specifier),
                `Cannot resolve ${specifier} in ${source.fileName}`
              );

              return;
            }

            const to = path
              .relative(root, targetFile)
              .replaceAll(path.sep, "/");

            return to.startsWith("../")
              ? undefined
              : {
                  from: path
                    .relative(root, source.fileName)
                    .replaceAll(path.sep, "/"),
                  kind: source.isDeclarationFile ? "type" : use.kind,
                  to,
                };
          });
      })
    )
  );

  return edges.filter((edge) => edge !== undefined);
};

const eagerCycles = (edges: readonly Edge[]): readonly string[] => {
  const adjacency = new Map<string, Set<string>>();

  for (const edge of edges) {
    if (edge.kind !== "eager") {
      continue;
    }

    const targets = adjacency.get(edge.from) ?? new Set<string>();
    targets.add(edge.to);
    adjacency.set(edge.from, targets);
  }

  const cycles: string[] = [];
  const visited = new Set<string>();

  for (const start of [...adjacency.keys()].toSorted()) {
    if (visited.has(start)) {
      continue;
    }

    const queue: (readonly string[])[] = [[start]];
    const seen = new Set<string>([start]);

    while (queue.length > 0) {
      const currentPath = queue.shift();

      if (!currentPath) {
        break;
      }

      const tail = currentPath.at(-1);

      if (tail === undefined) {
        continue;
      }

      for (const next of [...(adjacency.get(tail) ?? [])].toSorted()) {
        if (next === start) {
          const cycle = [...currentPath, start];

          for (const member of currentPath) {
            visited.add(member);
          }

          cycles.push(`Eager module cycle: ${cycle.join(" -> ")}`);
          queue.length = 0;
          break;
        }

        if (!seen.has(next)) {
          seen.add(next);
          queue.push([...currentPath, next]);
        }
      }
    }
  }

  return cycles;
};

const withProject = async <T>(
  overrides: Readonly<Record<string, string>> | undefined,
  run: (project: Project) => Promise<T>
): Promise<T> => {
  const virtualFiles: Record<string, string> = {};

  if (overrides) {
    virtualFiles[packageTsconfig.replaceAll(path.sep, "/")] = JSON.stringify(
      {
        ...JSON.parse(readFileSync(packageTsconfig, "utf-8")),
        compilerOptions: {
          composite: false,
          incremental: false,
          noEmit: true,
          types: ["node"],
        },
        files: Object.keys(overrides).map((name) => `src/${name}`),
        include: undefined,
      },
      null,
      2
    );

    for (const [name, content] of Object.entries(overrides)) {
      virtualFiles[path.join(sourceRoot, name).replaceAll(path.sep, "/")] =
        content;
    }
  }

  const api = overrides
    ? new API({
        cwd: packageRoot,
        fs: createVirtualFileSystem(virtualFiles),
      })
    : new API({ cwd: packageRoot });

  try {
    const snapshot = await api.updateSnapshot({
      openProjects: [packageTsconfig],
    });

    try {
      const project = snapshot.getProject(packageTsconfig);
      assert.ok(project, "configured TypeScript project must open");

      return await run(project);
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
};

describe("resolved source module graph", () => {
  test("packages/core/src has no eager module cycles", async () => {
    await withProject(undefined, async (project) => {
      const edges = await resolvedEdges(project, sourceRoot);
      assert.deepEqual(eagerCycles(edges), []);
    });
  });

  test("detects eager cycles including preserved inline type imports under verbatimModuleSyntax", async () => {
    await withProject(
      {
        "cycle-a.ts": [
          'import { type B } from "./cycle-b.ts";',
          "export type A = B;",
        ].join("\n"),
        "cycle-b.ts": [
          'export { type A } from "./cycle-a.ts";',
          "export type B = string;",
        ].join("\n"),
        "lazy.ts": 'export const load = () => import("./cycle-a.ts");\n',
        "pure-type.ts": [
          'import type { A } from "./cycle-a.ts";',
          "export type Alias = A;",
        ].join("\n"),
      },
      async (project) => {
        const edges = await resolvedEdges(project, sourceRoot);

        assert.deepEqual(eagerCycles(edges), [
          "Eager module cycle: cycle-a.ts -> cycle-b.ts -> cycle-a.ts",
        ]);
        assert.ok(
          edges.some(
            (edge) =>
              edge.from === "pure-type.ts" &&
              edge.to === "cycle-a.ts" &&
              edge.kind === "type"
          )
        );
        assert.ok(
          edges.some(
            (edge) =>
              edge.from === "lazy.ts" &&
              edge.to === "cycle-a.ts" &&
              edge.kind === "lazy"
          )
        );
      }
    );
  });
});
