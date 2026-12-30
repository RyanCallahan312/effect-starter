import path from "node:path";

import { Array, Effect, Order, Predicate } from "effect";
import type { Schema } from "effect";
import type {
  CallExpression,
  ElementAccessExpression,
  Expression,
  Node,
  SourceFile,
} from "tsrs/ast";
import {
  isArrowFunction,
  isCallExpression,
  isConstKeyword,
  isElementAccessExpression,
  isExportDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionTypeNode,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isImportTypeNode,
  isNamedExports,
  isNamedImports,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertySignatureDeclaration,
  isQualifiedName,
  isStringLiteralLikeNode,
  isVariableDeclaration,
  isVariableDeclarationList,
} from "tsrs/ast/is";
import { SignatureKind, SymbolFlags, TypeFlags } from "tsrs/async";
import type {
  Project,
  Signature,
  Symbol as CompilerSymbol,
  Type,
} from "tsrs/async";

import {
  ArchitectureViolation,
  fromApi,
  loadSemanticFiles,
  locationOf,
  moduleUse,
  normalizePath,
  pathKey,
  relativeName,
  withArchitectureProject,
} from "#compiler";
import type {
  ArchitectureProject,
  Edge,
  ModuleGraphData,
  ProjectOptions,
} from "#compiler";

export {
  ArchitectureViolation,
  openArchitectureProject,
  TypeScriptApiError,
  withArchitectureProject,
} from "#compiler";

export type {
  ArchitectureProject,
  Edge,
  ModuleGraphData,
  ModuleImport,
  ProjectOptions,
} from "#compiler";

const sortStrings = (values: Iterable<string>): readonly string[] =>
  Array.sort(values, Order.String);

const joinFile = (root: string, file: string) => path.join(root, file);

const dirOf = (file: string) => path.dirname(file);

const canonicalPath = (program: Project["program"], file: string) =>
  pathKey(program.getCanonicalFileName(file));

const isArchitectureProject = (
  input: ArchitectureProject | ProjectOptions
): input is ArchitectureProject => "project" in input;

const withProject = <A, E, R>(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  fn: (arch: ArchitectureProject) => Effect.Effect<A, E, R>
) =>
  isArchitectureProject(projectOrOptions)
    ? fn(projectOrOptions)
    : withArchitectureProject(projectOrOptions, fn);

const slicePath = (name: string) =>
  path.posix.normalize(normalizePath(name)).replace(/\/+$/u, "");

// Why: Removing leaves transitively avoids repeated searches of shared acyclic tails.
const pruneAcyclic = (adjacency: Map<string, Set<string>>) => {
  const parents = new Map<string, Set<string>>();

  for (const [from, targets] of adjacency) {
    for (const to of targets) {
      const incoming = parents.get(to) ?? new Set<string>();
      incoming.add(from);
      parents.set(to, incoming);
    }
  }

  const leaves = [...parents.keys()].filter((name) => !adjacency.has(name));

  for (const leaf of leaves) {
    for (const parent of parents.get(leaf) ?? []) {
      const targets = adjacency.get(parent);

      if (targets?.delete(leaf) === true && targets.size === 0) {
        adjacency.delete(parent);
        leaves.push(parent);
      }
    }
  }
};

const cycleFrom = (
  start: string,
  adjacency: ReadonlyMap<string, Set<string>>
) => {
  // Why: Map insertion order gives breadth-first traversal without copying
  // every partial path. Reconstruct only the first cycle back to start.
  const parents = new Map<string, string | undefined>([[start, undefined]]);

  for (const tail of parents.keys()) {
    for (const next of sortStrings(adjacency.get(tail) ?? [])) {
      if (next === start) {
        const cycle = [start];
        let current: string | undefined = tail;

        while (current !== undefined) {
          cycle.push(current);
          current = parents.get(current);
        }

        return Array.reverse(cycle);
      }

      if (!parents.has(next)) {
        parents.set(next, tail);
      }
    }
  }

  return null;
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

  pruneAcyclic(adjacency);
  const cycles: string[] = [];
  const visited = new Set<string>();

  for (const start of sortStrings(adjacency.keys())) {
    if (visited.has(start)) {
      continue;
    }

    const cycle = cycleFrom(start, adjacency);

    if (cycle) {
      for (const member of cycle) {
        visited.add(member);
      }

      cycles.push(`Eager module cycle: ${cycle.join(" -> ")}`);
    }
  }

  return cycles;
};

const check = (violations: readonly string[]) =>
  violations.length === 0
    ? Effect.void
    : Effect.fail(
        ArchitectureViolation.make({ message: violations.join("\n") })
      );

export interface SliceOptions {
  /** Root-relative primitive modules available to all slices. */
  readonly allowedDirectImports?: readonly string[];
  /** Explicit facade stems (e.g. `platform/claims`) whose submodules may not import `<stem>.ts`. */
  readonly facades?: readonly string[];
  /** Exact root files allowed to consume slice entries, e.g. index.ts and main.ts. */
  readonly rootEntryFiles?: readonly string[];
  /** Root-relative consumers of slice entries. Nested directories also mark their siblings as slices. */
  readonly orchestratorDirs?: readonly string[];
}

const sliceViolations = (
  edges: readonly Edge[],
  allowedDirectImports: readonly string[],
  orchestratorDirs: readonly string[],
  rootEntryFiles: readonly string[],
  facades: readonly string[]
) => {
  const violations = new Set<string>();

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

  for (const { from, kind, to } of edges) {
    if (
      facades.some(
        (facade) => to === `${facade}.ts` && from.startsWith(`${facade}/`)
      )
    ) {
      violations.add(`Facade back-edge (${kind}): ${from} -> ${to}`);
      continue;
    }

    const dependency = owner(to);
    const sliceEntry = `${dependency}/${path.posix.basename(dependency)}.ts`;

    if (owner(from) === dependency) {
      if (from !== sliceEntry && to === sliceEntry) {
        violations.add(`Facade back-edge (${kind}): ${from} -> ${to}`);
      }

      continue;
    }

    if (allowedDirectImports.includes(to)) {
      continue;
    }

    if (
      (rootEntryFiles.includes(from) ||
        orchestratorDirs.some((dir) => from.startsWith(`${dir}/`))) &&
      to === sliceEntry
    ) {
      continue;
    }

    violations.add(`${from} imports ${to} across a slice boundary`);
  }

  return sortStrings(violations);
};

const matchesForbidden = (
  forbidden: RegExp | ((value: string) => boolean),
  value: string
) => {
  if (Predicate.isRegExp(forbidden)) {
    forbidden.lastIndex = 0;

    return forbidden.test(value);
  }

  return forbidden(value);
};

