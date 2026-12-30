import path from "node:path";

import { Effect, Redacted, Schema } from "effect";
import { SyntaxKind } from "tsrs/ast";
import type { Node, SourceFile } from "tsrs/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteralLikeNode,
} from "tsrs/ast/is";
import { API } from "tsrs/async";
import type {
  CreateSnapshotParams,
  Project,
  Symbol as CompilerSymbol,
} from "tsrs/async";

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

export interface ModuleImport {
  readonly from: string;
  readonly kind: "eager" | "lazy" | "type";
  readonly specifier: string;
  readonly targets: readonly string[];
}

export interface ModuleGraphData {
  readonly files: readonly string[];
  readonly imports: readonly ModuleImport[];
  readonly edges: readonly Edge[];
}

export interface SemanticFile {
  readonly source: SourceFile;
  readonly nodes: readonly Node[];
}

export interface SourceLocation {
  readonly column: number;
  readonly file: string;
  readonly line: number;
}

export interface ArchitectureProject {
  readonly project: Project;
  readonly readGraph: Effect.Effect<
    ModuleGraphData,
    ArchitectureViolation | TypeScriptApiError
  >;
  readonly rootDir: string;
  readonly tsconfigPath: string;
}

export class TypeScriptApiError extends Schema.TaggedError<
  TypeScriptApiError,
  { readonly brand: unique symbol }
>()("TypeScriptApiError", {
  cause: Schema.Redacted(Schema.Unknown),
}) {}

export class ArchitectureViolation extends Schema.TaggedError<
  ArchitectureViolation,
  { readonly brand: unique symbol }
>()("ArchitectureViolation", {
  message: Schema.String,
}) {}

export const fromApi = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => TypeScriptApiError.make({ cause: Redacted.make(cause) }),
  });

export const apiFailure = (message: string) =>
  Effect.fail(
    TypeScriptApiError.make({ cause: Redacted.make(new Error(message)) })
  );

export const normalizePath = (name: string): string =>
  name
    .replaceAll("\\", "/")
    .replace(/^[A-Z]:/u, (drive) => drive.toLowerCase());

export const pathKey = (name: string): string =>
  path.sep === "\\" ? normalizePath(name).toLowerCase() : normalizePath(name);

export const relativeName = (root: string, file: string): string =>
  normalizePath(path.relative(root, file));

export const outsideRoot = (to: string): boolean =>
  to === ".." || to.startsWith("../") || path.isAbsolute(to);

export const collectNodes = (source: SourceFile): readonly Node[] => {
  const nodes: Node[] = [];

  const visit = (node: Node) => {
    nodes.push(node);
    node.forEachChild(visit);
  };

  visit(source);

  return nodes;
};

export const locationOf = (root: string, node: Node): SourceLocation => {
  const file = node.getSourceFile();
  const at = file.getLineAndCharacterOfPosition(node.getStart(file));

  return {
    column: at.character + 1,
    file: relativeName(root, file.fileName),
    line: at.line + 1,
  };
};

