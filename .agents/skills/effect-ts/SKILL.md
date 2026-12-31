---
name: effect-ts
description: Write or review Effect 4 TypeScript (4.2.2) in this workspace, including schemas, services, layers, concurrency, streams, SQL, RPC, HTTP, workflows, CLI, MCP, Effect UI and tests. Do not use for Effect 3, ordinary JS, styling or build configuration.
license: MIT
---

# Effect v4

Target `effect@4.2.2`. Preserve public behavior, including when configuration is read and resources close.

## Source rule

1. Read the change site and closest test together. Use the matching reference section directly. If blocked on a signature, batch missing names in one `bun run lookup-api Effect.forEach Stream.map --limit 1`. Check fuzzy matches; skip speculative searches.
2. Reproduce bugs first. Edit related code and tests together. Keep reads and logs in memory; show only relevant excerpts and distinct failures.
3. `bun run fix --verify <changed-files>` formats, lints, typechecks and tests even on lint failure (literal workspace paths with both scripts). Fix missing imports first; batch related fixes. Suggestions fail (`ignoreEffectSuggestionsInTscExitCode: false`).
4. Finish with `bun run check` and applicable E2E. Turbo's `typecheck` includes workspace builds. Build separately when requested, needed earlier for declarations or outside this graph.

## References

- Models: [schema & codecs](./references/schema-advanced.md), [domain](./references/domain-design.md), [collections & time](./references/collections-order-time.md).
- Wiring: [services & layers](./references/services-layers.md), [workspace & generators](./references/architecture.md), [composition](./references/composition.md), [config](./references/config.md), [runtime & tracing](./references/runtime-observability.md).
- Lifetimes: [resources, causes & fibers](./references/resources-concurrency.md), [streams](./references/streams.md), [retry](./references/scheduling.md), [cache](./references/caching.md), [foreign callbacks](./references/foreign-apis.md).
- Persistence: [SQLite & backup](./references/sqlite.md), [SQL & Drizzle](./references/sql.md), [data boundaries](./references/data-boundaries.md), [platform I/O](./references/platform.md), [subprocess protocols](./references/subprocess-protocols.md).
- Applications: [RPC](./references/rpc-http.md), [HTTP](./references/http.md), [UI](./references/ui.md), [CLI](./references/cli.md), [MCP](./references/mcp.md), [workflows](./references/workflows.md), [cluster](./references/clustering.md), [AI](./references/ai-and-rpc.md).
- Proof: [testing skill](../testing/SKILL.md), [stateful doubles](./references/testing.md#stateful-test-services), [specialized APIs](./references/specialized.md), [installed versions](./references/installed-version.md).

## Repository rules

- Barrel imports; `#` in src, relative `../src/` in tests, package exports across boundaries. Deterministic keys: `@scope/pkg/slice/service/MyService` (omit `src/`, `index` and duplicate final name).
- `const IdSchema = Schema.String.pipe(Schema.brand("Id")); type Id = typeof IdSchema.Type`. Keep schema and type names distinct. Domain records: `Schema.Class<Self, { readonly brand: unique symbol }>("Id")(fields)`; brand `TaggedClass` and `TaggedError` likewise. Construct with `.make`.
- `Schema.decodeUnknownEffect` for unknown input, `Schema.decodeEffect` for the encoded type. Narrow with `Schema.is`, `Match.tag`, `Effect.catchTag` or `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))`. No casts, runtime tag/name comparisons, class spreads or generic patches.
- `Context.Service` captures dependencies once in `make: Effect.gen(...)`; `static readonly layer = Layer.effect(this, this.make)`. Return `R = never` methods via `Effect.fn("Service.method")`. Provide once at the owning scope.
- Name generators; `return yield* MyError.make(...)` for yieldable errors, `return yield* Effect.fail(value)` otherwise. Prefer `task.pipe(Effect.map(f))`. Specify `concurrency` on `Effect.all` and `Effect.forEach`. Omit absent optional keys; use `obj["key"]` for index signatures.

## Boundary rules

- Decode at ingress (`SqlSchema` for rows). Validate finite bounds on inputs and totals before mutation. Map expected failures to typed errors with `cause: Schema.Redacted(Schema.Unknown)` via `Redacted.make(cause)`. Translate to safe wire errors. Test cause identity and absence of leaks.
- Inject I/O and time. Preserve defects and interruption, including mixed causes. Retry only transient idempotent operations. Keep remote work outside transactions. Prove shutdown while blocked, commit failure, restart and policy near-misses.