/** Verifies the transitive runtime import closure of `entry` never reaches a forbidden target. */
export const assertClosure = Effect.fn("Testing.assertClosure")(
  function* assertClosure(
    graph: Pick<ModuleGraphData, "files" | "imports">,
    entry: string,
    forbidden: RegExp | ((value: string) => boolean)
  ) {
    const start = slicePath(entry);

    if (!graph.files.includes(start)) {
      return yield* ArchitectureViolation.make({
        message: `Entry module not found in graph: ${start}`,
      });
    }

    const reachable = new Set<string>([start]);
    const violations = new Set<string>();

    for (const file of reachable) {
      for (const { from, kind, specifier, targets } of graph.imports) {
        if (from !== file || kind === "type") {
          continue;
        }

        if (matchesForbidden(forbidden, specifier)) {
          violations.add(
            `${start}: ${from} -> ${specifier} matches forbidden runtime dependency`
          );
        }

        for (const target of targets) {
          if (matchesForbidden(forbidden, target)) {
            violations.add(
              `${start}: ${from} -> ${target} matches forbidden runtime dependency`
            );
          }

          reachable.add(target);
        }
      }
    }

    return yield* check(sortStrings(violations));
  }
);

export interface ModuleGraph extends ModuleGraphData {
  readonly assertAcyclicModules: Effect.Effect<void, ArchitectureViolation>;
  readonly assertClosure: (
    entry: string,
    forbidden: RegExp | ((value: string) => boolean)
  ) => Effect.Effect<void, ArchitectureViolation>;
  readonly assertLayerDirection: (
    allows: (edge: Edge) => boolean
  ) => Effect.Effect<void, ArchitectureViolation>;
  readonly assertSliceBoundaries: (
    options?: SliceOptions
  ) => Effect.Effect<void, ArchitectureViolation>;
}

const makeModuleGraph = ({
  edges,
  files,
  imports,
}: ModuleGraphData): ModuleGraph => ({
  files: Object.freeze(files),
  imports: Object.freeze(imports),
  edges: Object.freeze(edges),
  assertAcyclicModules: Effect.suspend(() => check(eagerCycles(edges))),
  assertClosure: (entry, forbidden) =>
    assertClosure({ files, imports }, entry, forbidden),
  assertSliceBoundaries: ({
    allowedDirectImports = [],
    facades = [],
    orchestratorDirs = [],
    rootEntryFiles = [],
  }: SliceOptions = {}) =>
    check(
      sliceViolations(
        edges,
        allowedDirectImports.map(slicePath),
        orchestratorDirs.map(slicePath),
        rootEntryFiles.map(slicePath),
        facades.map(slicePath)
      )
    ),
  assertLayerDirection: (allows: (edge: Edge) => boolean) =>
    check(
      sortStrings(
        new Set(
          edges.flatMap((edge) =>
            allows(edge) ? [] : [`${edge.from} -> ${edge.to}`]
          )
        )
      )
    ),
});

/** Load once, then check detached data after the TypeScript snapshot closes.
 * Imports include external specifiers; edges contain only root-local targets.
 */
export const loadModuleGraph = Effect.fn("Testing.loadModuleGraph")(
  function* loadModuleGraph(
    projectOrOptions: ArchitectureProject | ProjectOptions
  ) {
    const data = yield* withProject(projectOrOptions, (arch) => arch.readGraph);

    return makeModuleGraph(data);
  }
);

/** Verify the emitted static module graph, not type-only or dynamic imports. */
export const assertAcyclicModules = Effect.fn("Testing.assertAcyclicModules")(
  function* assertAcyclicModules(
    projectOrOptions: ArchitectureProject | ProjectOptions
  ) {
    const graph = yield* loadModuleGraph(projectOrOptions);
    yield* graph.assertAcyclicModules;
  }
);

/** Check all resolved local references, including type-only, lazy, and facade back-edges. */
export const assertSliceBoundaries = Effect.fn("Testing.assertSliceBoundaries")(
  function* assertSliceBoundaries(
    options: (ArchitectureProject | ProjectOptions) & SliceOptions
  ) {
    const graph = yield* loadModuleGraph(options);
    yield* graph.assertSliceBoundaries(options);
  }
);

// Why: Shared TypeChecker helpers below operate on an open tsrs/async Project
// and are invoked via fromApi() inside Effect.fn boundaries.
type Checker = Project["checker"];

const standardLibrary = (file: string) =>
  /\/(?:lib|@tsrs\/[^/]+)\/lib\.[\w.-]+\.d\.ts$/u.test(normalizePath(file));

const unalias = async (checker: Checker, symbol: CompilerSymbol) =>
  symbol.flags === SymbolFlags.Alias
    ? await checker.getAliasedSymbol(symbol)
    : symbol;

const resolveExportedSymbol = async (
  project: Project,
  file: string,
  name: string
): Promise<CompilerSymbol | null> => {
  const module = await project.checker.getSymbolOfSourceFile(file);

  if (!module) {
    return null;
  }

  const symbol = await project.checker.getMemberInModuleExports(module, name);

  if (!symbol) {
    return null;
  }

  return await unalias(project.checker, symbol);
};

const resolveExportType = async (
  checker: Checker,
  symbol: CompilerSymbol
): Promise<Type> => {
  const valueType = await checker.getTypeOfSymbol(symbol);

  if (!valueType.isErrorType()) {
    return valueType;
  }

  return await checker.getDeclaredTypeOfSymbol(symbol);
};

const resolveMemberType = async (
  checker: Checker,
  type: Type,
  name: string
): Promise<Type | null> => {
  const member = await type.getProperty(name);

  if (!member) {
    return null;
  }

  return await checker.getTypeOfSymbol(member);
};

const getTypeArgs = async (checker: Checker, type: Type) =>
  type.isTypeReference() ? await checker.getTypeArguments(type) : [];

interface ResolvedTypeNode {
  readonly aliasOrigin: string | undefined;
  readonly origin: string;
  readonly symbol: CompilerSymbol | undefined;
  readonly trail: string;
  readonly type: Type;
}

interface WalkPolicy {
  readonly inspect: (node: ResolvedTypeNode) => Promise<boolean> | boolean;
  readonly inspectIndex?: (node: ResolvedTypeNode, isReadonly: boolean) => void;
  readonly inspectMember?: (
    node: ResolvedTypeNode,
    member: CompilerSymbol
  ) => Promise<boolean>;
}

const relatedTypes = async (type: Type) => {
  if (type.isUnionType() || type.isIntersectionType()) {
    return await type.getTypes();
  }

  if (type.isConditionalType()) {
    return await Promise.all([type.getTrueType(), type.getFalseType()]);
  }

  if (type.isIndexedAccessType()) {
    return await Promise.all([type.getObjectType(), type.getIndexType()]);
  }

  return [];
};

