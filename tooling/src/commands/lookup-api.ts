import {
  Array,
  Console,
  Effect,
  FileSystem,
  Option,
  Order,
  Path,
  Runtime,
  Schema,
} from "effect";
import { parseSync } from "oxc-parser";
import type {
  Declaration,
  Program,
  Span,
  Statement,
  TSType,
  TSSignature,
} from "oxc-parser";

import { discoverAdapters } from "#commands/lookup-adapters";

export class LookupApiError extends Schema.TaggedError<
  LookupApiError,
  { readonly brand: unique symbol }
>()("LookupApiError", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export interface ApiMatch {
  readonly modulePath: string;
  readonly symbol: string;
  readonly kind: string;
  readonly file: string;
  readonly line: number;
  readonly signature: string;
  readonly rank: number;
}

interface IndexedMatch extends ApiMatch {
  readonly inherited: boolean;
  readonly field: boolean;
}

const matchOrder = Order.combineAll<IndexedMatch>([
  // Compat: keep established members ahead of newly indexed fields within the same spelling, module and kind.
  Order.mapInput(Order.Number, (match) => Math.floor(match.rank / 2)),
  Order.mapInput(Order.Boolean, (match) => match.field),
  Order.mapInput(Order.Number, (match) => match.rank),
  Order.mapInput(Order.String, (match) => match.modulePath),
  Order.mapInput(Order.String, (match) => match.symbol),
  Order.mapInput(Order.Number, (match) => match.line),
]);

const normalizeModule = (relativeFile: string, pkg: string) => {
  const clean = relativeFile
    .replaceAll("\\", "/")
    .replace(/\.d\.ts$/u, "")
    .replace(/\.ts$/u, "");

  return clean === "index" ? pkg : `${pkg}/${clean.replace(/\/index$/u, "")}`;
};

const scoreMatch = (symbol: string, query: string): number => {
  if (symbol === query) {
    return 0;
  }

  const lowerSymbol = symbol.toLowerCase();
  const lowerQuery = query.toLowerCase();

  if (lowerSymbol === lowerQuery) {
    return 1;
  }

  if (lowerSymbol.startsWith(lowerQuery)) {
    return 2;
  }

  if (lowerSymbol.includes(lowerQuery)) {
    return 3;
  }

  return -1;
};

const lastName = (name: string) => name.slice(name.lastIndexOf(".") + 1);

const matchSymbol = (name: string, query: string, child?: string) => {
  // Why: --module effect/ui Command.make addresses make in the Command module.
  if (
    child !== undefined &&
    query.toLowerCase() === `${child}.${name.toLowerCase()}`
  ) {
    return name === query.slice(child.length + 1) ? 0 : 1;
  }

  if (query.includes(".")) {
    const expected = query.slice(0, query.lastIndexOf(".") + 1);
    const actual = name.slice(0, name.lastIndexOf(".") + 1);

    if (expected.toLowerCase() !== actual.toLowerCase()) {
      return -1;
    }
  }

  return scoreMatch(lastName(name), lastName(query));
};

const moduleName = (value: string) =>
  value
    .trim()
    .replace(/^\/?(?:effect\/)?/iu, "")
    .replace(/\/index$/iu, "")
    .toLowerCase();

const parseQuery = (raw: string, explicit: Option.Option<string>) => {
  const query = raw.trim();
  const dot = query.indexOf(".");

  if (Option.isSome(explicit)) {
    return { moduleFilter: moduleName(explicit.value), symbol: query };
  }

  if (dot > 0 && dot < query.length - 1) {
    return {
      moduleFilter: moduleName(query.slice(0, dot)),
      symbol: query.slice(dot + 1).trim(),
    };
  }

  return { moduleFilter: "", symbol: query };
};

const hintsFor = (names: readonly string[], usage: string) =>
  names.map((name): [string, string] => [name, usage]);

// Compat: these are migration examples, never substitute declarations for a miss.
const migrationHints = new Map([
  ...hintsFor(
    [
      "array.partitionMap",
      "array.partitionFilter",
      "array.partitionBy",
      "array.partitionWith",
      "result.partition",
    ],
    "Array.partition(items, toResult) returns [passes, fails]."
  ),
  ...hintsFor(
    ["exit.isInterrupted", "exit.hasInterruptsOnly"],
    "Exit.hasInterrupts(exit); pure interruption: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)."
  ),
  ...hintsFor(
    ["fiber.interruptFork", "fiber.interruptAsFork"],
    "fiber.interruptUnsafe(id) signals without waiting (id optional); yield* Fiber.interrupt(fiber) waits."
  ),
  ...hintsFor(
    [
      "cause.filterFailures",
      "cause.filterDefects",
      "cause.stripFailures",
      "cause.failures",
      "cause.partition",
    ],
    "Cause.fromReasons(cause.reasons.filter(predicate)); predicates: Cause.isFailReason, Cause.isDieReason, Cause.isInterruptReason."
  ),
  ...hintsFor(
    [
      "bytes.decodeUtf8",
      "encoding.decodeText",
      "encoding.decodeUtf8",
      "string.fromUint8Array",
      "schema.StringFromUint8Array",
    ],
    'Strict UTF-8: new TextDecoder("utf-8", { fatal: true }).decode(bytes) inside Effect.try.'
  ),
  ...hintsFor(
    ["bytes.fromString", "encoding.encodeUtf8", "schema.Uint8ArrayFromString"],
    "UTF-8: new TextEncoder().encode(text)."
  ),
  ...hintsFor(
    [
      "statement.withTransformer",
      "statement.setTransformer",
      "sqlstatement.withTransformer",
      "sql/statement.withTransformer",
      "sql/statement.setTransformer",
    ],
    "Import Statement from effect/sql; Effect.provideService(Statement.CurrentTransformer, transform)."
  ),
  ...hintsFor(
    [
      "workflow.isSuspended",
      "workflow.isComplete",
      "workflow/workflow.isSuspended",
      "workflow/workflow.isComplete",
    ],
    "yield* workflow.poll(id) gives an Option of Workflow.Suspended or Workflow.Complete (has exit)."
  ),
  ...hintsFor(
    ["schema.isNonBlank", "schema.NonBlankString"],
    "Schema.String.check(Schema.isPattern(/\\S/u)) accepts nonblank text, preserving spaces."
  ),
  ...hintsFor(
    ["schema.NonEmptyTrimmedString", "schema.NonEmptyTrimmedStringSchema"],
    "Schema.NonEmptyString.check(Schema.isTrimmed()) rejects padding."
  ),
  ...hintsFor(
    [
      "schema.RedactedFromSelf",
      "schema.RedactedFromString",
      "schema.RedactedFromUnknown",
    ],
    "Wrapped values: Schema.Redacted(Schema.String). Raw input: Schema.RedactedFromValue(Schema.String, { disallowEncode: true })."
  ),
  ...hintsFor(
    ["schema.isWellFormed", "schema.isStringWellFormed"],
    'Import String from "effect"; Schema.String.check(Schema.makeFilter(String.isWellFormed)).'
  ),
  ...hintsFor(
    ["effect.repeatWhile", "effect.repeatUntil"],
    "Effect.repeat(task, { until: done }) or { while: keepGoing }; include times for a repeat bound."
  ),
  [
    "stream.repeatEffect",
    "Stream.fromEffectRepeat(task) repeats until failure or end.",
  ],
  [
    "config.mapOrFail",
    "Config.mapEffect(config, validate) expects a ConfigError on failure.",
  ],
  [
    "configprovider.mapInputPath",
    "ConfigProvider.mapInput(provider, transformPath).",
  ],
  ["schema.PositiveInt", "Schema.Int.check(Schema.isGreaterThan(0))."],
  [
    "schema.isLengthBetween",
    "Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max)).",
  ],
  [
    "config.asEffect",
    "Config values are yieldable, e.g. yield* Config.String(key).",
  ],
]);

const missingMessage = (
  missing: readonly string[],
  explicit: Option.Option<string>
) => {
  const hints = new Set<string>();

  for (const raw of missing) {
    const { moduleFilter, symbol } = parseQuery(raw, explicit);
    const hint = migrationHints.get(`${moduleFilter}.${symbol}`);

    if (hint !== undefined) {
      hints.add(`Try: ${hint}`);
    }
  }

  return [
    `No Effect API declaration matched: ${missing.join(", ")}.`,
    ...hints,
  ].join("\n");
};

const inModule = (file: string, filter: string, directory: boolean) =>
  (filter === "" && !file.startsWith("@")) ||
  file === filter ||
  file.endsWith(`/${filter}`) ||
  (directory && file.startsWith(`${filter}/`));

const kinds = {
  ClassDeclaration: "class",
  ClassExpression: "class",
  FunctionDeclaration: "function",
  FunctionExpression: "function",
  TSDeclareFunction: "function",
  TSEmptyBodyFunctionExpression: "function",
  TSInterfaceDeclaration: "interface",
  TSModuleDeclaration: "namespace",
  TSTypeAliasDeclaration: "type",
  TSEnumDeclaration: "enum",
  TSImportEqualsDeclaration: "alias",
} as const;

const isDeclaration = (item: Statement): item is Declaration =>
  item.type === "VariableDeclaration" || Object.hasOwn(kinds, item.type);

const maxSignatureLength = 1200;

const lowerBound = <T>(
  values: readonly T[],
  target: number,
  position: (value: T) => number
) => {
  let left = 0;
  let right = values.length;

  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    const value = values[mid];

    if (value !== undefined && position(value) < target) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }

  return left;
};

