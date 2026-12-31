---
name: effect-ts
description: Write, refactor, and review Effect 4 (4.2.2) TypeScript code—schemas, services, layers, domain modeling, module layout, streams, fibers, schedules, caching, config, platform I/O, HTTP, SQL, workflows, clusters, AI, MCP, RPC, CLI, Effect UI and tests—avoiding stale v3/beta APIs. Do not use for Effect v3 codebases, non-Effect TypeScript, or unrelated UI/build/linter configuration.
license: MIT
---

# Effect v4

Target `effect@4.2.2` and the nearest `AGENTS.md`. Protect observable behavior, including existing callers, config defaults and lifetimes.

## Source rule

1. Aim to reach an edit after one discovery batch and at most one API batch. Read the owning implementation, closest tests and the relevant section below together. Use the package's imports and fixtures as examples. Keep large files in memory; return just signatures, changed regions and failing diagnostics. Choose sections by heading; avoid reprinting whole files or successful logs.
2. Missing signatures: batch `bun run lookup-api Effect.forEach Stream.map --limit 1` (limit per name, includes interface members). Use `--module effect/sql/SqlClient afterCommit` for a specific interface method. Avoid whole dependency files.
3. Trace the writer, Scope and failure windows. Reproduce bugs first. Group related edits and tests; include the failure after each side effect. Exercise real wiring in tests, avoiding duplicate smoke scripts.
4. After edits run `bun run fix --verify <changed-files>` once (format, lint, package typecheck + tests, including on lint failure). Use literal paths in workspaces with both scripts; otherwise `bun run fix <paths>` and relevant checks separately. Return distinct diagnostics with source lines; fix all root causes together. Finish with `bun run build && bun run check` and applicable E2E; `ignoreEffectSuggestionsInTscExitCode: false` makes suggestions fail. Aim for 8–12 turns on a focused change; keep every verification gate.

## References

- Models: [schema & codecs](./references/schema-advanced.md), [domain](./references/domain-design.md), [collections & time](./references/collections-order-time.md).
- Wiring: [services & layers](./references/services-layers.md), [workspace & generators](./references/architecture.md), [composition](./references/composition.md), [config](./references/config.md), [runtime & tracing](./references/runtime-observability.md).
- Lifetimes: [resources, causes & fibers](./references/resources-concurrency.md), [streams](./references/streams.md), [retry](./references/scheduling.md), [cache](./references/caching.md), [foreign callbacks](./references/foreign-apis.md).
- Persistence: [SQLite & backup](./references/sqlite.md), [SQL & Drizzle](./references/sql.md), [data boundaries](./references/data-boundaries.md), [platform I/O](./references/platform.md), [subprocess protocols](./references/subprocess-protocols.md).
- Applications: [RPC](./references/rpc-http.md), [HTTP](./references/http.md), [UI](./references/ui.md), [CLI](./references/cli.md), [MCP](./references/mcp.md), [workflows](./references/workflows.md), [cluster](./references/clustering.md), [AI](./references/ai-and-rpc.md).
- Proof: [testing skill](../testing/SKILL.md), [stateful doubles](./references/testing.md#stateful-test-services), [specialized APIs](./references/specialized.md), [installed versions](./references/installed-version.md).

## Repository rules

- Named barrel imports; `#` in src, relative `../src/` in tests, public exports across packages. Keep features vertical. Service keys follow `@scope/pkg/slice/service/MyService` (omit `src/`, `index` and duplicate final name).
- Model with `Schema.Class<Self, { readonly brand: unique symbol }>("Id")(fields)`, similarly branded `TaggedClass` and `TaggedError`. Derive `typeof X.Type` without redeclaring a schema's name; construct via `.make`. Use `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))` with `.match`, `Schema.is`, `Match.tag` or `Effect.catchTag`. Avoid runtime `_tag`/`.name`, status string comparisons, class spreads and open patch/save methods.
- For state or I/O use `Context.Service` with `make: Effect.gen(...)` and `static readonly layer = Layer.effect(this, this.make)`. Capture dependencies once in `make`; expose `R = never` methods via `Effect.fn("Service.method")`. Provide layers once. No inner `Effect.scoped` that releases the service early.
- Name generators. For yieldable errors use `return yield* MyError.make(...)` directly (TS377019); for plain errors `return yield* Effect.fail(value)`. Prefer `task.pipe(Effect.map(f))`; specify `{ concurrency }` on `Effect.all`/`Effect.forEach`, omit absent optional keys, use `obj["key"]` for index signatures and `SqlSchema` for rows. No unchecked casts, suppressions or ambient `fetch`/time/env.

## Boundary rules

- Decode unknowns once. Guard numeric inputs **and totals** with `Schema.Finite` plus domain bounds before mutation. Map expected failures to typed errors with `cause: Schema.Redacted(Schema.Unknown)` via `Redacted.make(cause)`; translate to safe wire errors. Test both the original cause and absence of leaks.
- Preserve defects and interruption, including mixed causes. Bound retries to identified transient, idempotent operations. Keep remote calls outside transactions. Test shutdown while work is blocked, rollback at commit, restart in a fresh scope and a near-miss on each policy boundary.
- Fix missing exports/imports before cascading `no-unsafe-*`. Export types used in public signatures for declaration emit. Run `bun run check:effect-skill` after editing this skill.
