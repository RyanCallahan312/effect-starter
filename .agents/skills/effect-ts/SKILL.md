---
name: effect-ts
description: Write, refactor, and review Effect 4 (4.2.2) TypeScript code—schemas, services, layers, domain modeling, module layout, streams, fibers, schedules, caching, config, platform I/O, HTTP, SQL, workflows, clusters, AI, MCP, RPC, CLI, Effect UI and tests—avoiding stale v3/beta APIs. Do not use for Effect v3 codebases, non-Effect TypeScript, or unrelated UI/build/linter configuration.
license: MIT
---

# Effect v4

Use installed `effect@4.2.2` patterns and target repository conventions. Nearest `AGENTS.md` and package-local guidance take precedence.

## Source Rule

Minimize turns and context bloat—target **10–14 turns total** (cached prompt re-reads dominate token spend):

1. **One batched discovery turn:** Read target package files + **1–2** matching references in one batch. Skip `bun run intent list` / `ultracite` and skip general references (`architecture.md`, `services-layers.md`, `schema-advanced.md`, `installed-version.md`) when existing package files already show conventions.
2. **Zero blind `node_modules` spelunking:** Never read whole files in `node_modules/effect` (300–450 KB) and never spend multiple turns grepping `node_modules/effect/src/`. Trust the cheatsheet and references first; if a signature is genuinely missing, batch all queries into ONE `bun run lookup-api Module.symbol` call (or `--module <subpath> <query>`).
3. **One complete write pass:** Author complete source modules and the full test suite (happy paths, error/redacted causes, interruption/cancellation, edge/bound proofs) in 1–2 batched writes. Do not drip-feed 1–2 tests per turn or run ad-hoc `bun -e` probe/smoke scripts when Vitest proves the behavior.
4. **One package verify loop:** Run `bun run fix <pkg> && bun run --cwd <pkg> typecheck && bun run --cwd <pkg> test`; fix ALL diagnostics in a single edit before re-running.
5. **One final root gate:** Run `bun run build && bun run check` once at the end (`ignoreEffectSuggestionsInTscExitCode: false` fails typecheck on Effect suggestions). Never run `bun run test:generators` unless you edited `turbo/generators/` or `tooling/`.

## Branch Chooser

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

## 4.2.2 High-Frequency Signatures

- **Concurrency & resources:** `Effect.forEach(xs, fn, { concurrency: 1 | "unbounded" | n })` · `Effect.all(xs, { concurrency })` (`concurrency` option is **required**, `TS377188`) · `Effect.acquireUseRelease(acquire, use, (res, exit) => release)` · `Fiber.interrupt(fiber)`.
- **Option / Result / Cause:** `Effect.fromOption(opt, () => err)` · `Effect.fromNullishOr(val)` · `Result.fromOption(opt, () => err)` · `Array.separate(results) -> [successes, failures]` · `Cause.hasInterrupts(c)` · `Cause.hasInterruptsOnly(c)` · `Cause.findErrorOption(c)`.
- **State & streams:** `Ref.modify(ref, s => [out, next])` · `SynchronizedRef.modifyEffect(ref, s => effect)` · `SubscriptionRef.make`/`get`/`set`/`update`/`modify`/`changes` · `PubSub.unbounded`/`bounded`/`subscribe`.
- **Platform:** `BunServices.layer` · `BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })` · `fs.writeFileString(path, content)` · `Flag.literals("name", values)` (or `Flag.Literals`).

## Core Defaults

- **Schema-first models:** branded `Schema.Class<Self, { readonly brand: unique symbol }>("id")(fields)`, multi-state unions via branded `Schema.TaggedClass` in `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))`, and branded `Schema.TaggedError`. Derive types (`typeof X.Type`); use `Schema.Struct` for anonymous shapes and `Schema.Opaque` for nominal objects.
- **Construct & branch safely:** construct with `.make(...)` (never `new` or raw tagged literals); decode unknown inputs once at ingress (`Schema.decodeUnknownEffect`); validate untrusted/computed numbers and sums with positive finite checks (`Schema.is(Schema.Finite)(x) && x > 0` or `.makeEffect`, never negated `x <= 0` / `available < x` checks that admit `NaN`) before mutating state or calling `.make(...)`. **Never read `_tag` or `.name` at runtime** and never compare status strings with `===`—use `Union.match`, `Union.isAnyOf`, `Schema.is(Status.pick([...]))`, `Match.tag` + `Match.exhaustive`, or `Effect.catchTag`.
- **Services & `R = never`:** use `Context.Service` + `Layer.effect` only for owned I/O or state (`make: Effect.gen(...)` + `static readonly layer = Layer.effect(this, this.make)` on the class). Yield dependencies once in `make` (never inside `Cache` lookups/callbacks). Wrap every Effect-returning service method and exported generator in `Effect.fn("Namespace.method")` and attach `Stream.withSpan` on tracing streams. Provide one merged layer once (`Effect.provide(mergedLayer)`).