const describeDeclaration = (
  source: string,
  span: Span,
  comments: readonly Span[]
) => {
  let cursor = span.start;
  let signature = "";

  for (
    let i = lowerBound(comments, span.start, (item) => item.start);
    i < comments.length;
    i += 1
  ) {
    const comment = comments[i];

    if (!comment) {
      break;
    }

    if (comment.start >= span.end) {
      break;
    }

    if (comment.start >= cursor) {
      signature += source.slice(cursor, comment.start);
      cursor = comment.end;
    }
  }

  signature = (signature + source.slice(cursor, span.end))
    .replaceAll(/\s*[\r\n]+\s*/gu, " ")
    .trim();

  return signature.length > maxSignatureLength
    ? `${signature.slice(0, maxSignatureLength)}…`
    : signature;
};

const serviceOperations = (
  annotation: TSType | undefined
): readonly TSSignature[] => {
  if (annotation === undefined) {
    return [];
  }

  const parts =
    annotation.type === "TSIntersectionType" ? annotation.types : [annotation];

  for (const part of parts) {
    if (
      part.type !== "TSTypeReference" ||
      part.typeName.type !== "TSQualifiedName" ||
      part.typeName.right.name !== "ServiceClass"
    ) {
      continue;
    }

    const operations = part.typeArguments?.params[2];

    if (operations?.type === "TSTypeLiteral") {
      return operations.members;
    }
  }

  return [];
};

