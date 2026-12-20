import path from "node:path";

import { Data, Effect } from "effect";
import { SyntaxKind } from "tsrs/ast";
import type { Node, SourceFile } from "tsrs/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteralLikeNode,
} from "tsrs/ast/is";
import { API } from "tsrs/async";
import type { CreateSnapshotParams, Project } from "tsrs/async";

export interface ProjectOptions {
  readonly rootDir: string;
  readonly tsconfigPath: string;
  readonly fs?: CreateSnapshotParams["fileSystem"];
}

export interface Edge {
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

export class TypeScriptApiError extends Data.TaggedError("TypeScriptApiError")<{
  readonly cause: unknown;
}> {}

const fromApi = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new TypeScriptApiError({ cause }),
  });

export class ArchitectureViolation extends Data.TaggedError(
  "ArchitectureViolation"
)<{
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

const createApi = (tsconfigPath: string) =>
  new API({ cwd: path.dirname(tsconfigPath) });

export const readModuleEdges = Effect.fnUntraced(function* readProjectEdges({
  rootDir,
  tsconfigPath,
  fs,
}: ProjectOptions) {
  const api = yield* Effect.acquireRelease(
    Effect.try({
      try: () => createApi(tsconfigPath),
      catch: (cause) => new TypeScriptApiError({ cause }),
    }),
    (client) => fromApi(client.close.bind(client)).pipe(Effect.orDie)
  );

  const snapshot = yield* Effect.acquireRelease(
    fromApi(
      async () =>
        await api.createSnapshot({
          fileSystem: fs,
          openProjects: [tsconfigPath],
        })
    ),
    (current) => fromApi(current.dispose.bind(current)).pipe(Effect.orDie)
  );

  const project = snapshot.getConfiguredProject(tsconfigPath);

  if (!project) {
    return yield* apiFailure("Configured TypeScript project must open");
  }

  return yield* resolvedEdges(project, rootDir);
});