const walkResolvedTypes = async (
  checker: Checker,
  root: Type,
  label: string,
  policy: WalkPolicy
) => {
  const seen = new Set<number>();

  const visit = async (type: Type, trail: string): Promise<void> => {
    if (seen.has(type.id)) {
      return;
    }

    seen.add(type.id);

    const [symbol, alias] = await Promise.all([
      type.getSymbol(),
      type.getAliasSymbol(),
    ]);

    const aliasOrigin = alias?.declarations[0]?.path;
    const origin = symbol?.declarations[0]?.path ?? aliasOrigin ?? "";
    const node: ResolvedTypeNode = { aliasOrigin, origin, symbol, trail, type };
    const inspectMembers = (await policy.inspect(node)) || type.isMappedType();
    const expandArguments = !type.isMappedType();

    const [parts, args, aliasArgs, constraint] = await Promise.all([
      relatedTypes(type),
      expandArguments ? getTypeArgs(checker, type) : [],
      inspectMembers ? [] : type.getAliasTypeArguments(),
      type.isTypeParameter()
        ? checker.getBaseConstraintOfType(type)
        : undefined,
    ]);

    await Promise.all([
      ...parts.map(async (part) => {
        await visit(part, trail);
      }),
      ...[...args, ...aliasArgs].map(async (arg, index) => {
        await visit(arg, `${trail}<${index + 1}>`);
      }),
      constraint === undefined
        ? undefined
        : visit(constraint, `${trail} constraint`),
    ]);

    if (!inspectMembers || !type.isObjectType()) {
      return;
    }

    const [members, signatures, constructors, indexes, bases] =
      await Promise.all([
        type.getProperties(),
        type.getCallSignatures(),
        type.getConstructSignatures(),
        type.getIndexInfos(),
        type.getBaseTypes(),
      ]);

    await Promise.all([
      ...members.map(async (member) => {
        if ((await policy.inspectMember?.(node, member)) !== false) {
          await visit(
            await checker.getTypeOfSymbol(member),
            `${trail}.${member.name}`
          );
        }
      }),
      ...[...signatures, ...constructors].map(async (signature) => {
        const [result, params, generics, receiver] = await Promise.all([
          signature.getReturnType(),
          signature.getParameters(),
          signature.getTypeParameters(),
          signature.getThisParameter(),
        ]);

        const visitReceiver = async () => {
          if (receiver) {
            await visit(
              await checker.getTypeOfSymbol(receiver),
              `${trail} this`
            );
          }
        };

        await Promise.all([
          visit(result, `${trail} return`),
          ...params.map(async (param) => {
            await visit(
              await checker.getTypeOfSymbol(param),
              `${trail} parameter ${param.name}`
            );
          }),
          ...generics.map(async (generic) => {
            await visit(generic, `${trail} type parameter`);
          }),
          visitReceiver(),
        ]);
      }),
      ...indexes.flatMap(({ isReadonly, keyType, valueType }) => {
        policy.inspectIndex?.(node, isReadonly);

        return [
          visit(keyType, `${trail} index key`),
          visit(valueType, `${trail} index value`),
        ];
      }),
      ...(bases ?? []).map(async (base) => {
        await visit(base, `${trail} base`);
      }),
    ]);
  };

  await visit(root, label);
};

// Why: Null means the module object is exposed as a whole (namespace, star,
// or dynamic import); an empty list is a side-effect-only import.
const importedNames = (node: Node): readonly string[] | null => {
  if (isImportDeclaration(node)) {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;

    if (bindings && !isNamedImports(bindings)) {
      return null;
    }

    const clauseItems = clause?.name ? ["default"] : [];

    const bindingsItems =
      bindings?.elements.map(
        (element) => (element.propertyName ?? element.name).text
      ) ?? [];

    return [...clauseItems, ...bindingsItems];
  }

  if (
    isExportDeclaration(node) &&
    node.exportClause &&
    isNamedExports(node.exportClause)
  ) {
    return node.exportClause.elements.map(
      (element) => (element.propertyName ?? element.name).text
    );
  }

  if (isImportTypeNode(node) && node.qualifier) {
    let name = node.qualifier;

    while (isQualifiedName(name)) {
      name = name.left;
    }

    return [name.text];
  }

  return null;
};

const exportTargets = (entry: Schema.Json): string[] => {
  if (Predicate.isString(entry)) {
    return [entry];
  }

  return entry !== null &&
    !Predicate.isBoolean(entry) &&
    !Predicate.isNumber(entry)
    ? Object.values(entry).flatMap(exportTargets)
    : [];
};

/** Extracts normalized relative file paths from a `package.json` `exports` field. */
export const externalEntryFiles = (
  exports: Schema.Json,
  extraEntries: readonly string[] = []
): ReadonlySet<string> =>
  new Set([
    ...exportTargets(exports).map((target) => slicePath(target)),
    ...extraEntries.map(slicePath),
  ]);

export interface UnusedSliceReExportOptions {
  /** Package directory containing `src/` and `test/`. Defaults to `path.dirname(tsconfigPath)`. */
  readonly packageRoot?: string;
  /** External entrypoints (e.g. from `package.json` `exports`) exempt from internal consumer requirements. */
  readonly externalEntries?: ReadonlySet<string> | readonly string[];
  /** Custom regex matching slice facade files relative to `packageRoot`. */
  readonly sliceEntryPattern?: RegExp;
  /** Relative source directory under `packageRoot`. Defaults to `path.relative(packageRoot, rootDir)`. */
  readonly sourceDir?: string;
  /** Relative test directory under `packageRoot`. Defaults to `"test"`. */
  readonly testDir?: string;
}

interface SliceExportRecord {
  readonly external: boolean;
  readonly file: string;
  readonly name: string;
  readonly production: Set<string>;
  readonly reExport: boolean;
  readonly tests: Set<string>;
}

