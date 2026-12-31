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
import type { Program, Span, TSInterfaceDeclaration } from "oxc-parser";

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

const matchOrder = Order.combineAll<ApiMatch>([
  Order.mapInput(Order.Number, (match) => match.rank),
  Order.mapInput(Order.String, (match) => match.modulePath),
  Order.mapInput(Order.String, (match) => match.symbol),
  Order.mapInput(Order.Number, (match) => match.line),
]);

const normalizeModule = (relativeFile: string) => {
  const clean = relativeFile
    .replaceAll("\\", "/")
    .replace(/\.d\.ts$/u, "")
    .replace(/\.ts$/u, "");

  return clean === "index"
    ? "effect"
    : `effect/${clean.replace(/\/index$/u, "")}`;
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

const inModule = (file: string, filter: string) =>
  filter === "" ||
  file === filter ||
  file.endsWith(`/${filter}`) ||
  file.startsWith(`${filter}/`);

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

const maxSignatureLength = 1200;

const describeDeclaration = (
  source: string,
  span: Span,
  comments: readonly Span[]
) => {
  let cursor = span.start;
  let signature = "";

  for (const comment of comments) {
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

const localBindings = (program: Program) => {
  const bindings = new Map<string, Span>();

  for (const item of program.body) {
    if (item.type === "VariableDeclaration") {
      for (const { id } of item.declarations) {
        if (id.type === "Identifier") {
          bindings.set(id.name, item);
        }
      }
    } else if ("id" in item && item.id?.type === "Identifier") {
      bindings.set(item.id.name, item);
    }
  }

  return bindings;
};

const moduleKey = (modulePath: string) =>
  modulePath === "effect" ? "index" : moduleName(modulePath);

const kindRank = (kind: string) => {
  if (kind === "member") {
    return 2;
  }

  return kind === "interface" || kind === "type" ? 1 : 0;
};

const interfaceMembers = (declaration: TSInterfaceDeclaration) =>
  declaration.body.body.flatMap((member) =>
    "key" in member && !member.computed && member.key.type === "Identifier"
      ? [{ name: member.key.name, member }]
      : []
  );

const scanDeclarations = (
  relativePath: string,
  file: string,
  source: string,
  queries: readonly string[]
) => {
  const { program, comments, errors } = parseSync(file, source);

  if (errors.length > 0) {
    throw new Error(errors[0]?.message);
  }

  const found: ApiMatch[] = [];
  const modulePath = normalizeModule(file);
  const bindings = localBindings(program);
  let cursor = 0;
  let line = 1;

  const record = (
    name: string,
    kind: string,
    span: Span,
    owner?: string,
    declaration = span
  ) => {
    if (!queries.some((query) => scoreMatch(name, query) >= 0)) {
      return;
    }

    for (; cursor < span.start; cursor += 1) {
      if (source[cursor] === "\n") {
        line += 1;
      }
    }

    found.push({
      modulePath,
      symbol: owner === undefined ? name : `${owner}.${name}`,
      kind,
      file: relativePath,
      line,
      signature: describeDeclaration(source, declaration, comments),
      rank: 0,
    });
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

    if (decl.type === "VariableDeclaration") {
      for (const { id } of decl.declarations) {
        if (id.type === "Identifier") {
          record(id.name, decl.kind, item);
        }
      }

      continue;
    }

    if ("id" in decl && decl.id?.type === "Identifier") {
      record(decl.id.name, kinds[decl.type], item);
    }

    if (decl.type === "TSInterfaceDeclaration") {
      for (const { name, member } of interfaceMembers(decl)) {
        record(name, "member", member, decl.id.name);
      }
    }
  }

  return found;
};

const resolveEffectRoot = Effect.fn("LookupApi.resolveEffectRoot")(
  function* resolveEffectRoot() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const resolvedUrl = yield* Effect.try({
      try: () => import.meta.resolve("effect/package.json"),
      catch: () =>
        LookupApiError.make({
          message:
            "Could not resolve effect/package.json. Run `bun install --frozen-lockfile` first.",
        }),
    });

    const manifestPath = yield* path.fromFileUrl(new URL(resolvedUrl));

    return path.dirname(yield* fs.realPath(manifestPath));
  }
);

const searchBatch = Effect.fn("LookupApi.searchBatch")(function* searchBatch(
  queries: readonly string[],
  explicitModule: Option.Option<string>,
  limit: number
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const wanted = queries.map((query) => parseQuery(query, explicitModule));

  if (wanted.some(({ symbol }) => symbol === "")) {
    return yield* LookupApiError.make({
      message: "Provide a non-empty symbol query.",
    });
  }

  if (!Number.isSafeInteger(limit) || limit < 1) {
    return yield* LookupApiError.make({
      message: "Provide a positive integer --limit per query.",
    });
  }

  const effectRoot = yield* resolveEffectRoot();
  const dist = path.join(effectRoot, "dist");
  const useDist = yield* fs.exists(dist);
  const root = useDist ? dist : path.join(effectRoot, "src");

  if (!(yield* fs.exists(root))) {
    return yield* LookupApiError.make({
      message: `Effect declarations directory not found under ${effectRoot}.`,
    });
  }

  const files = yield* fs.glob(useDist ? "**/*.d.ts" : "**/*.ts", { root });

  const candidates = files.flatMap((relativeFile) => {
    const file = relativeFile.replaceAll("\\", "/");

    if (file.split("/").includes("internal")) {
      return [];
    }

    const modulePath = moduleKey(normalizeModule(file));

    const symbols = wanted.flatMap(({ moduleFilter, symbol }) =>
      inModule(modulePath, moduleFilter) ? [symbol] : []
    );

    return symbols.length > 0 ? [{ file, symbols }] : [];
  });

  const groups = yield* Effect.forEach(
    candidates,
    ({ file, symbols }) =>
      Effect.gen(function* inspectFile() {
        const fullPath = path.join(root, file);

        const relativePath = path
          .relative(effectRoot, fullPath)
          .replaceAll("\\", "/");

        const source = yield* fs.readFileString(fullPath);
        const lower = source.toLowerCase();

        if (!symbols.some((symbol) => lower.includes(symbol.toLowerCase()))) {
          return [];
        }

        return yield* Effect.try({
          try: () => scanDeclarations(relativePath, file, source, symbols),
          catch: () =>
            LookupApiError.make({
              message: `Could not parse Effect declarations in ${relativePath}.`,
            }),
        });
      }),
    { concurrency: 12 }
  );

  const all = groups.flat();

  return wanted.map(({ moduleFilter, symbol }) => {
    const matches: ApiMatch[] = [];

    for (const match of all) {
      if (!inModule(moduleKey(match.modulePath), moduleFilter)) {
        continue;
      }

      const member = match.kind === "member";

      const rank = scoreMatch(
        member
          ? match.symbol.slice(match.symbol.indexOf(".") + 1)
          : match.symbol,
        symbol
      );

      if (rank >= 0) {
        matches.push({ ...match, rank: rank * 3 + kindRank(match.kind) });
      }
    }

    return Array.sort(matches, matchOrder).slice(0, limit);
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

    return matches ?? [];
  }
);

export const lookupApi = Effect.fn("Tooling.lookupApi")(
  function* lookupApi(
    queries: readonly string[],
    moduleFilter: Option.Option<string>,
    limit: number
  ) {
    const groups = yield* searchBatch(queries, moduleFilter, limit);
    const missing = queries.filter((_, index) => groups[index]?.length === 0);
    const matches = groups.flat();

    if (matches.length > 0) {
      yield* Console.log(
        matches
          .map(
            (match) =>
              `${match.modulePath} :: ${match.kind} ${match.symbol} (${match.file}:${match.line})\n${match.signature}`
          )
          .join("\n\n")
      );
    }

    if (missing.length > 0) {
      return yield* LookupApiError.make({
        message: `No Effect API declaration matched: ${missing.join(", ")}.`,
      });
    }
  },
  Effect.tapErrorTag("LookupApiError", (failure) =>
    Console.error(failure.message)
  )
);