const localBindings = (program: Program) => {
  const bindings = new Map<string, Span>();
  const services = new Map<string, readonly TSSignature[]>();

  for (const item of program.body) {
    if (item.type === "VariableDeclaration") {
      for (const { id } of item.declarations) {
        if (id.type === "Identifier") {
          bindings.set(id.name, item);

          const operations = serviceOperations(
            id.typeAnnotation?.typeAnnotation
          );

          if (operations.length > 0) {
            services.set(id.name, operations);
          }
        }
      }
    } else if ("id" in item && item.id?.type === "Identifier") {
      bindings.set(item.id.name, item);
    }
  }

  return { bindings, services };
};

const moduleKey = (modulePath: string) =>
  modulePath === "effect" ? "index" : moduleName(modulePath);

const kindRank = (kind: string) => {
  if (kind === "member" || kind === "namespace") {
    return 2;
  }

  return kind === "interface" || kind === "type" ? 1 : 0;
};

const matchRank = (match: ApiMatch, filter: string, score: number) => {
  const key = moduleKey(match.modulePath);
  const child = filter !== "" && key !== filter && !key.endsWith(`/${filter}`);

  const receiver = match.symbol
    .slice(0, match.symbol.lastIndexOf("."))
    .toLowerCase();

  const otherReceiver =
    match.kind === "member" && receiver !== key.split("/").at(-1);

  // Why: within a spelling match prefer Workflow.make to Activity.make, then Workflow.executionId to Any.executionId.
  const location = score * 2 + Number(child);
  const kind = location * 3 + kindRank(match.kind);

  return kind * 2 + Number(otherReceiver);
};

const namedMembers = (members: readonly TSSignature[]) =>
  members.flatMap((member) =>
    "key" in member && !member.computed && member.key.type === "Identifier"
      ? [{ name: member.key.name, member }]
      : []
  );