const escapeRegExp = (value: string) =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Rejects slice facade re-exports that have no production consumers. */
export const assertNoUnusedSliceReExports = Effect.fn(
  "Testing.assertNoUnusedSliceReExports"
)(function* assertNoUnusedSliceReExports(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  options: UnusedSliceReExportOptions = {}
) {
  const violations = yield* withProject(projectOrOptions, (arch) =>
    Effect.gen(function* inspectReExports() {
      const packageRoot = options.packageRoot ?? dirOf(arch.tsconfigPath);

      const sourceDir = slicePath(
        options.sourceDir ?? relativeName(packageRoot, arch.rootDir)
      );

      const testDir = slicePath(options.testDir ?? "test");

      const externalEntries = new Set(
        options.externalEntries === undefined
          ? []
          : [...options.externalEntries].map(slicePath)
      );

      const sliceEntryPattern =
        options.sliceEntryPattern ??
        new RegExp(
          `^${escapeRegExp(sourceDir)}/(?<slice>[^/]+)/\\k<slice>\\.ts$`,
          "u"
        );

      const files = yield* loadSemanticFiles(arch.project, packageRoot);
      const { checker, program } = arch.project;

      return yield* fromApi(async () => {
        const entryPairs = await Promise.all(
          files
            .filter(({ source }) =>
              sliceEntryPattern.test(relativeName(packageRoot, source.fileName))
            )
            .map(
              async ({
                source,
              }): Promise<readonly [string, readonly SliceExportRecord[]]> => {
                const file = relativeName(packageRoot, source.fileName);

                const module = await checker.getSymbolOfSourceFile(
                  source.fileName
                );

                if (!module) {
                  return [file, []];
                }

                const exported = await checker.getExportsOfModule(module);

                const canonicalSource = canonicalPath(program, source.fileName);

                const records = await Promise.all(
                  exported.map(async (item): Promise<SliceExportRecord> => {
                    const symbol = await unalias(checker, item);

                    return {
                      external: externalEntries.has(file),
                      file,
                      name: item.name,
                      production: new Set<string>(),
                      reExport: !symbol.declarations.some(
                        (declaration) =>
                          pathKey(declaration.path) === canonicalSource
                      ),
                      tests: new Set<string>(),
                    };
                  })
                );

                return [file, records];
              }
            )
        );

        const entries = new Map<string, readonly SliceExportRecord[]>(
          entryPairs
        );

        const sourcePrefix = `${sourceDir}/`;
        const testPrefix = `${testDir}/`;

        await Promise.all(
          files.flatMap(({ nodes, source }) => {
            const from = relativeName(packageRoot, source.fileName);

            if (
              !from.startsWith(sourcePrefix) &&
              !from.startsWith(testPrefix)
            ) {
              return [];
            }

            return nodes.map(async (node) => {
              const target = moduleUse(node)?.target;

              if (!target || !isStringLiteralLikeNode(target)) {
                return;
              }

              const resolution =
                await program.getResolvedModuleFromModuleSpecifier(
                  target,
                  source.fileName
                );

              if (
                !resolution ||
                pathKey(resolution.resolvedFileName) ===
                  pathKey(source.fileName)
              ) {
                return;
              }

              const sliceExports = entries.get(
                relativeName(packageRoot, resolution.resolvedFileName)
              );

              if (!sliceExports) {
                return;
              }

              const names = importedNames(node);

              for (const entry of sliceExports) {
                if (names === null || names.includes(entry.name)) {
                  const consumers = from.startsWith(sourcePrefix)
                    ? entry.production
                    : entry.tests;

                  consumers.add(from);
                }
              }
            });
          })
        );

        return sortStrings(
          [...entries.values()].flat().flatMap((entry) => {
            if (
              !entry.reExport ||
              entry.external ||
              entry.production.size > 0
            ) {
              return [];
            }

            const suffix =
              entry.tests.size === 0
                ? ""
                : ` (test-only: ${sortStrings(entry.tests).join(", ")})`;

            return [
              `${entry.file}:${entry.name} has no production consumers${suffix}`,
            ];
          })
        );
      });
    })
  );

  yield* check(violations);
});

const collectionMutators = new Map([
  ["push", "Array"],
  ["set", "Map"],
  ["add", "Set"],
]);

const collectReadonlyViolations = async (
  project: Project,
  type: Type,
  label: string,
  checkWritableFields: boolean
): Promise<readonly string[]> => {
  const { checker } = project;
  const violations = new Set<string>();

  await walkResolvedTypes(checker, type, label, {
    async inspect({ origin, symbol, trail, type: current }) {
      const normalized = normalizePath(origin);
      const name = symbol?.name ?? "";

      if (
        standardLibrary(normalized) &&
        ["Array", "Map", "Set"].includes(name)
      ) {
        violations.add(`${trail} exposes mutable ${name}`);
      } else if (current.isTupleType()) {
        const tuple = await current.getTarget();

        if (!tuple.readonly) {
          violations.add(`${trail} exposes mutable tuple`);
        }
      }

      return (
        !standardLibrary(normalized) &&
        !normalized.includes("/node_modules/") &&
        !current.isTupleType() &&
        !current.isIntersectionType()
      );
    },
    async inspectMember({ trail }, member) {
      const collection = collectionMutators.get(member.name);

      if (
        collection !== undefined &&
        member.declarations.some(({ path: file }) => standardLibrary(file))
      ) {
        violations.add(`${trail} exposes mutable ${collection}`);
      }

      if (
        member.declarations.some(({ path: file }) =>
          normalizePath(file).includes("/node_modules/")
        )
      ) {
        return false;
      }

      const method = [
        SymbolFlags.Method,
        SymbolFlags.Method + SymbolFlags.Transient,
      ].includes(member.flags);

      if (
        checkWritableFields &&
        !method &&
        !(await checker.isReadonlySymbol(member))
      ) {
        violations.add(`${trail}.${member.name} is writable`);
      }

      return !checkWritableFields || !method;
    },
    inspectIndex({ trail }, isReadonly) {
      if (checkWritableFields && !isReadonly) {
        violations.add(`${trail} exposes a writable index signature`);
      }
    },
  });

  return sortStrings(violations);
};

export interface ReadonlyBoundaryTarget {
  readonly file: string;
  readonly exportName: string;
  /** Optional property on the export (e.g. `"Type"` for an Effect Schema or `"Service"` for a Context.Service). */
  readonly member?: string;
  readonly label?: string;
  readonly checkWritableFields?: boolean;
}

export interface DeepReadonlyBoundaryOptions {
  readonly boundaries: readonly ReadonlyBoundaryTarget[];
  /** Whether to reject writable object properties and index signatures in addition to mutable collections. Defaults to `true`. */
  readonly checkWritableFields?: boolean;
}

/** Verifies exported boundary types expose no mutable Array/Map/Set, mutable tuples, or writable fields. */
export const assertDeepReadonlyBoundaries = Effect.fn(
  "Testing.assertDeepReadonlyBoundaries"
)(function* assertDeepReadonlyBoundaries(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  options: DeepReadonlyBoundaryOptions
) {
  const violations = yield* withProject(projectOrOptions, (arch) =>
    fromApi(async () => {
      const { checker } = arch.project;
      const defaultWritableCheck = options.checkWritableFields ?? true;

      const results = await Promise.all(
        options.boundaries.map(async (boundary) => {
          const label = boundary.label ?? boundary.exportName;
          const filePath = joinFile(arch.rootDir, boundary.file);

          const symbol = await resolveExportedSymbol(
            arch.project,
            filePath,
            boundary.exportName
          );

          if (!symbol) {
            return [
              `Missing boundary export ${boundary.file}:${boundary.exportName}`,
            ];
          }

          const baseType = await resolveExportType(checker, symbol);

          const targetType =
            boundary.member === undefined
              ? baseType
              : await resolveMemberType(checker, baseType, boundary.member);

          if (!targetType) {
            return [`Missing boundary member ${label}.${boundary.member}`];
          }

          return await collectReadonlyViolations(
            arch.project,
            targetType,
            label,
            boundary.checkWritableFields ?? defaultWritableCheck
          );
        })
      );

      return sortStrings(results.flat());
    })
  );

  yield* check(violations);
});

