import path from "node:path";

import { Array, Data, Effect, Order } from "effect";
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
import type { createVirtualFileSystem } from "typescript/unstable/fs";

interface ProjectOptions {
  readonly rootDir: string;
  readonly tsconfigPath: string;
  readonly fs?: ReturnType<typeof createVirtualFileSystem>;
}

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

  return null;
};

class TypeScriptApiError extends Data.TaggedError("TypeScriptApiError")<{
  readonly cause: unknown;
}> {}

const fromApi = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TypeScriptApiError({ cause }),
  });

class ArchitectureViolation extends Data.TaggedError("ArchitectureViolation")<{
  readonly message: string;
}> {}

const apiFailure = (message: string) =>
  Effect.fail(new TypeScriptApiError({ cause: new Error(message) }));

const normalize = (name: string) =>
  name
    .replaceAll("\\", "/")
    .replace(/^[A-Z]:/u, (drive) => drive.toLowerCase());

const relativeName = (root: string, file: string) =>
  normalize(path.relative(root, file));

const outsideRoot = (to: string) =>
  to === ".." || to.startsWith("../") || path.isAbsolute(to);

const resolvedEdges = Effect.fnUntraced(function* resolveEdges(
  { checker, program }: Project,
  root: string
) {
  if (program.getCompilerOptions().verbatimModuleSyntax !== true) {
    return yield* new ArchitectureViolation({
      message: "verbatimModuleSyntax must be enabled",
    });
  }

  const normalizedRoot = `${normalize(root).replace(/\/+$/u, "")}/`;
  const allFileNames = yield* fromApi(program.getSourceFileNames.bind(program));

  const canonicalByPath = new Map(
    allFileNames.map((name) => [normalize(name).toLowerCase(), name])
  );

  const names = allFileNames.filter((name) =>
    normalize(name).startsWith(normalizedRoot)
  );

  if (names.length === 0) {
    return yield* apiFailure(`No source files found under ${root}`);
  }

  const sources = yield* Effect.forEach(
    names,
    (name) => fromApi(program.getSourceFile.bind(program, name)),
    { concurrency: 16 }
  );

  const requests = [];

  for (const source of sources) {
    if (!source) {
      return yield* apiFailure("All sources must load");
    }

    const from = relativeName(root, source.fileName);

    for (const node of collectNodes(source)) {
      const use = moduleUse(node);

      if (!use?.target || !isStringLiteralLikeNode(use.target)) {
        if (use?.kind === "lazy") {
          return yield* new ArchitectureViolation({
            message: `Non-literal dynamic import in ${from}`,
          });
        }

        continue;
      }

      requests.push({
        from,
        kind: source.isDeclarationFile ? ("type" as const) : use.kind,
        target: use.target,
      });
    }
  }

  const edges = yield* Effect.forEach(
    requests,
    ({ from, kind, target }) =>
      Effect.gen(function* resolveSymbol() {
        const [symbol] = yield* fromApi(
          checker.getSymbolAtLocation.bind(checker, [target])
        );

        const rawPath = symbol?.declarations?.[0]?.path;

        if (rawPath === undefined) {
          if (/^\.\.?\//u.test(target.text) || target.text.startsWith("#")) {
            return yield* new ArchitectureViolation({
              message: `Cannot resolve ${target.text} in ${from}`,
            });
          }

          return null;
        }

        const targetFile =
          canonicalByPath.get(normalize(rawPath).toLowerCase()) ?? rawPath;

        const to = relativeName(root, targetFile);

        return outsideRoot(to) ? null : { from, kind, to };
      }),
    { concurrency: 16 }
  );

  return edges.filter((edge) => edge !== null);
});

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

  for (const start of Array.sort(adjacency.keys(), Order.String)) {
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

      const neighbors = adjacency.get(tail);
      const ordered = neighbors ? Array.sort(neighbors, Order.String) : [];

      for (const next of ordered) {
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

const createApi = (tsconfigPath: string, fs: ProjectOptions["fs"]) => {
  const cwd = path.dirname(tsconfigPath);

  return new API(fs ? { cwd, fs } : { cwd });
};

const projectEdges = Effect.fnUntraced(function* readProjectEdges({
  rootDir,
  tsconfigPath,
  fs,
}: ProjectOptions) {
  const api = yield* Effect.acquireRelease(
    Effect.try({
      try: () => createApi(tsconfigPath, fs),
      catch: (cause) => new TypeScriptApiError({ cause }),
    }),
    (client) => fromApi(client.close.bind(client)).pipe(Effect.orDie)
  );

  const snapshot = yield* Effect.acquireRelease(
    fromApi(api.updateSnapshot.bind(api, { openProjects: [tsconfigPath] })),
    (current) => fromApi(current.dispose.bind(current)).pipe(Effect.orDie)
  );

  const project = snapshot.getProject(tsconfigPath);

  if (!project) {
    return yield* apiFailure("Configured TypeScript project must open");
  }

  return yield* resolvedEdges(project, rootDir);
});

const check = (violations: readonly string[]) =>
  violations.length === 0
    ? Effect.void
    : Effect.fail(
        new ArchitectureViolation({ message: violations.join("\n") })
      );

/** Verify the emitted static module graph, not type-only or dynamic imports. */
export const assertAcyclicModules = Effect.fn("Testing.assertAcyclicModules")(
  function* assertAcyclic(options: ProjectOptions) {
    const edges = yield* Effect.scoped(projectEdges(options));
    yield* check(eagerCycles(edges));
  }
);

interface SliceOptions extends ProjectOptions {
  /** Root-relative primitive modules available to all slices. */
  readonly allowedDirectImports?: readonly string[];
  /** Exact root files allowed to consume slice entries, e.g. index.ts and main.ts. */
  readonly rootEntryFiles?: readonly string[];
  /** Root-relative consumers of slice entries. Nested directories also mark their siblings as slices. */
  readonly orchestratorDirs?: readonly string[];
}

const sliceViolations = (
  edges: readonly Edge[],
  allowedDirectImports: readonly string[],
  orchestratorDirs: readonly string[],
  rootEntryFiles: readonly string[]
) => {
  const violations: string[] = [];

  const groups = new Set(
    orchestratorDirs.map((dir) => path.posix.dirname(dir))
  );

  const owner = (file: string) => {
    let dir = path.posix.dirname(file);

    if (dir === ".") {
      return file;
    }

    while (
      path.posix.dirname(dir) !== "." &&
      !groups.has(path.posix.dirname(dir))
    ) {
      dir = path.posix.dirname(dir);
    }

    return dir;
  };

  for (const { from, to } of edges) {
    const dependency = owner(to);

    if (owner(from) === dependency || allowedDirectImports.includes(to)) {
      continue;
    }

    if (
      (rootEntryFiles.includes(from) ||
        orchestratorDirs.some((dir) => from.startsWith(`${dir}/`))) &&
      to === `${dependency}/${path.posix.basename(dependency)}.ts`
    ) {
      continue;
    }

    violations.push(`${from} imports ${to} across a slice boundary`);
  }

  return violations;
};

/** Check all resolved local references, including type-only and lazy imports. */
export const assertSliceBoundaries = Effect.fn("Testing.assertSliceBoundaries")(
  function* assertBoundaries({
    allowedDirectImports = [],
    orchestratorDirs = [],
    rootEntryFiles = [],
    ...options
  }: SliceOptions) {
    const edges = yield* Effect.scoped(projectEdges(options));

    const violations = sliceViolations(
      edges,
      allowedDirectImports,
      orchestratorDirs,
      rootEntryFiles
    );

    yield* check(Array.sort(violations, Order.String));
  }
);