export const moduleUse = (node: Node) => {
  if (isImportDeclaration(node)) {
    // Why: With verbatimModuleSyntax, even `import { type T }` emits `import {}`.
    return {
      kind:
        node.importClause?.phaseModifier === SyntaxKind.TypeKeyword
          ? "type"
          : "eager",
      target: node.moduleSpecifier,
    } as const;
  }

  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    return {
      kind: node.isTypeOnly ? "type" : "eager",
      target: node.moduleReference.expression,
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

interface ModuleRequest {
  readonly from: string;
  readonly kind: "eager" | "lazy" | "type";
  readonly target: Node & { readonly text: string };
}

const collectModuleRequests = Effect.fnUntraced(function* collectModuleRequests(
  sources: readonly (SourceFile | undefined)[],
  root: string
) {
  const requests: ModuleRequest[] = [];

  for (const source of sources) {
    if (!source) {
      return yield* apiFailure("All sources must load");
    }

    const from = relativeName(root, source.fileName);

    for (const node of collectNodes(source)) {
      const use = moduleUse(node);

      if (!use?.target || !isStringLiteralLikeNode(use.target)) {
        if (use?.kind === "lazy") {
          return yield* ArchitectureViolation.make({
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

  return requests;
});

const resolveImports = Effect.fnUntraced(function* resolveImports(
  requests: readonly ModuleRequest[],
  symbols: readonly (CompilerSymbol | undefined)[],
  canonicalByPath: ReadonlyMap<string, string>,
  root: string
) {
  const imports: ModuleImport[] = [];

  for (const [index, { from, kind, target }] of requests.entries()) {
    const symbol = symbols[index];
    const declarations = symbol?.declarations ?? [];

    if (
      declarations.length === 0 &&
      (/^\.\.?\//u.test(target.text) || target.text.startsWith("#"))
    ) {
      return yield* ArchitectureViolation.make({
        message: `Cannot resolve ${target.text} in ${from}`,
      });
    }

    const targets = new Set<string>();

    for (const declaration of declarations) {
      const file =
        canonicalByPath.get(pathKey(declaration.path)) ?? declaration.path;

      const to = relativeName(root, file);

      if (!outsideRoot(to)) {
        targets.add(to);
      }
    }

    imports.push({
      from,
      kind,
      specifier: target.text,
      targets: [...targets],
    });
  }

  return imports;
});

export const loadSemanticFiles = Effect.fnUntraced(function* loadSemanticFiles(
  { program }: Project,
  root: string
) {
  const normalizedRoot = `${pathKey(root).replace(/\/+$/u, "")}/`;
  const allFileNames = yield* fromApi(program.getSourceFileNames.bind(program));

  const names = allFileNames.filter((name) => {
    const key = pathKey(name);

    return key.startsWith(normalizedRoot) && /\.(?:[cm]?ts|tsx)$/u.test(key);
  });

  const sources = yield* Effect.forEach(
    names,
    (name) => fromApi(program.getSourceFile.bind(program, name)),
    { concurrency: 16 }
  );

  const semantic: SemanticFile[] = [];

  for (const source of sources) {
    if (!source) {
      return yield* apiFailure("All sources must load");
    }

    semantic.push({ nodes: collectNodes(source), source });
  }

  return semantic;
});

export const readProjectModuleGraph = Effect.fnUntraced(
  function* readProjectModuleGraph(
    { checker, program }: Project,
    root: string
  ): Effect.fn.Return<
    ModuleGraphData,
    ArchitectureViolation | TypeScriptApiError
  > {
    if (program.getCompilerOptions().verbatimModuleSyntax !== true) {
      return yield* ArchitectureViolation.make({
        message: "verbatimModuleSyntax must be enabled",
      });
    }

    const normalizedRoot = `${pathKey(root).replace(/\/+$/u, "")}/`;

    const allFileNames = yield* fromApi(
      program.getSourceFileNames.bind(program)
    );

    const canonicalByPath = new Map(
      allFileNames.map((name) => [pathKey(name), name])
    );

    const names = allFileNames.filter((name) =>
      pathKey(name).startsWith(normalizedRoot)
    );

    if (names.length === 0) {
      return yield* apiFailure(`No source files found under ${root}`);
    }

    const sources = yield* Effect.forEach(
      names,
      (name) => fromApi(program.getSourceFile.bind(program, name)),
      { concurrency: 16 }
    );

    const requests = yield* collectModuleRequests(sources, root);

    // Why: A single batched getSymbolAtLocation RPC resolves hundreds of module
    // specifiers ~10x faster than issuing one RPC per specifier.
    const symbols =
      requests.length === 0
        ? []
        : yield* fromApi(
            async () =>
              await checker.getSymbolAtLocation(
                requests.map(({ target }) => target)
              )
          );

    const imports = yield* resolveImports(
      requests,
      symbols,
      canonicalByPath,
      root
    );

    const edges: readonly Edge[] = imports.flatMap(({ from, kind, targets }) =>
      targets.map((to) => ({ from, kind, to }) as const)
    );

    return {
      files: names.map((name) => relativeName(root, name)),
      imports,
      edges,
    };
  }
);

const createApi = (tsconfigPath: string) =>
  new API({ cwd: path.dirname(tsconfigPath) });

/** Opens a single scoped `tsrs/async` compiler snapshot reusable across all checks. */
export const openArchitectureProject = Effect.fn(
  "Testing.openArchitectureProject"
)(function* openArchitectureProject({
  rootDir,
  tsconfigPath,
  fs,
}: ProjectOptions) {
  const api = yield* Effect.acquireRelease(
    Effect.try({
      try: () => createApi(tsconfigPath),
      catch: (cause) =>
        TypeScriptApiError.make({ cause: Redacted.make(cause) }),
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

  let cachedGraph: ModuleGraphData | undefined;

  const readGraph: ArchitectureProject["readGraph"] = Effect.suspend(() =>
    cachedGraph === undefined
      ? Effect.tap(readProjectModuleGraph(project, rootDir), (graph) =>
          Effect.sync(() => {
            cachedGraph = graph;
          })
        )
      : Effect.succeed(cachedGraph)
  );

  const handle: ArchitectureProject = {
    project,
    readGraph,
    rootDir,
    tsconfigPath,
  };

  return handle;
});

/** Runs multiple graph and TypeChecker architecture policies against one shared snapshot. */
export const withArchitectureProject = Effect.fn(
  "Testing.withArchitectureProject"
)(function* withArchitectureProject<A, E, R>(
  options: ProjectOptions,
  run: (project: ArchitectureProject) => Effect.Effect<A, E, R>
) {
  return yield* Effect.scoped(
    Effect.flatMap(openArchitectureProject(options), run)
  );
});

export const readModuleGraph = Effect.fnUntraced(function* readModuleGraph(
  options: ProjectOptions
) {
  const arch = yield* openArchitectureProject(options);

  return yield* arch.readGraph;
});

export const readModuleEdges = Effect.fnUntraced(function* readModuleEdges(
  options: ProjectOptions
) {
  const graph = yield* readModuleGraph(options);

  return graph.edges;
});