export interface BrandOwner {
  readonly file: string;
  readonly exportName: string;
}

export type BrandCheck =
  | {
      readonly file: string;
      readonly exportName: string;
      readonly member?: string;
      readonly field: string;
      readonly brand: string;
      readonly label?: string;
    }
  | {
      readonly file: string;
      readonly exportName: string;
      readonly member?: string;
      readonly method: string;
      readonly parameter: number;
      readonly brand: string;
      readonly label?: string;
    };

export interface BrandedBoundaryOptions {
  readonly brands: Readonly<Record<string, BrandOwner>>;
  readonly checks: readonly BrandCheck[];
}

const checkBrandPreserved = async (
  project: Project,
  actualType: Type,
  canonicalType: Type,
  label: string,
  brandName: string
): Promise<string | null> => {
  const { checker } = project;
  const actual = await actualType.getNonNullableType();

  if (
    [TypeFlags.Any, TypeFlags.Never].some(
      (flag) => actual.flags === flag || canonicalType.flags === flag
    ) ||
    !(await canonicalType.getProperty("~effect/Brand")) ||
    !(await checker.isTypeAssignableTo(actual, canonicalType))
  ) {
    return `${label} must preserve canonical ${brandName}`;
  }

  return null;
};

/** Verifies boundary fields and method parameters preserve canonical branded Effect types. */
export const assertBrandedBoundaries = Effect.fn(
  "Testing.assertBrandedBoundaries"
)(function* assertBrandedBoundaries(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  options: BrandedBoundaryOptions
) {
  const violations = yield* withProject(projectOrOptions, (arch) =>
    fromApi(async () => {
      const { checker } = arch.project;
      const brandsByName = new Map(Object.entries(options.brands));
      const brandCache = new Map<string, Type | null>();

      const resolveBrand = async (brandName: string): Promise<Type | null> => {
        const cached = brandCache.get(brandName);

        if (cached !== undefined) {
          return cached;
        }

        const owner = brandsByName.get(brandName);

        if (!owner) {
          brandCache.set(brandName, null);

          return null;
        }

        const symbol = await resolveExportedSymbol(
          arch.project,
          joinFile(arch.rootDir, owner.file),
          owner.exportName
        );

        const type = symbol
          ? await checker.getDeclaredTypeOfSymbol(symbol)
          : null;

        brandCache.set(brandName, type);

        return type;
      };

      const found = await Promise.all(
        options.checks.map(async (item): Promise<readonly string[]> => {
          const canonical = await resolveBrand(item.brand);

          if (!canonical) {
            return [`Missing canonical brand ${item.brand}`];
          }

          const symbol = await resolveExportedSymbol(
            arch.project,
            joinFile(arch.rootDir, item.file),
            item.exportName
          );

          if (!symbol) {
            return [`Missing boundary export ${item.file}:${item.exportName}`];
          }

          const baseType = await resolveExportType(checker, symbol);

          const surfaceType =
            item.member === undefined
              ? baseType
              : await resolveMemberType(checker, baseType, item.member);

          if (!surfaceType) {
            return [
              `Missing boundary member ${item.exportName}.${item.member}`,
            ];
          }

          if ("field" in item) {
            const label = item.label ?? `${item.exportName}.${item.field}`;

            const fieldType = await resolveMemberType(
              checker,
              surfaceType,
              item.field
            );

            if (!fieldType) {
              return [`Missing boundary member ${label}`];
            }

            const violation = await checkBrandPreserved(
              arch.project,
              fieldType,
              canonical,
              label,
              item.brand
            );

            return violation === null ? [] : [violation];
          }

          const callable = await resolveMemberType(
            checker,
            surfaceType,
            item.method
          );

          if (!callable) {
            return [
              `Missing boundary method ${item.exportName}.${item.method}`,
            ];
          }

          const signatures = await callable.getCallSignatures();

          if (signatures.length === 0) {
            return [
              `Missing call signature for ${item.exportName}.${item.method}`,
            ];
          }

          const paramViolations = await Promise.all(
            signatures.map(async (signature) => {
              const params = await signature.getParameters();
              const param = params[item.parameter];

              if (!param) {
                return `Missing parameter ${item.parameter + 1} for ${item.exportName}.${item.method}`;
              }

              const label =
                item.label ??
                `${item.exportName}.${item.method} parameter ${param.name}`;

              return await checkBrandPreserved(
                arch.project,
                await checker.getTypeOfSymbol(param),
                canonical,
                label,
                item.brand
              );
            })
          );

          return paramViolations.filter(
            (violation): violation is string => violation !== null
          );
        })
      );

      return sortStrings(found.flat());
    })
  );

  yield* check(violations);
});

const effectOrigin = (file: string, module: string) => {
  const normalized = normalizePath(file);

  return (
    normalized.includes("/node_modules/effect/") &&
    path.posix
      .basename(normalized)
      .replace(/(?:\.d)?\.ts$/u, "")
      .toLowerCase() === module.toLowerCase()
  );
};

const isEffectApi = (
  symbol: CompilerSymbol,
  module: string,
  names: readonly string[]
) =>
  names.includes(symbol.name) &&
  symbol.declarations.some(({ path: file }) => effectOrigin(file, module));

const defaultForbiddenPackages = [
  /\/node_modules\/@effect\/platform-node(?:-shared)?\//u,
  /\/node_modules\/@effect\/platform-bun\//u,
  /\/node_modules\/@effect\/sql-sqlite-(?:node|bun)\//u,
] as const;

const defaultServerSpecifiers =
  /^(?:node:|@effect\/platform-node|@effect\/platform-bun|@effect\/sql-sqlite-(?:node|bun))/u;

export interface ClientSignatureIsolationOptions {
  /** Root-relative client entry modules whose exported types must not leak server types. */
  readonly clientEntries: readonly string[];
  /** Explicit root-relative server modules (in addition to detected server modules). */
  readonly serverEntries?: readonly string[];
  /** Additional regexes matching forbidden dependency paths in `node_modules/`. */
  readonly forbiddenPackages?: readonly RegExp[];
  /** Regex matching runtime import specifiers that mark a module as server-only. */
  readonly serverSpecifiers?: RegExp;
  /** Whether calls to `Layer.*` or `Context.Service`/`Reference` mark a module as server-only. Defaults to `true`. */
  readonly detectEffectServerApis?: boolean;
}