// Why: emitted Context.Service classes inherit their public operations from a local base.
const inheritedOperations = (
  decl: Declaration,
  services: ReadonlyMap<string, readonly TSSignature[]>
) =>
  decl.type === "ClassDeclaration" && decl.superClass?.type === "Identifier"
    ? namedMembers(services.get(decl.superClass.name) ?? [])
    : [];

const scanDeclarations = (
  relativePath: string,
  file: string,
  source: string,
  modulePath: string
) => {
  const { program, comments, errors } = parseSync(file, source);

  if (errors.length > 0) {
    throw new Error(errors[0]?.message);
  }

  const found: IndexedMatch[] = [];
  const { bindings, services } = localBindings(program);
  const interfaces = new Map<string, readonly TSSignature[]>();

  for (const item of program.body) {
    const decl =
      item.type === "ExportNamedDeclaration" ? item.declaration : item;

    if (decl?.type === "TSInterfaceDeclaration") {
      interfaces.set(decl.id.name, decl.body.body);
    }
  }

  const breaks = [...source.matchAll(/\n/gu)].map((match) => match.index);

  const record = (
    name: string,
    kind: string,
    span: Span,
    owner?: string,
    declaration = span,
    inherited = false,
    field = false
  ) => {
    const symbol = owner === undefined ? name : `${owner}.${name}`;

    found.push({
      inherited,
      field,
      modulePath,
      symbol,
      kind,
      file: relativePath,
      line: 1 + lowerBound(breaks, span.start, (value) => value),
      signature: describeDeclaration(source, declaration, comments),
      rank: 0,
    });
  };

  const recordFields = (decl: Declaration, prefix: string) => {
    if (decl.type === "ClassDeclaration") {
      for (const member of decl.body.body) {
        if (
          (member.type === "MethodDefinition" ||
            member.type === "PropertyDefinition") &&
          !member.computed &&
          member.key.type === "Identifier" &&
          member.key.name !== "constructor" &&
          member.accessibility !== "private" &&
          member.accessibility !== "protected"
        ) {
          record(
            member.key.name,
            "member",
            member,
            prefix,
            member,
            false,
            true
          );
        }
      }
    }

    if (
      decl.type === "TSTypeAliasDeclaration" &&
      decl.typeAnnotation.type === "TSTypeLiteral"
    ) {
      for (const { name, member } of namedMembers(
        decl.typeAnnotation.members
      )) {
        record(name, "member", member, prefix, member, false, true);
      }
    }
  };

  const recordBase = (decl: Declaration, prefix: string, owner?: string) => {
    if (decl.type === "TSInterfaceDeclaration" && owner === undefined) {
      const own = new Set(
        namedMembers(decl.body.body).map((item) => item.name)
      );

      for (const base of decl.extends) {
        if (base.expression.type === "Identifier" && !base.typeArguments) {
          for (const { name, member } of namedMembers(
            interfaces.get(base.expression.name) ?? []
          )) {
            if (!own.has(name)) {
              record(name, "member", member, prefix, member, true);
            }
          }
        }
      }
    }
  };

  const visit = (decl: Declaration, span: Span, owner?: string) => {
    if (decl.type === "VariableDeclaration") {
      for (const { id } of decl.declarations) {
        if (id.type === "Identifier") {
          record(id.name, decl.kind, span, owner);
        }
      }

      return;
    }

    if (!("id" in decl) || decl.id?.type !== "Identifier") {
      return;
    }

    const prefix =
      owner === undefined ? decl.id.name : `${owner}.${decl.id.name}`;

    for (const { name, member } of inheritedOperations(decl, services)) {
      record(name, "member", member, prefix);
    }

    record(decl.id.name, kinds[decl.type], span, owner);
    recordFields(decl, prefix);
    recordBase(decl, prefix, owner);

    if (decl.type === "TSInterfaceDeclaration") {
      for (const { name, member } of namedMembers(decl.body.body)) {
        record(name, "member", member, prefix);
      }
    }

    if (
      decl.type === "TSModuleDeclaration" &&
      decl.body?.type === "TSModuleBlock"
    ) {
      for (const child of decl.body.body) {
        if (child.type === "ExportNamedDeclaration" && child.declaration) {
          visit(child.declaration, child, prefix);
        } else if (file.endsWith(".d.ts") && isDeclaration(child)) {
          visit(child, child, prefix);
        }
      }
    }
  };

  for (const item of program.body) {
    if (
      item.type === "ExportAllDeclaration" &&
      item.exported?.type === "Identifier"
    ) {
      record(item.exported.name, "namespace", item);
    }

    if (item.type !== "ExportNamedDeclaration") {
      continue;
    }

    const decl = item.declaration;

    if (!decl) {
      for (const { exported, local } of item.specifiers) {
        if (exported.type === "Identifier") {
          const declaration =
            local.type === "Identifier" ? bindings.get(local.name) : undefined;

          record(exported.name, "alias", item, undefined, declaration);
        }
      }

      continue;
    }

    visit(decl, item);
  }

  return found;
};