## Repository Rules

- **Imports & keys:** named barrel imports only (`import { Effect, Schema } from "effect"`, `import { BunServices } from "@effect/platform-bun"`—never `import * as` namespace imports); `#` source imports in `src/`, relative `../src/...` in `test/`, public package exports across workspaces. Deterministic `Context.Service` keys: `@scope/pkg/slice/service/MyService` (omit `src/` and `index`, deduplicate matching filename/class).
- **Effect over globals:** `Config` (`process.env`), `HttpClient` (`fetch`), `Clock`/`DateTime` (time), `SecureRandom`/`Digest` from `effect/crypto`. Yield Effect-native Drizzle builders directly ([foreign adapters](./references/foreign-apis.md), [conventions](./references/architecture.md#enforced-conventions)).
- **Avoid first-pass errors (zero retries):**
  - Always pass `{ concurrency: ... }` to `Effect.forEach`/`Effect.all` (`TS377188`); always `return yield* Effect.fail(...)` on never-succeeding branches (`TS377006`); access index-signature properties with `obj["key"]` (`TS4111`); omit optional keys instead of passing `undefined` (`exactOptionalPropertyTypes`).
  - Always brand `Schema.Class`/`TaggedClass`/`TaggedError` with `{ readonly brand: unique symbol }`; use `Schema.Finite`/`Schema.FiniteFromString`/`Schema.Int` (`TS377098`); derive exported/service object types from schemas; use `Schema.Json` or a schema type instead of `unknown` params in `src/`.
  - Name every generator (`function* myStep()`, `func-names`); wrap `switch` `case` bodies in `{ ... }` (`switch-case-braces`); write explicit boolean checks `x !== undefined` / `s !== ""` (`strict-boolean-expressions`); avoid `async` functions without `await` (`require-await`/`TS377081`); never pass a 2nd `thisArg` to JS array methods; avoid `no-redeclare`; add `/u` to RegExp literals; use `void` only as return/generic type.
  - Use `Schema.is(MyError)(x)` (never `instanceof`); in `Effect.mapError`, name the original error and wrap `cause: Redacted.make(cause)`; use `SqlSchema` helpers instead of row-type assertions; use `Effect.fail(...)` for expected/test errors (never `Effect.die`); keep `expect(...)` directly inside `it.effect`/`it.live` and return the Effect (never `runPromise` in tests).

## Boundary Rules

- **Boundaries:** declare `cause: Schema.Redacted(Schema.Unknown)` wrapped via `Redacted.make(cause)`. Never `Effect.orDie` recoverable storage/backend failures across RPC/UI boundaries—map to a sanitized client-safe union variant so UI resets busy state and allows retries. Keep HTTP handlers thin, remote calls outside DB transactions, retries bounded to transient idempotent errors, and never claim exactly-once external delivery.
- **Do not:** no `as any`, non-null assertions, unchecked casts, suppression comments, horizontal kind folders (`schemas/`, `services/`, `utils.ts`), open `update(id, Partial<X>)`/`save(entity)` write paths, `{ ...entity, x }` spreads, blind `Layer.mergeAll`/`provideMerge`, swallowing interruption, real-sleep test waits, or hand-rolled TTL caches.
- **Proof & test rigor:** bind real servers on `port: 0` gated behind startup replay, exercise production transport/command wiring on error/reload paths, reopen SQL stores across disjoint scopes, upgrade DBs with prior migrations recorded, decode full persisted payloads or remount from storage, assert unwrapped redacted causes preserve driver diagnostics and fail `Schema.toCodecJson`, cancel an _earlier_ (non-LIFO) subscriber, reject near-miss inputs (`--flag=false`, padded IDs, negative money/quantities, caller mutation), and test transport/disconnect, SQL `COMMIT`, stream read, and pre-registration sync throw errors. For configurable limits (capacity, concurrency, TTL, retry count), test **≥2 distinct values** asserting exact counts; pipe `checkpoints.gate.enter` through `Effect.asVoid` for `void` callbacks.

## Error Recovery & Validation

- **Cascading `TS377030` / `no-unsafe-*`:** fix the first `TS2305`/`TS2307`/`TS2339`/non-yieldable error first.
- **Declaration emit (`TS2883`/`TS2527`/`TS4020/4023/4026`):** export every error/brand/type referenced by an exported signature.
- **Layer errors / premature close:** map errors inside `make` with `Effect.mapError` + `Redacted.make(cause)`; remove inner `Effect.scoped` inside `Layer.effect`.
- **`TestClock` hangs:** confirm timer registration with `sleepWitness` before advancing time ([deterministic timers](../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers)).
- **Validate skill changes:** `bun run check:effect-skill`.
