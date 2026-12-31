---
name: effect-ts
description: Write or review Effect 4 TypeScript (4.2.2) in this workspace, including schemas, services, layers, concurrency, streams, SQL, RPC, HTTP, workflows, CLI, MCP, Effect UI and tests. Do not use for Effect 3, ordinary JS, styling or build configuration.
license: MIT
---

# Effect v4

Target `effect@4.2.2`. Preserve public behavior, including configuration timing and resource lifetimes.

## Source rule

`bun run lookup-api Effect.forEach Stream.map --limit 1` shows installed declarations. Check the symbol on fuzzy matches. `Try:` lines are examples.

## Repository rules

- Barrel imports; `#` inside `src`, `../src/` in tests, package exports between workspaces. Deterministic service key: `@scope/pkg/slice/service/MyService` (omit `src/`, `index`, duplicate final name).
- `const IdSchema = Schema.String.pipe(Schema.brand("Id")); type Id = typeof IdSchema.Type`. Keep names distinct. Use `Schema.Class<Self, { readonly brand: unique symbol }>("Id")(fields)`; brand `TaggedClass` and `TaggedError` likewise. Construct with `.make`.
- Constraints: `Schema.Int.check(Schema.isGreaterThan(0))`, `Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(n))`. Decode unknowns via `Schema.decodeUnknownEffect`; known encoded values via `Schema.decodeEffect`. Narrow with `Schema.is`, `Match.tag`, `Effect.catchTag` or `Schema.toTaggedUnion("_tag")`. No casts, raw `._tag` reads, name checks, class spreads or generic patches.
- Capture dependencies in `Context.Service`'s `make`; `static readonly layer = Layer.effect(this, this.make)`. Return `R = never` methods via `Effect.fn("Service.method")`. Provide once at the owning scope.
- Name generators. `return yield* MyError.make(...)` for yieldable errors, `return yield* Effect.fail(value)` otherwise. Use `task.pipe(Effect.map(f))`. Set `concurrency` on `Effect.all` and `Effect.forEach`. Omit absent optional keys; use `obj["key"]` for index signatures.

## Boundary rules

- Validate inputs and computed totals before mutation. Decode rows with `SqlSchema`. Map expected failures to typed errors with `cause: Schema.Redacted(Schema.Unknown)` via `Redacted.make(cause)`. Send a safe declared error over the wire; prove the caller can recover.
- Inject I/O and time. Preserve defects and interruption, including mixed causes. Retry only transient idempotent work. Keep remote calls outside transactions.

## Verification

Reproduce bugs with a failing test. Choose assertions that catch a removed guard. Observe failure, cleanup and restart where applicable. `bun run fix --verify <paths>` formats and lints literal workspace paths, then runs each owner's typecheck and test scripts (both required). Effect suggestions fail typechecking (`ignoreEffectSuggestionsInTscExitCode: false`). Final gate: `bun run check` (includes builds) and applicable E2E tests.

## References

- Models: [schema & codecs](./references/schema-advanced.md), [domain](./references/domain-design.md), [collections & time](./references/collections-order-time.md).
- Wiring: [services & layers](./references/services-layers.md), [workspace & generators](./references/architecture.md), [composition](./references/composition.md), [config](./references/config.md), [runtime & tracing](./references/runtime-observability.md).
- Lifetimes: [resources & fibers](./references/resources-concurrency.md), [mixed causes](./references/supervision.md), [streams](./references/streams.md), [retry](./references/scheduling.md), [cache](./references/caching.md), [foreign callbacks](./references/foreign-apis.md).
- Persistence: [SQLite](./references/sqlite.md), [backup](./references/sqlite-backup.md), [SQL & Drizzle](./references/sql.md), [data boundaries](./references/data-boundaries.md), [platform I/O](./references/platform.md), [subprocess protocols](./references/subprocess-protocols.md).
- Applications: [RPC](./references/rpc-http.md), [HTTP](./references/http.md), [UI](./references/ui.md), [CLI](./references/cli.md), [MCP](./references/mcp.md), [workflows](./references/workflows.md), [cluster](./references/clustering.md), [AI](./references/ai-and-rpc.md).
- Proof: [testing skill](../testing/SKILL.md), [stateful doubles](./references/testing.md#stateful-test-services), [specialized APIs](./references/specialized.md), [installed versions](./references/installed-version.md).