/** Verifies exported client signatures do not leak server-only modules or forbidden platform types. */
export const assertClientSignatureIsolation = Effect.fn(
  "Testing.assertClientSignatureIsolation"
)(function* assertClientSignatureIsolation(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  options: ClientSignatureIsolationOptions
) {
  const violations = yield* withProject(projectOrOptions, (arch) =>
    Effect.gen(function* checkClientSignatures() {
      const graph = yield* arch.readGraph;
      const files = yield* loadSemanticFiles(arch.project, arch.rootDir);
      const { checker, program } = arch.project;
      const extraForbidden = options.forbiddenPackages ?? [];

      const forbiddenPatterns = [
        ...defaultForbiddenPackages,
        ...extraForbidden,
      ];

      const serverSpecifiers =
        options.serverSpecifiers ?? defaultServerSpecifiers;

      const detectEffectServerApis = options.detectEffectServerApis ?? true;
      const clientEntries = options.clientEntries.map(slicePath);
      const clientEntrySet = new Set(clientEntries);

      const isForbiddenPackage = (file: string) => {
        const normalized = normalizePath(file);

        return forbiddenPatterns.some((pattern) => {
          pattern.lastIndex = 0;

          return pattern.test(normalized);
        });
      };

      return yield* fromApi(async () => {
        const serverModules = new Set<string>(
          (options.serverEntries ?? []).map(slicePath)
        );

        for (const { from, kind, specifier } of graph.imports) {
          serverSpecifiers.lastIndex = 0;

          if (kind !== "type" && serverSpecifiers.test(specifier)) {
            serverModules.add(from);
          }
        }

        if (detectEffectServerApis) {
          const calls = files.flatMap(({ nodes }) =>
            nodes.filter(isCallExpression)
          );

          const symbols =
            calls.length === 0
              ? []
              : await checker.getSymbolAtLocation(
                  calls.map(({ expression }) => expression)
                );

          await Promise.all(
            calls.map(async (call, index) => {
              const raw = symbols[index];

              if (!raw) {
                return;
              }

              const api = await unalias(checker, raw);

              if (
                isEffectApi(api, "Context", ["Service", "Reference"]) ||
                api.declarations.some(
                  ({ path: origin }) =>
                    isForbiddenPackage(origin) ||
                    normalizePath(origin)
                      .toLowerCase()
                      .includes("/node_modules/effect/dist/layer.")
                )
              ) {
                serverModules.add(
                  relativeName(arch.rootDir, call.getSourceFile().fileName)
                );
              }
            })
          );
        }

        const runtimeEdges = graph.edges.filter(({ kind }) => kind !== "type");
        let previousSize = -1;

        while (serverModules.size !== previousSize) {
          previousSize = serverModules.size;

          for (const { from, to } of runtimeEdges) {
            if (serverModules.has(to)) {
              serverModules.add(from);
            }
          }
        }

        const serverPaths = new Map<string, string>(
          [...serverModules].flatMap((file) =>
            clientEntrySet.has(file)
              ? []
              : [
                  [
                    canonicalPath(program, joinFile(arch.rootDir, file)),
                    file,
                  ] as const,
                ]
          )
        );

        const classify = (origin: string) => {
          const normalized = normalizePath(origin);

          if (isForbiddenPackage(normalized)) {
            return normalized.split("/node_modules/").at(-1);
          }

          return serverPaths.get(canonicalPath(program, origin));
        };

        const found = new Set<string>();

        await Promise.all(
          clientEntries.map(async (file) => {
            const fullPath = joinFile(arch.rootDir, file);
            const module = await checker.getSymbolOfSourceFile(fullPath);

            if (!module) {
              found.add(`Missing client entry ${file}`);

              return;
            }

            const exports = await checker.getExportsOfModule(module);

            await Promise.all(
              exports.map(async (exported) => {
                const symbol = await unalias(checker, exported);
                const label = `${file}:${exported.name}`;
                const origin = symbol.declarations[0]?.path ?? "";
                const directLeak = classify(origin);

                if (
                  directLeak !== undefined &&
                  canonicalPath(program, origin) !==
                    canonicalPath(program, fullPath)
                ) {
                  found.add(`${label} exposes server type from ${directLeak}`);
                }

                const types = await Promise.all([
                  checker.getTypeOfSymbol(symbol),
                  checker.getDeclaredTypeOfSymbol(symbol),
                ]);

                await Promise.all(
                  types
                    .filter((type) => !type.isErrorType())
                    .map(async (type) => {
                      await walkResolvedTypes(checker, type, label, {
                        inspect({ aliasOrigin, origin: source, trail }) {
                          const leak =
                            classify(source) ??
                            (aliasOrigin === undefined
                              ? undefined
                              : classify(aliasOrigin));

                          if (leak !== undefined) {
                            found.add(
                              `${trail} exposes server type from ${leak}`
                            );

                            return false;
                          }

                          const normalized = normalizePath(source);

                          return (
                            !normalized.includes("/node_modules/") &&
                            !standardLibrary(normalized)
                          );
                        },
                      });
                    })
                );
              })
            );
          })
        );

        return sortStrings(found);
      });
    })
  );

  yield* check(violations);
});

const bindingOf = (node: Node): string | null => {
  const { parent } = node;

  if (parent === undefined) {
    return null;
  }

  if (isVariableDeclaration(parent) && isIdentifier(parent.name)) {
    return parent.name.text;
  }

  return bindingOf(parent);
};

const possibleCallee = (expression: Expression): boolean =>
  isIdentifier(expression) ||
  isElementAccessExpression(expression) ||
  isPropertyAccessExpression(expression) ||
  (isParenthesizedExpression(expression) &&
    possibleCallee(expression.expression));

const visitCalls = (
  node: Node,
  calls: CallExpression[],
  otherUses: Set<string>
): void => {
  if (isCallExpression(node) && possibleCallee(node.expression)) {
    calls.push(node);
  }

  if (isIdentifier(node)) {
    const { parent } = node;
    const directCall = isCallExpression(parent) && parent.expression === node;

    const declarationName =
      (isVariableDeclaration(parent) ||
        isFunctionDeclaration(parent) ||
        isFunctionExpression(parent) ||
        isImportSpecifier(parent)) &&
      parent.name === node;

    if (!directCall && !declarationName) {
      otherUses.add(node.text);
    }
  }

  node.forEachChild((child) => {
    visitCalls(child, calls, otherUses);
  });
};

