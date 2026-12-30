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

const declarationPattern =
  /^export\s+(?:declare\s+)?(?<kind>const|function|class|interface|type|namespace|enum)\s+(?<symbol>[A-Za-z_$][A-Za-z0-9_$]*)/u;

const reexportPattern =
  /^export\s+\*\s+as\s+(?<symbol>[A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+/u;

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

const parseQuery = (
  rawQuery: string,
  explicitModule: Option.Option<string>
) => {
  if (Option.isSome(explicitModule)) {
    return {
      moduleFilter: explicitModule.value
        .replace(/^effect\//u, "")
        .toLowerCase(),
      symbolQuery: rawQuery.trim(),
    };
  }

  const dot = rawQuery.indexOf(".");

  if (dot > 0 && dot < rawQuery.length - 1) {
    return {
      moduleFilter: rawQuery.slice(0, dot).trim().toLowerCase(),
      symbolQuery: rawQuery.slice(dot + 1).trim(),
    };
  }

  return {
    moduleFilter: undefined,
    symbolQuery: rawQuery.trim(),
  };
};

const collectSnippet = (lines: readonly string[], startIndex: number) => {
  const snippet: string[] = [];

  for (
    let offset = 0;
    offset < 6 && startIndex + offset < lines.length;
    offset += 1
  ) {
    const line = lines[startIndex + offset] ?? "";
    snippet.push(line);

    if (offset > 0 && (line.trim() === "" || line.trimEnd().endsWith(";"))) {
      break;
    }
  }

  return snippet.join("\n").trimEnd();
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

export const findEffectApiMatches = Effect.fn("LookupApi.find")(
  function* findEffectApiMatches(
    query: string,
    options: {
      readonly module?: Option.Option<string>;
      readonly limit?: number;
    } = {}
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const effectRoot = yield* resolveEffectRoot();

    const { moduleFilter, symbolQuery } = parseQuery(
      query,
      options.module ?? Option.none()
    );

    if (symbolQuery === "") {
      return yield* LookupApiError.make({
        message: "Provide a non-empty symbol query.",
      });
    }

    const distRoot = path.join(effectRoot, "dist");
    const srcRoot = path.join(effectRoot, "src");
    const useDist = yield* fs.exists(distRoot);
    const scanRoot = useDist ? distRoot : srcRoot;

    if (!(yield* fs.exists(scanRoot))) {
      return yield* LookupApiError.make({
        message: `Effect declarations directory not found under ${effectRoot}.`,
      });
    }

    const files = yield* fs.glob(useDist ? "**/*.d.ts" : "**/*.ts", {
      root: scanRoot,
    });

    const filteredFiles = files.filter((file) => {
      const normalized = file.replaceAll("\\", "/");

      if (
        normalized.startsWith("internal/") ||
        normalized.includes("/internal/")
      ) {
        return false;
      }

      if (moduleFilter === undefined) {
        return true;
      }

      return normalizeModule(normalized).toLowerCase().includes(moduleFilter);
    });

    const matchesByFile = yield* Effect.forEach(
      filteredFiles,
      (relativeFile) =>
        Effect.gen(function* scanDeclarationFile() {
          const fullPath = path.join(scanRoot, relativeFile);
          const content = yield* fs.readFileString(fullPath);

          const found: ApiMatch[] = [];

          if (!content.toLowerCase().includes(symbolQuery.toLowerCase())) {
            return found;
          }

          const modulePath = normalizeModule(relativeFile);
          const lines = content.split(/\r?\n/u);

          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? "";
            const decl = declarationPattern.exec(line);
            const reexport = decl === null ? reexportPattern.exec(line) : null;

            const symbol =
              decl?.groups?.["symbol"] ?? reexport?.groups?.["symbol"];

            if (symbol === undefined) {
              continue;
            }

            const rank = scoreMatch(symbol, symbolQuery);

            if (rank === -1) {
              continue;
            }

            found.push({
              modulePath,
              symbol,
              kind: decl?.groups?.["kind"] ?? "namespace",
              file: path.relative(effectRoot, fullPath).replaceAll("\\", "/"),
              line: index + 1,
              signature: collectSnippet(lines, index),
              rank,
            });
          }

          return found;
        }),
      { concurrency: 12 }
    );

    const limit = options.limit ?? 20;

    return Array.sort(matchesByFile.flat(), matchOrder).slice(0, limit);
  }
);

export const lookupApi = Effect.fn("Tooling.lookupApi")(
  function* lookupApi(
    query: string,
    moduleFilter: Option.Option<string>,
    limit: number
  ) {
    const matches = yield* findEffectApiMatches(query, {
      module: moduleFilter,
      limit,
    });

    if (matches.length === 0) {
      return yield* LookupApiError.make({
        message: `No Effect API declaration matched "${query}".`,
      });
    }

    const formatted = matches
      .map(
        (match) =>
          `${match.modulePath} :: ${match.kind} ${match.symbol} (${match.file}:${match.line})\n${match.signature}`
      )
      .join("\n\n");

    return yield* Console.log(formatted);
  },
  Effect.tapErrorTag("LookupApiError", (failure) =>
    Console.error(failure.message)
  )
);