const resolveManifest = Effect.fn("LookupApi.resolveManifest")(
  function* resolveManifest(pkg: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifest = `${pkg}/package.json`;

    // Compat: transformed modules may lack import.meta.resolve. Check the workspace installation first.
    for (const parent of ["../..", "../../.."]) {
      const local = path.resolve(
        import.meta.dirname,
        parent,
        "node_modules",
        manifest
      );

      if (yield* fs.exists(local)) {
        return local;
      }
    }

    const url = yield* Effect.try({
      try: () => new URL(import.meta.resolve(manifest)),
      catch: () =>
        LookupApiError.make({
          message: `Could not resolve ${manifest}. Run \`bun install --frozen-lockfile\` first.`,
        }),
    });

    return yield* path.fromFileUrl(url);
  }
);

const discoverApiFiles = Effect.fn("LookupApi.discoverApiFiles")(
  function* discoverApiFiles(pkg: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const manifestPath = yield* resolveManifest(pkg);

    const packageRoot = path.dirname(yield* fs.realPath(manifestPath));
    const dist = path.join(packageRoot, "dist");
    const useDist = yield* fs.exists(dist);
    const root = useDist ? dist : path.join(packageRoot, "src");

    if (!(yield* fs.exists(root))) {
      return yield* LookupApiError.make({
        message: `Declarations directory not found under ${packageRoot}.`,
      });
    }

    const files = yield* fs.glob(useDist ? "**/*.d.ts" : "**/*.ts", { root });

    return files.flatMap((relativeFile) => {
      const file = relativeFile.replaceAll("\\", "/");

      if (file.split("/").includes("internal")) {
        return [];
      }

      return [
        {
          file,
          pkg,
          packageRoot,
          root,
          modulePath: normalizeModule(file, pkg),
        },
      ];
    });
  }
);