const hasOwnSignature = async (
  project: Project,
  symbol: CompilerSymbol,
  probeFiles: ReadonlySet<string>
) => {
  const target = await unalias(project.checker, symbol);
  const [declaration] = target.declarations;

  if (declaration === undefined || probeFiles.has(pathKey(declaration.path))) {
    return false;
  }

  if (target.flags === SymbolFlags.Function) {
    return target.declarations.every(
      ({ path: file }) => !probeFiles.has(pathKey(file))
    );
  }

  if (
    target.flags !== SymbolFlags.BlockScopedVariable ||
    target.declarations.length !== 1
  ) {
    return false;
  }

  const node = await declaration.resolve(project);

  if (
    node === undefined ||
    !isVariableDeclaration(node) ||
    !isVariableDeclarationList(node.parent)
  ) {
    return false;
  }

  const ownSignature = node.type
    ? isFunctionTypeNode(node.type)
    : node.initializer !== undefined &&
      (isArrowFunction(node.initializer) ||
        isFunctionExpression(node.initializer));

  const keyword = ownSignature ? node.parent.getFirstToken() : undefined;

  return keyword !== undefined && isConstKeyword(keyword);
};

const findCandidateCalls = async (
  project: Project,
  files: readonly SourceFile[],
  probeFiles: ReadonlySet<string>
) => {
  const calls: CallExpression[] = [];
  const bareCalls: CallExpression[] = [];

  for (const file of files) {
    const otherUses = new Set<string>();
    const fileCalls: CallExpression[] = [];
    visitCalls(file, fileCalls, otherUses);
    calls.push(...fileCalls);

    for (const call of fileCalls) {
      const { expression } = call;

      if (isIdentifier(expression) && !otherUses.has(expression.text)) {
        bareCalls.push(call);
      }
    }
  }

  const symbols =
    bareCalls.length === 0
      ? []
      : await project.checker.getSymbolAtLocation(
          bareCalls.map(({ expression }) => expression)
        );

  const ownSignatures = new Map<number, Promise<boolean>>();

  const ownCalls = await Promise.all(
    bareCalls.map(async (call, index): Promise<CallExpression | null> => {
      const symbol = symbols[index];

      if (symbol === undefined) {
        return null;
      }

      let ownSignature = ownSignatures.get(symbol.id);

      if (ownSignature === undefined) {
        ownSignature = hasOwnSignature(project, symbol, probeFiles);
        ownSignatures.set(symbol.id, ownSignature);
      }

      return (await ownSignature) ? call : null;
    })
  );

  const omitted = new Set(ownCalls);

  return calls.filter((call) => !omitted.has(call));
};

export interface JsonCodecInventoryOptions {
  /** Exact registered inventory of JSON codec boundary identifiers. */
  readonly expected: readonly string[];
  /** Optional subset of root-relative files to inspect. */
  readonly onlyFiles?: readonly string[];
  /** Formatter for each discovered boundary. Defaults to `({ name }) => name`. */
  readonly formatBoundary?: (info: {
    readonly file: string;
    readonly name: string;
  }) => string;
}

const resolveFromJsonStringProbe = async (
  project: Project,
  sources: readonly SourceFile[]
): Promise<CompilerSymbol | null> => {
  const { checker } = project;

  const imports = sources.flatMap(({ imports: list }) =>
    list.filter(isStringLiteralLikeNode)
  );

  const schemaImport =
    imports.find(({ text }) => text === "effect/Schema") ??
    imports.find(({ text }) => text === "effect");

  if (!schemaImport) {
    return null;
  }

  const moduleSymbol = await checker.getSymbolAtLocation(schemaImport);

  if (!moduleSymbol) {
    return null;
  }

  const exported = async (
    module: CompilerSymbol,
    name: string
  ): Promise<CompilerSymbol | null> => {
    const symbol = await checker.getMemberInModuleExports(module, name);

    if (!symbol) {
      return null;
    }

    const target = await unalias(checker, symbol);

    return (await checker.isUnknownSymbol(target)) ? null : target;
  };

  const schemaModule =
    schemaImport.text === "effect"
      ? await exported(moduleSymbol, "Schema")
      : moduleSymbol;

  if (!schemaModule) {
    return null;
  }

  return await exported(schemaModule, "fromJsonString");
};

/** Verifies every resolved `Schema.fromJsonString` call matches the registered codec inventory. */
export const assertJsonCodecInventory = Effect.fn(
  "Testing.assertJsonCodecInventory"
)(function* assertJsonCodecInventory(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  options: JsonCodecInventoryOptions
) {
  const formatBoundary =
    options.formatBoundary ?? (({ name }: { readonly name: string }) => name);

  const violations = yield* withProject(projectOrOptions, (arch) =>
    Effect.gen(function* inspectCodecs() {
      const semantic = yield* loadSemanticFiles(arch.project, arch.rootDir);

      const onlySet =
        options.onlyFiles === undefined
          ? undefined
          : new Set(options.onlyFiles.map(slicePath));

      const sources = semantic.flatMap(({ source }) =>
        onlySet === undefined ||
        onlySet.has(relativeName(arch.rootDir, source.fileName))
          ? [source]
          : []
      );

      return yield* fromApi(async () => {
        const { checker } = arch.project;
        const probe = await resolveFromJsonStringProbe(arch.project, sources);

        if (!probe) {
          return options.expected.length === 0
            ? []
            : [
                `Missing JSON codec boundaries: ${sortStrings(options.expected).join(", ")}`,
              ];
        }

        const declarationFiles = new Set(
          probe.declarations.map(({ path: file }) => pathKey(file))
        );

        const matchesProbe = async (
          declaration: NonNullable<Signature["declaration"]>
        ) => {
          const node = await declaration.resolve(arch.project);
          const parent = node?.parent;

          const name =
            (node && isFunctionDeclaration(node) ? node.name : undefined) ??
            (parent && isPropertySignatureDeclaration(parent)
              ? parent.name
              : undefined);

          const symbol = name && (await checker.getSymbolAtLocation(name));

          return symbol?.id === probe.id;
        };

        const declarationCache = new Map<string, Promise<boolean>>();

        const isJsonCodecSignature = (
          signature: Signature | undefined
        ): Promise<boolean> | null => {
          const declaration = signature?.declaration;

          if (
            declaration === undefined ||
            !declarationFiles.has(pathKey(declaration.path))
          ) {
            return null;
          }

          const key = `${pathKey(declaration.path)}:${declaration.index}`;
          let cached = declarationCache.get(key);

          if (cached === undefined) {
            cached = matchesProbe(declaration);
            declarationCache.set(key, cached);
          }

          return cached;
        };

        const calls = await findCandidateCalls(
          arch.project,
          sources,
          declarationFiles
        );

        const types =
          calls.length === 0
            ? []
            : await checker.getTypeAtLocation(
                calls.map(({ expression }) => expression)
              );

        const distinctTypes = new Map<number, Type>();

        for (const type of types) {
          if (type !== undefined && !distinctTypes.has(type.id)) {
            distinctTypes.set(type.id, type);
          }
        }

        const candidateFlags = new Map(
          await Promise.all(
            [...distinctTypes.entries()].map(async ([id, type]) => {
              const sigs = await checker.getSignaturesOfType(
                type,
                SignatureKind.Call
              );

              const matched = await Promise.all(
                sigs.map(
                  async (sig) => (await isJsonCodecSignature(sig)) === true
                )
              );

              return [id, matched.some(Boolean)] as const;
            })
          )
        );

        const matchedCalls = calls.filter((_, index) => {
          const type = types[index];

          return type !== undefined && candidateFlags.get(type.id) === true;
        });

        const unclassified: string[] = [];
        const discovered: string[] = [];

        await Promise.all(
          matchedCalls.map(async (call) => {
            const sig = await checker.getResolvedSignature(call);

            if ((await isJsonCodecSignature(sig)) !== true) {
              return;
            }

            const { column, file, line } = locationOf(arch.rootDir, call);
            const name = bindingOf(call);

            if (name === null || name === "") {
              unclassified.push(
                `Unclassified json boundary at ${file}:${line}:${column}; give it an explicit binding`
              );

              return;
            }

            discovered.push(formatBoundary({ file, name }));
          })
        );

        const expectedSorted = sortStrings(options.expected);
        const discoveredSorted = sortStrings(discovered);
        const expectedCounts = new Map<string, number>();

        for (const item of expectedSorted) {
          expectedCounts.set(item, (expectedCounts.get(item) ?? 0) + 1);
        }

        const unexpected: string[] = [];

        for (const item of discoveredSorted) {
          const remaining = expectedCounts.get(item) ?? 0;

          if (remaining > 0) {
            expectedCounts.set(item, remaining - 1);
          } else {
            unexpected.push(item);
          }
        }

        const missing: string[] = [];

        for (const [item, remaining] of expectedCounts) {
          for (let index = 0; index < remaining; index += 1) {
            missing.push(item);
          }
        }

        const issues = [...sortStrings(unclassified)];

        if (unexpected.length > 0) {
          issues.push(
            `Unregistered JSON codec boundaries: ${unexpected.join(", ")}`
          );
        }

        if (missing.length > 0) {
          issues.push(`Missing JSON codec boundaries: ${missing.join(", ")}`);
        }

        return issues;
      });
    })
  );

  yield* check(violations);
});

