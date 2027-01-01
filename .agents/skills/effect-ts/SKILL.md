---
name: effect-ts
description: Write or review Effect 4 TypeScript (4.2.2) in this workspace, including schemas, services, layers, concurrency, streams, SQL, RPC, HTTP, workflows, CLI, MCP, Effect UI and tests. Do not use for Effect 3, ordinary JS, styling or build configuration.
license: MIT
---

# Effect v4

Use `effect@4.2.2`. Preserve the public contract, including configuration timing, cancellation and restart behavior.

## Behavioral contract

[Test](../testing/SKILL.md) plausible regressions at the public entry. Combine actions: refresh then edit or clear, deliver an older success after a newer one. Check unchanged fields on reload.

- Use distinguishable data. Two unequal contributions to one total expose an overwrite. Two eligible items expose reversed ordering.
- Witness competing writes at the public entry. Bound undo retries and persist unfinished work in order.
- Check a fault against live state, retry and reopened state. Count writes and deliveries on replay. Interrupt between INSERT and COMMIT. Statement success can still roll back.

## Repository rules

- Named barrel imports. `#` inside `src`, `../src/` in tests, package exports between workspaces. Keep library `"."` pointing at `./dist/index.js`.
- `const IdSchema = Schema.String.pipe(Schema.brand("Id")); type Id = typeof IdSchema.Type`. Export referenced brands and errors. `Schema.Class<Self, { readonly brand: unique symbol }>("Id")(fields)`; brand `TaggedClass` and `TaggedError` too. Construct with `.make`.
- Lifecycle with different allowed actions: `Schema.Union([Pending, Sent]).pipe(Schema.toTaggedUnion("_tag"))` and `.match(value, cases)`. Use `Schema.Literals` for labels. Avoid casts, runtime `_tag` reads (even in logs), name comparisons and class spreads.
- Own state or I/O in `Context.Service<Self, Effect.Success<typeof make>>()("key")`. `static readonly make = make; static readonly layer = Layer.effect(this, this.make)`. Key `@scope/pkg/slice/service/MyService` omits `src/`, `index` and repeated final name. Capture dependencies in `make`. Share one layer graph at its owning scope.
- `Effect.fn("Service.method")(function* method(...) { ... })`; return `R = never` operations. `Layer.provide` hides inputs; `Layer.provideMerge` retains them.

## Boundary rules

- Decode inputs with `yield* Schema.decodeUnknownEffect(S)(raw)` and rows via `SqlSchema`. Use `Schema.Finite` or `Schema.FiniteFromString`. Check computed totals before writing.
- `return yield* MyError.make(...)` for yieldable errors. In `Effect.mapError` retain `cause: Redacted.make(error)` via `Schema.Redacted(Schema.Unknown)`. Map to safe wire errors. Preserve defects and interruption, including mixed causes.

## Source rule

`bun run lookup-api Effect.forEach --limit 1` prints declarations; `--list FileSystem.File` lists members. Check fuzzy matches. `bun run lookup-ref sqlite#file-ownership` reads a section; `--list sqlite` lists IDs. Set `concurrency` on `Effect.forEach` and `Effect.all`. `Effect.partition` returns `[passes, fails]`.

## Verification

Reproduce first. Fresh harness: `bun run --cwd packages/testing build`. `bun run fix --diagnose packages/foo` lints and typechecks; `--verify` also fixes and tests. `bun run check` includes builds. Effect suggestions fail (`ignoreEffectSuggestionsInTscExitCode: false`). Include applicable E2E.

## References

- Models: [schema & codecs](./references/schema-advanced.md), [domain](./references/domain-design.md), [collections & time](./references/collections-order-time.md).
- Wiring: [services & layers](./references/services-layers.md), [workspace & generators](./references/architecture.md), [composition](./references/composition.md), [config](./references/config.md), [runtime & tracing](./references/runtime-observability.md).
- Lifetimes: [resources & fibers](./references/resources-concurrency.md), [commit handoffs](./references/handoffs.md), [mixed causes](./references/supervision.md), [streams](./references/streams.md), [retry](./references/scheduling.md), [cache](./references/caching.md), [foreign callbacks](./references/foreign-apis.md).
- Persistence: [SQLite](./references/sqlite.md), [backup](./references/sqlite-backup.md), [SQL & Drizzle](./references/sql.md), [data boundaries](./references/data-boundaries.md), [platform I/O](./references/platform.md), [journals](./references/journals.md), [subprocess protocols](./references/subprocess-protocols.md).
- Applications: [RPC](./references/rpc-http.md), [HTTP](./references/http.md), [UI](./references/ui.md), [CLI](./references/cli.md), [MCP](./references/mcp.md), [workflows](./references/workflows.md), [signal deadlines](./references/workflow-deadlines.md), [cluster](./references/clustering.md), [AI](./references/ai-and-rpc.md).
- Proof: [stateful doubles](./references/testing.md#stateful-test-services), [specialized APIs](./references/specialized.md), [installed versions](./references/installed-version.md).