const words = (value: string) =>
  value
    .replaceAll(/(?<lower>[a-z\d])(?<upper>[A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[\s_-]+/u);

const distance = (left: string, right: string) => {
  let row: number[] = Array.range(0, right.length);

  const target = right.split("");

  for (const [i, a] of left.split("").entries()) {
    const next = [i + 1];

    for (const [j, b] of target.entries()) {
      next.push(
        Math.min(
          (next[j] ?? 0) + 1,
          (row[j + 1] ?? 0) + 1,
          (row[j] ?? 0) + Number(a !== b)
        )
      );
    }

    row = next;
  }

  return row.at(-1) ?? 0;
};

const ownerOf = (name: string) =>
  name.slice(0, name.length - lastName(name).length).toLowerCase();

const sameOwner = (owner: string, candidate: string, child?: string) =>
  candidate === owner ||
  (child !== undefined && owner === `${child}.` && candidate === "");

const uniqueNames = (matches: readonly IndexedMatch[], limit: number) => {
  const seen = new Set<string>();
  const names: IndexedMatch[] = [];

  for (const match of matches) {
    const key = `${match.modulePath}.${match.symbol}`;

    if (!seen.has(key)) {
      seen.add(key);
      names.push(match);

      if (names.length === limit) {
        break;
      }
    }
  }

  return names;
};

const suggestionsFor = (
  query: string,
  entries: readonly ApiMatch[],
  child?: string
) => {
  const owner = ownerOf(query);
  const name = lastName(query);
  const lower = name.toLowerCase();
  const tokens = words(name).filter((token) => token.length >= 4);
  const suggestions: { label: string; score: number }[] = [];

  for (const entry of entries) {
    const receiver = ownerOf(entry.symbol);

    if (owner && !sameOwner(owner, receiver, child)) {
      continue;
    }

    const candidate = lastName(entry.symbol);

    if (candidate.startsWith("_")) {
      continue;
    }

    const difference = Math.abs(candidate.length - name.length);

    const edits =
      difference <= 2 && name.length <= 64
        ? distance(lower, candidate.toLowerCase())
        : 3;

    const related =
      tokens.length > 0 &&
      words(candidate).some((token) => tokens.includes(token));

    if (edits <= Math.min(2, Math.floor(name.length / 3)) || related) {
      suggestions.push({
        label: `${entry.modulePath}.${entry.symbol}`,
        score: edits * 100 + difference,
      });
    }
  }

  return suggestions;
};

// Invariant: a hit requires the same real path and identical source, even after a same-size reinstall.
const indexes = new Map<
  string,
  { source: string; entries: readonly IndexedMatch[] }
>();

const declarationIndex = (
  fullPath: string,
  relativePath: string,
  source: string,
  modulePath: string
) => {
  const key = `${modulePath}:${fullPath}`;
  const cached = indexes.get(key);

  if (cached?.source === source) {
    return cached.entries;
  }

  const entries = scanDeclarations(relativePath, fullPath, source, modulePath);

  if (indexes.size >= 48) {
    const oldest = indexes.keys().next().value;

    if (oldest !== undefined) {
      indexes.delete(oldest);
    }
  }

  indexes.set(key, { source, entries });

  return entries;
};

const searchBatch = Effect.fn("LookupApi.searchBatch")(function* searchBatch(
  queries: readonly string[],
  explicitModule: Option.Option<string>,
  limit: number,
  listMode?: boolean,
  workspaceRoot?: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = listMode === true;
  const directory = Option.isSome(explicitModule);
  const prefix = directory ? `${moduleName(explicitModule.value)}/` : undefined;

  const childOf = (modulePath: string) => {
    const key = moduleKey(modulePath);

    return prefix !== undefined && key.startsWith(prefix)
      ? key.slice(prefix.length)
      : undefined;
  };

  const wanted = queries.map((query) => {
    if (!list) {
      return parseQuery(query, explicitModule);
    }

    const [module, ...receiver] = query.trim().split(".");
    const name = directory ? query.trim() : receiver.join(".");

    return {
      moduleFilter: directory
        ? moduleName(explicitModule.value)
        : moduleName(module ?? ""),
      symbol: name ? `${name}.` : "",
    };
  });

  if (
    wanted.some(({ symbol, moduleFilter }) =>
      list
        ? !moduleFilter || symbol.includes("..")
        : symbol.split(".").includes("")
    )
  ) {
    return yield* LookupApiError.make({
      message: "Provide a non-empty symbol query.",
    });
  }

  if (!Number.isSafeInteger(limit) || limit < 1) {
    return yield* LookupApiError.make({
      message: "Provide a positive integer --limit per query.",
    });
  }

  const core = wanted.some(({ moduleFilter }) => !moduleFilter.startsWith("@"))
    ? yield* discoverApiFiles("effect")
    : [];

  const needsAdapter = new Set(
    wanted.filter(({ moduleFilter }, index) => {
      const raw = Option.getOrElse(explicitModule, () => queries[index] ?? "");

      return (
        moduleFilter !== "" &&
        !/^\/?effect\//iu.test(raw.trim()) &&
        (moduleFilter.startsWith("@") || !moduleFilter.includes("/")) &&
        !core.some(({ modulePath }) =>
          inModule(moduleKey(modulePath), moduleFilter, directory)
        )
      );
    })
  );

  const adapters =
    needsAdapter.size > 0
      ? yield* discoverAdapters(
          workspaceRoot ?? path.resolve(import.meta.dirname, "../../.."),
          [...needsAdapter].map(({ moduleFilter }) => moduleFilter)
        )
      : [];

  const sources = [
    ...core,
    ...adapters.map((entry) => ({
      ...entry,
      modulePath: normalizeModule(entry.file, entry.pkg),
    })),
  ];

  const candidates = sources.flatMap((candidate) => {
    const key = moduleKey(candidate.modulePath);

    const symbols = wanted.filter((request) => {
      const filter = request.moduleFilter;

      if (candidate.pkg === "effect") {
        return inModule(key, filter, directory);
      }

      if (!needsAdapter.has(request)) {
        return false;
      }

      return filter.startsWith("@")
        ? key === filter || (directory && key.startsWith(`${filter}/`))
        : key === `${candidate.pkg}/${filter}`;
    });

    return symbols.length > 0 ? [{ ...candidate, symbols }] : [];
  });

  const groups = yield* Effect.forEach(
    candidates,
    ({ file, symbols, packageRoot, root, modulePath }) =>
      Effect.gen(function* inspectFile() {
        const fullPath = path.join(root, file);

        const relativePath = path
          .relative(packageRoot, fullPath)
          .replaceAll("\\", "/");

        const source = yield* fs.readFileString(fullPath);

        if (symbols.every(({ moduleFilter }) => moduleFilter === "")) {
          const lower = source.toLowerCase();

          if (
            !symbols.some(({ symbol }) =>
              lower.includes(lastName(symbol).toLowerCase())
            )
          ) {
            return [];
          }
        }

        const entries = yield* Effect.try({
          try: () =>
            declarationIndex(fullPath, relativePath, source, modulePath),
          catch: () =>
            LookupApiError.make({
              message: `Could not parse Effect declarations in ${relativePath}.`,
            }),
        });

        return [{ entries, symbols, child: childOf(modulePath) }];
      }),
    { concurrency: 12 }
  );

  const all = groups.flat();

  return wanted.map((request) => {
    const { moduleFilter, symbol } = request;
    const scoped = all.filter((group) => group.symbols.includes(request));
    const matches: IndexedMatch[] = [];

    for (const { entries, child } of scoped) {
      for (const match of entries) {
        if (match.inherited && !list && !symbol.includes(".")) {
          continue;
        }

        const rank = list
          ? -Number(
              !sameOwner(symbol.toLowerCase(), ownerOf(match.symbol), child)
            )
          : matchSymbol(match.symbol, symbol, child);

        if (rank >= 0) {
          matches.push({
            ...match,
            rank: matchRank(match, moduleFilter, rank),
          });
        }
      }
    }

    const sorted = Array.sort(matches, matchOrder);

    const suggestions =
      matches.length === 0 && moduleFilter && !list
        ? scoped
            .flatMap(({ entries, child }) =>
              suggestionsFor(symbol, entries, child)
            )
            .toSorted(
              (a, b) => a.score - b.score || a.label.localeCompare(b.label)
            )
            .map((item) => item.label)
        : [];

    return {
      matches: list ? uniqueNames(sorted, limit) : sorted.slice(0, limit),
      suggestions: [...new Set(suggestions)].slice(0, 3),
    };
  });
});

export const findEffectApiMatches = Effect.fn("LookupApi.find")(
  function* findEffectApiMatches(
    query: string,
    options: {
      readonly module?: Option.Option<string>;
      readonly limit?: number;
    } = {}
  ) {
    const [matches] = yield* searchBatch(
      [query],
      options.module ?? Option.none(),
      options.limit ?? 20
    );

    return (
      matches?.matches.map(
        ({ modulePath, symbol, kind, file, line, signature, rank }) => ({
          modulePath,
          symbol,
          kind,
          file,
          line,
          signature,
          rank,
        })
      ) ?? []
    );
  }
);

export const lookupApi = Effect.fn("Tooling.lookupApi")(
  function* lookupApi(
    queries: readonly string[],
    moduleFilter: Option.Option<string>,
    limit: number,
    listMode?: boolean
  ) {
    const list = listMode === true;
    const groups = yield* searchBatch(queries, moduleFilter, limit, list);

    const missing = queries.filter(
      (_, index) => groups[index]?.matches.length === 0
    );

    const matches = groups.flatMap((group) => group.matches);

    if (matches.length > 0) {
      yield* Console.log(
        matches
          .map((match) =>
            list
              ? `${match.modulePath}.${match.symbol}`
              : `${match.modulePath} :: ${match.kind} ${match.symbol} (${match.file}:${match.line})\n${match.signature}`
          )
          .join(list ? "\n" : "\n\n")
      );
    }

    if (missing.length > 0) {
      return yield* LookupApiError.make({
        message: [
          missingMessage(missing, moduleFilter),
          ...groups.flatMap(({ suggestions }, index) =>
            suggestions.length
              ? [`Related to ${queries[index]}: ${suggestions.join(", ")}`]
              : []
          ),
        ].join("\n"),
      });
    }
  },
  Effect.tapErrorTag("LookupApiError", (failure) =>
    Console.error(failure.message)
  )
);

export { searchBatch };
