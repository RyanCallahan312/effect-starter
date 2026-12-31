---
name: effect-ts
description: Write or review Effect 4 TypeScript (4.2.2) in this workspace, including schemas, services, layers, concurrency, streams, SQL, RPC, HTTP, workflows, CLI, MCP, Effect UI and tests. Do not use for Effect 3, ordinary JS, styling or build configuration.
license: MIT
---

# Effect v4

Target `effect@4.2.2`. Preserve the public contract, including when configuration is read, which caller owns cancellation and what survives a restart.

## Repository rules

- Named barrel imports (`import { Effect, Schema } from "effect"`). `#` inside `src`, `../src/` in tests, public exports across packages. Service key `@scope/pkg/slice/service/MyService`: omit `src/`, `index` and a repeated final name.
- Model with `const IdSchema = Schema.String.pipe(Schema.brand("Id")); type Id = typeof IdSchema.Type`. Derive public types; export referenced brands and errors for declaration emit. `Schema.Class<Self, { readonly brand: unique symbol }>("Id")(fields)`; brand `TaggedClass` and `TaggedError` too. Construct via `.make`.
- Own state and I/O with `Context.Service<Self, Effect.Success<typeof make>>()("key")`. Capture dependencies in `make`; `static readonly make = make; static readonly layer = Layer.effect(this, this.make)`. Import the layer. Provide once at the lifetime boundary. `Layer.provide` hides inputs; `Layer.provideMerge` retains them. Reuse one layer value for shared state.
- Export named `Effect.fn("Service.method")(function* method(...) { ... })` operations. Return `R = never` methods. Use `task.pipe(Effect.map(f))`. Omit absent keys, write explicit boolean guards and use `obj["key"]` on index signatures.

## Boundary rules

- Decode at ingress: `yield* Schema.decodeUnknownEffect(S)(raw)` or `Schema.decodeEffect(S)(encoded)`. Pass typed values inward. Check computed totals before mutation. `Schema.Finite`, `Schema.FiniteFromString`, `Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))`, `Schema.NonEmptyString.check(Schema.isTrimmed())`. Preserve opaque values.
- Branch with `Schema.is`, `Match.tag`, `Effect.catchTag` or `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))`. No casts, raw tag/name comparisons, `instanceof`, class spreads or generic patches.
- `return yield* MyError.make(...)` for yieldable errors, `return yield* Effect.fail(value)` otherwise. In `Effect.mapError`, retain `cause: Redacted.make(cause)` with `Schema.Redacted(Schema.Unknown)`. Declare a safe wire error and prove the caller can recover. Preserve defects and interruption, including mixed causes.
- Inject I/O and time. `SqlSchema` decodes rows. Keep remote calls outside transactions. Retry only transient idempotent work.

## Source rule

`bun run check:effect-skill` compiles the examples and checks the installed exports. Common forms:

- `Effect.forEach(items, run, { concurrency: n })`, `Effect.all(tasks, { concurrency: 1 })` (explicit on both). `Effect.partition` returns `[passes, fails]`.
- `Effect.fromOption(opt, () => err)`, `Effect.fromResult(result)`, `Ref.modify(ref, s => [out, next])`, `SynchronizedRef.modifyEffect(ref, s => effect)`.
- `Effect.acquireRelease(acquire, (resource, exit) => cleanup)` lives until scope close. `Effect.acquireUseRelease(acquire, use, release)` closes after use. `Effect.uninterruptibleMask(restore => ...)` lets `restore(wait)` use the caller's interruptibility.

Installed declarations: `bun run lookup-api Effect.forEach Stream.map --limit 1`. Check fuzzy matches; `Try:` lines are examples.

## Verification

Reproduce the bug and prove the public behavior with [behavioral tests](../testing/SKILL.md). `bun run --cwd packages/testing build` supplies the harness on a fresh checkout. `bun run fix --verify packages/foo` covers that workspace including its facade, formats and lints, then runs typecheck and tests. Literal files narrow formatting and linting. Effect suggestions fail (`ignoreEffectSuggestionsInTscExitCode: false`). Final gate: `bun run check` includes builds; run applicable E2E too.

## References

- Models: [schema & codecs](./references/schema-advanced.md), [domain](./references/domain-design.md), [collections & time](./references/collections-order-time.md).
- Wiring: [services & layers](./references/services-layers.md), [workspace & generators](./references/architecture.md), [composition](./references/composition.md), [config](./references/config.md), [runtime & tracing](./references/runtime-observability.md).
- Lifetimes: [resources & fibers](./references/resources-concurrency.md), [mixed causes](./references/supervision.md), [streams](./references/streams.md), [retry](./references/scheduling.md), [cache](./references/caching.md), [foreign callbacks](./references/foreign-apis.md).
- Persistence: [SQLite](./references/sqlite.md), [backup](./references/sqlite-backup.md), [SQL & Drizzle](./references/sql.md), [data boundaries](./references/data-boundaries.md), [platform I/O](./references/platform.md), [journals](./references/journals.md), [subprocess protocols](./references/subprocess-protocols.md).
- Applications: [RPC](./references/rpc-http.md), [HTTP](./references/http.md), [UI](./references/ui.md), [CLI](./references/cli.md), [MCP](./references/mcp.md), [workflows](./references/workflows.md), [cluster](./references/clustering.md), [AI](./references/ai-and-rpc.md).
- Proof: [stateful doubles](./references/testing.md#stateful-test-services), [specialized APIs](./references/specialized.md), [installed versions](./references/installed-version.md).