export interface UnsafeIndexLookupOptions {
  /** Root-relative files exempt from unsafe index lookup checks. */
  readonly ignoreFiles?: readonly string[];
}

const isStringLikeType = (type: Type): boolean =>
  (type.isIntrinsicType() && type.intrinsicName === "string") ||
  type.isStringLiteralType() ||
  type.isTemplateLiteralType() ||
  type.isStringMappingType();

const isIgnoredLookupObject = (type: Type): boolean =>
  type.isErrorType() ||
  isStringLikeType(type) ||
  (type.isIntrinsicType() &&
    ["any", "never", "unknown"].includes(type.intrinsicName));

const isBoundedKeyType = async (type: Type): Promise<boolean> => {
  const nonNull = await type.getNonNullableType();

  if (nonNull.isLiteralType() || nonNull.isUniqueESSymbolType()) {
    return true;
  }

  if (nonNull.isUnionType()) {
    const parts = await nonNull.getTypes();

    if (parts.length === 0) {
      return false;
    }

    const checks = await Promise.all(parts.map(isBoundedKeyType));

    return checks.every(Boolean);
  }

  return false;
};

const isUnsafeIndexedObject = async (
  checker: Checker,
  type: Type
): Promise<boolean> => {
  const nonNull = await type.getNonNullableType();

  if (isIgnoredLookupObject(nonNull)) {
    return false;
  }

  if (nonNull.isUnionType()) {
    const parts = await nonNull.getTypes();

    const results = await Promise.all(
      parts.map(async (part) => await isUnsafeIndexedObject(checker, part))
    );

    return results.some(Boolean);
  }

  if (nonNull.isTupleType() || (await checker.isArrayType(nonNull))) {
    return false;
  }

  const stringIndex = await nonNull.getStringIndexType();

  if (stringIndex !== undefined) {
    return true;
  }

  // Why: Typed arrays and ArrayLike<T> have only a numeric index signature, never
  // a string or template-literal index signature, yielding 0% false positives.
  if (await checker.isArrayLikeType(nonNull)) {
    return false;
  }

  const infos = await nonNull.getIndexInfos();

  return infos.some(({ keyType }) => isStringLikeType(keyType));
};

/** Rejects dynamic `obj[key]` lookups on `Record`/string-index-signature types with 0% FP on arrays/tuples/typed arrays. */
export const assertNoUnsafeIndexLookup = Effect.fn(
  "Testing.assertNoUnsafeIndexLookup"
)(function* assertNoUnsafeIndexLookup(
  projectOrOptions: ArchitectureProject | ProjectOptions,
  options: UnsafeIndexLookupOptions = {}
) {
  const ignored = new Set((options.ignoreFiles ?? []).map(slicePath));

  const violations = yield* withProject(projectOrOptions, (arch) =>
    Effect.gen(function* inspectElementAccesses() {
      const semantic = yield* loadSemanticFiles(arch.project, arch.rootDir);
      const { checker } = arch.project;

      const accesses: ElementAccessExpression[] = [];

      for (const { nodes, source } of semantic) {
        if (ignored.has(relativeName(arch.rootDir, source.fileName))) {
          continue;
        }

        for (const node of nodes) {
          if (!isElementAccessExpression(node)) {
            continue;
          }

          const key = node.argumentExpression;

          if (
            isStringLiteralLikeNode(key) ||
            isNumericLiteral(key) ||
            isNoSubstitutionTemplateLiteral(key)
          ) {
            continue;
          }

          accesses.push(node);
        }
      }

      if (accesses.length === 0) {
        return [];
      }

      return yield* fromApi(async () => {
        // Why: Batch all object and key expressions into a single TypeChecker RPC.
        const types = await checker.getTypeAtLocation(
          accesses.flatMap((access) => [
            access.expression,
            access.argumentExpression,
          ])
        );

        const found = await Promise.all(
          accesses.map(async (access, index): Promise<string | null> => {
            const objectType = types[index * 2];
            const keyType = types[index * 2 + 1];

            if (!objectType || !keyType) {
              return null;
            }

            if (await isBoundedKeyType(keyType)) {
              return null;
            }

            if (!(await isUnsafeIndexedObject(checker, objectType))) {
              return null;
            }

            const { column, file, line } = locationOf(arch.rootDir, access);

            return `Unsafe dynamic index lookup ${access.getText()} at ${file}:${line}:${column}; use Map or Record.get instead of Record[string]`;
          })
        );

        return sortStrings(
          found.filter((item): item is string => item !== null)
        );
      });
    })
  );

  yield* check(violations);
});
