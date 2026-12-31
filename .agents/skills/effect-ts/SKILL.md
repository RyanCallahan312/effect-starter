---
name: effect-ts
description: Write or review Effect 4 TypeScript (4.2.2) in this workspace, including schemas, services, layers, concurrency, streams, SQL, RPC, HTTP, workflows, CLI, MCP, Effect UI and tests. Do not use for Effect 3, ordinary JS, styling or build configuration.
license: MIT
---

# Effect v4

Target `effect@4.2.2`. Preserve public callers, defaults and resource lifetimes.

## Source rule

- Batch the change site, closest tests and relevant reference section. Keep large reads in memory. Return only changed regions, needed signatures and distinct diagnostics. Batch unknown signatures with `bun run lookup-api Effect.forEach Stream.map --limit 1`. Also accepts interface/namespace members and installed Bun platform names. Check the matched name for fuzzy results.
- Reproduce bugs. Write related code and behavioral tests together. Run `bun run fix --verify <changed-files>` for literal paths in workspaces with typecheck and test scripts. This runs both even on lint failure. Otherwise run applicable checks separately; for Markdown use `bun run oxfmt --write <files>`.
- Resolve missing imports before cascading unsafe types. Fix all root diagnostics in a batch. Finish with `bun run build && bun run check` and relevant E2E. Suggestions fail (`ignoreEffectSuggestionsInTscExitCode: false`).

## References

- Models: [schema & codecs](./references/schema-advanced.md), [domain](./references/domain-design.md), [collections & time](./references/collections-order-time.md).
- Wiring: [services & layers](./references/services-layers.md), [workspace & generators](./references/architecture.md), [composition](./references/composition.md), [config](./references/config.md), [runtime & tracing](./references/runtime-observability.md).
- Lifetimes: [resources, causes & fibers](./references/resources-concurrency.md), [streams](./references/streams.md), [retry](./references/scheduling.md), [cache](./references/caching.md), [foreign callbacks](./references/foreign-apis.md).
- Persistence: [SQLite & backup](./references/sqlite.md), [SQL & Drizzle](./references/sql.md), [data boundaries](./references/data-boundaries.md), [platform I/O](./references/platform.md), [subprocess protocols](./references/subprocess-protocols.md).
- Applications: [RPC](./references/rpc-http.md), [HTTP](./references/http.md), [UI](./references/ui.md), [CLI](./references/cli.md), [MCP](./references/mcp.md), [workflows](./references/workflows.md), [cluster](./references/clustering.md), [AI](./references/ai-and-rpc.md).
- Proof: [testing skill](../testing/SKILL.md), [stateful doubles](./references/testing.md#stateful-test-services), [specialized APIs](./references/specialized.md), [installed versions](./references/installed-version.md).

## Repository rules

- Barrel imports; `#` in src, relative `../src/` in tests, package exports across boundaries. Deterministic keys: `@scope/pkg/slice/service/MyService` (omit `src/`, `index` and duplicate final name).
- `Schema.Class<Self, { readonly brand: unique symbol }>("Id")(fields)`; brand `TaggedClass` and `TaggedError` likewise. Use `.make`, distinct schema/type names and `typeof X.Type`. Narrow via `Schema.is`, `Match.tag`, `Effect.catchTag` or `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))`. No runtime tag/name comparisons, casts, class spreads or generic patch methods.
- `Context.Service` captures dependencies once in `make: Effect.gen(...)`; `static readonly layer = Layer.effect(this, this.make)`. Return `R = never` methods via `Effect.fn("Service.method")`. Provide once at the owning scope.
- Name generators; `return yield* MyError.make(...)` for yieldable errors, `return yield* Effect.fail(value)` otherwise. Prefer `task.pipe(Effect.map(f))`. Specify `concurrency` on `Effect.all` and `Effect.forEach`. Omit absent optional keys; use `obj["key"]` for index signatures.

## Boundary rules

- Decode unknowns once (`SqlSchema` for rows). Validate finite bounds on inputs and totals before mutation. Map expected failures to typed errors with `cause: Schema.Redacted(Schema.Unknown)` via `Redacted.make(cause)`. Translate to safe wire errors. Test cause identity and absence of leaks.
- Use capabilities for I/O and time. Preserve defects and interruption, including mixed causes. Retry only transient idempotent operations. Keep remote work outside transactions. Prove shutdown while blocked, commit failure, restart and policy near-misses.
