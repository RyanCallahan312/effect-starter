---
name: effect-ts
description: Write, refactor, and review Effect 4 (4.2.2) TypeScript code—schemas, services, layers, domain modeling, module layout, streams, fibers, schedules, caching, config, platform I/O, HTTP, SQL, workflows, clusters, AI, MCP, RPC, CLI, Effect UI and tests—avoiding stale v3/beta APIs. Do not use for Effect v3 codebases, non-Effect TypeScript, or unrelated UI/build/linter configuration.
license: MIT
---

# Effect v4

Use installed Effect 4 patterns and target repository conventions. Nearest `AGENTS.md` and package-local guidance take precedence.

## Source Rule

The root Bun catalog pins `effect@4.2.2`. **Never read whole files in `node_modules/effect/src/` or `node_modules/effect/dist/`** (core modules are 300–450 KB). Check the matching reference first; if a signature is missing, run targeted lookup (and read at most a 40-line slice around the reported line):

```sh
bun run lookup-api <query>
bun run lookup-api --module <subpath> <query>
```

## Branch Chooser

Read the 1–2 references matching your active task surface; skip general references (`architecture.md`, `services-layers.md`, `schema-advanced.md`, `installed-version.md`) when existing workspace files already show the conventions.

| Task | Reference |
| --- | --- |
| Schemas, brands, unions, errors, codecs | [Schema](./references/schema-advanced.md) |
| Services, `make` factories, Layers, `Effect.fn` | [Services and Layers](./references/services-layers.md) |
| Workspace boundaries, slice layout, generators | [Architecture](./references/architecture.md) |
| SQLite WAL, `SqlSchema`, transactions, backups | [SQLite](./references/sqlite.md) · [SQL/Drizzle](./references/sql.md) |
| Shared RPC contracts, HTTP/WS servers, readiness | [RPC over HTTP](./references/rpc-http.md) · [HTTP](./references/http.md) |
| Effect UI components, kit controls, storage, `HtmlPlay` | [Effect UI](./references/ui.md) |
| Contract-derived CLI commands, flags, stdout JSON | [CLI](./references/cli.md) |
| MCP stdio transport, allowlists, stderr logging | [MCP](./references/mcp.md) |
| Scope, fibers, concurrency, streams, retry, cache | [Resources](./references/resources-concurrency.md) · [Scheduling](./references/scheduling.md) · [Caching](./references/caching.md) · [Streams](./references/streams.md) |
| Promises, callbacks, abort/unsubscribe adapters | [Foreign APIs](./references/foreign-apis.md) |
| Effect tests, `TestClock`, `sleepWitness`, doubles | [Testing skill](../testing/SKILL.md) · [Dual-tag layer](./references/testing.md#stateful-test-services) |
| Durable `Workflow` & `Activity` (`effect/workflow`) | [Workflows](./references/workflows.md) |
| Sharded `Entity` & `TestRunner` (`effect/cluster`) | [Clustering](./references/clustering.md) |
| `Config`, `ConfigProvider`, `ManagedRuntime`, telemetry | [Config](./references/config.md) · [Runtime & observability](./references/runtime-observability.md) |
| `FileSystem`, `Path`, child processes, NDJSON protocols | [Platform I/O](./references/platform.md) · [Subprocess protocols](./references/subprocess-protocols.md) |
| Domain design, composition, data boundaries, AI/RPC | [Domain](./references/domain-design.md) · [Composition](./references/composition.md) · [Data boundaries](./references/data-boundaries.md) · [AI & RPC](./references/ai-and-rpc.md) |
| Collections/time, 4.2.2 exports, AI/GraphQL/OpenAPI | [Collections & time](./references/collections-order-time.md) · [Installed version](./references/installed-version.md) · [Specialized](./references/specialized.md) |

## Core Defaults

- **Schema-first models:** model domain records/value objects as branded `Schema.Class` (`Schema.Class<Self, { readonly brand: unique symbol }>("id")(fields)`), multi-state lifecycles/events as branded `Schema.TaggedClass` variants in `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))`, and failures as branded `Schema.TaggedError`. Derive types from schemas (`typeof X.Type`); use `Schema.Struct` for anonymous shapes and `Schema.Opaque` for nominal objects.
- **Construct & branch safely:** construct classes/errors with `.make(...)` (never `new` or raw tagged literals); decode unknown inputs once at ingress (`Schema.decodeUnknownEffect`); validate untrusted/computed numbers and sums with positive checks (`Schema.is(Schema.Finite)(x) && x > 0` or `.makeEffect`, never negated `x <= 0` / `available < x` checks that silently admit `NaN`) before mutating state or calling `.make(...)` so rejections stay in `E`. **Never read `_tag` at runtime** (not even for error payloads or logs) and never compare status strings with `===`—use `Union.match`, `Union.isAnyOf`, `Schema.is(Status.pick([...]))`, `Match.tag` + `Match.exhaustive`, or `Effect.catchTag`.
- **Services & `R = never`:** use `Context.Service` + `Layer.effect` only for owned I/O or state, defining `make: Effect.gen(...)` + `static readonly layer = Layer.effect(this, this.make)` directly on the class. Yield dependencies once in `make` (never inside `Cache` lookups/callbacks). Wrap every Effect-returning service method and exported generator in `Effect.fn("Namespace.method")` and attach `Stream.withSpan` on tracing streams.
- **Compose bottom-up:** schema primitives -> `make` factories -> one merged layer provided once (`Effect.provide(mergedLayer)`, never chained `Effect.provide` calls). Keep decisions pure; use `Effect.result` to keep typed outcomes as data.

## Repository Rules

- Barrel imports (`import { Effect, Schema } from "effect"`), source-rooted `#` imports in `src/` (`#billing/model`), relative `../src/...` in `test/`, public package exports across workspaces.
- Deterministic `Context.Service` keys: `@scope/pkg/slice/service/MyService` (omit `src/` and `index`, deduplicate matching filename/class).
- Effect services over globals: `Config` (`process.env`), `HttpClient` (`fetch`), `Clock`/`DateTime` (time), `SecureRandom`/`Digest` from `effect/crypto` (security-sensitive random/digest). Yield Effect-native Drizzle builders directly; see [foreign adapters](./references/foreign-apis.md) and [enforced conventions](./references/architecture.md#enforced-conventions).
- **First-pass lint/TS traps:**
  - Always brand `Schema.Class`/`TaggedClass`/`TaggedError` with `{ readonly brand: unique symbol }`; use `Schema.Finite`/`Schema.Int`; derive exported/service object types from schemas; use `Schema.Json` or a schema type instead of `unknown` params in `src/`.
  - Use `Schema.is(MyError)(x)` (never `instanceof`); wrap exported generators in `Effect.fn`; in `Effect.mapError`, name the original error and pass `cause: Redacted.make(cause)`; use `Effect.fail(...)` for expected/test errors (never `Effect.die`).
  - Omit optional keys instead of passing `undefined` (`exactOptionalPropertyTypes`); avoid redeclaring imported/local names (`no-redeclare`); use `SqlSchema` helpers instead of manual row-type assertions on `sql` templates; use `void` only as a return type or generic type arg; add `/u` to RegExp literals; keep `expect(...)` directly inside `it.effect`/`it.live` and return the Effect (never `runPromise` in tests).

## Boundary Rules

- Boundary errors declare `cause: Schema.Redacted(Schema.Unknown)` wrapped via `Redacted.make(cause)`.
- Never `Effect.orDie` recoverable storage/backend failures across RPC/UI boundaries; map them to a sanitized, client-safe union variant so clients/UI reset busy state and allow retries.
- Keep HTTP handlers thin, remote calls outside DB transactions, retries bounded to classified transient idempotent errors, and never claim exactly-once external delivery from workflow/cluster/queue semantics.

## Do Not

- No `as any`, non-null assertions, unchecked casts, or suppression comments.
- No horizontal kind folders (`schemas/`, `services/`, `utils.ts`), no open `update(id, Partial<X>)` / `save(entity)` write paths, and no `{ ...entity, x }` spreads bypassing class validation.
- No blind `Layer.mergeAll`/`provideMerge` fixes, no swallowing interruption, no real-sleep test waits, and no hand-rolled TTL caches when `Cache` fits.

## Proof & Test Rigor

- **Real boundary seams:** bind servers on `port: 0` (`BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })`) and gate listener bind behind startup replay, exercise production transport/command wiring on error/reload paths, reopen SQL stores across disjoint scopes, and upgrade DBs with prior migrations recorded.
- **Full invariants & infra failures:** decode full persisted payloads or remount from storage, assert unwrapped redacted causes preserve driver diagnostics and fail `Schema.toCodecJson`, cancel an _earlier_ (non-LIFO) subscriber, reject near-miss inputs (`--flag=false`, padded IDs, negative money/quantities, caller mutation), and test transport/disconnect, SQL `COMMIT`, stream read, and pre-registration synchronous throw errors.
- **Parametric bounds & hook barriers:** for configurable limits (capacity, concurrency, TTL, retry count), test at least **two distinct values** (e.g., capacity `1` vs `2`) asserting exact buffered/in-flight counts so hardcoded constants cannot pass; pipe `checkpoints.gate.enter` through `Effect.asVoid` whenever passing it as a `void` callback.

## Verification & Error Recovery

Do discovery in ONE batch (target package files + 1–2 matching references), write complete source + test edits together, then run ONE chained loop: `bun run fix <pkg> && bun run --cwd <pkg> typecheck && bun run --cwd <pkg> test`. Run root `bun run build && bun run check` once at the end (`ignoreEffectSuggestionsInTscExitCode: false` fails typecheck on Effect suggestions).

- **Cascading `TS377030` / `no-unsafe-*`:** fix the first `TS2305`/`TS2307`/`TS2339`/non-yieldable error first.
- **Declaration emit (`TS2883`/`TS2527`/`TS4020/4023/4026`):** export every error/brand/type referenced by an exported signature.
- **Layer errors / premature close:** map errors inside `make` with `Effect.mapError` + `Redacted.make(cause)`; remove inner `Effect.scoped` inside `Layer.effect`.
- **`TestClock` hangs:** confirm timer registration with `sleepWitness` before advancing time ([deterministic timers](../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers)).

## Validate Skill Changes

Run `bun run check:effect-skill` from the repository root to verify links, installed APIs, isolated TypeScript/Oxlint fences, and `ts test` blocks.
