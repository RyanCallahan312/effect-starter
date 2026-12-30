---
name: effect-ts
description: Write, refactor, and review Effect 4 (4.2.2) TypeScript code—schemas, services, layers, domain modeling, module layout, streams, fibers, schedules, caching, config, platform I/O, HTTP, SQL, workflows, clusters, AI, MCP, RPC, CLI, Effect UI and tests—avoiding stale v3/beta APIs. Do not use for Effect v3 codebases, non-Effect TypeScript, or unrelated UI/build/linter configuration.
license: MIT
---

# Effect v4

Use installed Effect 4 patterns and the target repository's conventions. Established package guidance still takes precedence unless the task changes it.

## Source Rule

Keep context lean so verification and iteration stay fast:

1. **Read at most 1–2 primary references** matching the task surface below. Do **not** preload `installed-version.md`, `architecture.md`, `services-layers.md`, or `schema-advanced.md` when the defaults below or the existing package files already show the conventions.
2. **Effect 4.2.2 export paths & beta renames** (root catalog pins `effect@4.2.2`):
   - Public subpaths (never beta unstable subpaths or legacy scoped platform/schema packages): `effect` (`Schema`, `Effect`, `Layer`, `Context`, `Stream`, `Schedule`, `Cache`, `Config`, `Result`), `effect/sql`, `effect/rpc`, `effect/http`, `effect/cli`, `effect/ai`, `effect/workflow`, `effect/cluster`, `effect/process`, `effect/crypto`, `effect/ui`, `effect/ui/html`, `effect/ui/kit`, `effect/testing`.
   - Common v3/beta renames: Context Tag -> `Context.Service`, scoped layer -> `Layer.effect`, catchAll -> `Effect.catch`, either -> `Effect.result`, Either -> `Result`, TaggedErrorClass -> `Schema.TaggedError`, lowercase Config helpers -> `Config.String`/`Config.Boolean`/`Config.Redacted`, Schedule both/either/take -> `Schedule.max([...])`/`Schedule.min([...])`/`Schedule.upTo({ times })`.
   - **No layer-level mapError/fail helpers**: translate acquisition errors inside `make` / `Layer.effect` with `Effect.mapError` + `Redacted.make(cause)`.
3. **Bounded API lookup before reading raw source**: Only for unfamiliar or specialized APIs (not routine `Effect`/`Schema`/`Ref` operations), run local declaration lookup before opening `node_modules/effect/src/`:
   ```sh
   bun run lookup-api <query>
   bun run lookup-api --module <subpath> <query>
   ```
   Nearest `AGENTS.md` and package-local guidance still take precedence.

## Implementation Order

1. **Model the domain with Effect Schema first.** Define branded `Schema.Class` values, tagged unions (`Schema.TaggedClass` + `Schema.toTaggedUnion("_tag")`), and `Schema.TaggedError` failures before writing behavior—even when no external parsing is needed yet. Derive types from schemas instead of maintaining parallel `interface` or union types.
2. **Use a service for owned I/O or state.** Follow the [factory and layer pattern](./references/services-layers.md#colocate-a-capability) to keep method requirements `R = never`.
3. **Colocate by capability.** Use `bun run gen slice` and follow the [generated layout](./references/architecture.md#generated-slice).
4. **Decode at ingress; don't wait for ingress to model the domain.** Boundary decoding and domain modeling are separate decisions.

## Branch Chooser

Open **only the 1–2 primary references** directly needed for the current task.

### Primary Task References

| Task | Reference |
| --- | --- |
| Schemas, brands, variants, errors, codecs, recursion | [Schema](./references/schema-advanced.md) |
| Services, `make` factories, Layers, `Effect.fn`, scoped workers | [Services and Layers](./references/services-layers.md) |
| Workspace boundaries, slice layout, generators, diagnostics | [Architecture](./references/architecture.md) |
| SQLite WAL, `SqlSchema`, atomic transactions, `VACUUM INTO` backups | [SQLite](./references/sqlite.md) |
| Shared RPC contracts, HTTP & WebSocket servers, readiness & cleanup | [RPC over HTTP](./references/rpc-http.md) |
| Effect UI components, kit controls, storage isolation, `HtmlPlay` tests | [Effect UI](./references/ui.md) |
| Contract-derived CLI commands, flags, structured stdout | [CLI](./references/cli.md) |
| MCP stdio transport, explicit allowlists, stderr logging | [MCP](./references/mcp.md) |
| Scope, resources, fibers, bounded concurrency, streams, retry, cache | [Resources and Concurrency](./references/resources-concurrency.md) · [Scheduling](./references/scheduling.md) · [Caching](./references/caching.md) · [Streams](./references/streams.md) |
| Promises, callbacks, abort/unsubscribe cancellation | [Foreign APIs](./references/foreign-apis.md) |
| Effect tests, `TestClock`, `sleepWitness`, service doubles | [Workspace testing skill](../testing/SKILL.md) · [Dual-tag test layer](./references/testing.md#stateful-test-services) |
| Durable `Workflow` & `Activity` (`effect/workflow`) | [Workflows](./references/workflows.md) |
| Sharded `Entity` & `TestRunner` (`effect/cluster`) | [Clustering](./references/clustering.md) |

### Specialized References (Read Only When Specifically Needed)

| Task | Reference |
| --- | --- |
| Full 4.2.2 export table & beta-to-stable migration checklist | [Installed version](./references/installed-version.md) |
| Sorting, instant cutoffs, indexes, random selection | [Collections, order and time](./references/collections-order-time.md) |
| Graduation ladder, subdomains, guarded records, ports | [Domain and Slice Design](./references/domain-design.md) |
| Environment configuration & `ConfigProvider` | [Config](./references/config.md) |
| `FileSystem`, `Path`, child processes, encoding, platform Layers | [Platform I/O](./references/platform.md) |
| Postgres or Effect-native Drizzle | [SQL](./references/sql.md) |
| Multiplexed NDJSON subprocess request/reply protocols | [Subprocess protocols](./references/subprocess-protocols.md) |
| HTTP clients, Bun servers, Workers, origin/auth hardening | [HTTP](./references/http.md) |
| Bun entrypoints, `ManagedRuntime`, graceful shutdown, telemetry | [Runtime and Observability](./references/runtime-observability.md) |
| AI, GraphQL, HTTP API, OpenAPI, other specialized modules | [Specialized Modules](./references/specialized.md) |
| Service families, plugins, optional capabilities, stored callbacks | [Service composition and scope](./references/composition.md) |
| Atomic writes, storage/wire schemas, shared settings, HTTP errors | [Data boundaries](./references/data-boundaries.md) |
| Chat isolation, typed decisions, generated schemas, browser RPC | [AI and RPC](./references/ai-and-rpc.md) |

These last three references adapt patterns from Harry Solovay’s Effect Miami talk ([slides](https://github.com/harrysolovay/effect-miami/blob/main/slides.md), [recording](https://www.youtube.com/watch?v=_tSGby_q890)). Each describes what to test at the caller's boundary. In review, identify the triggering input or event order and the observable failure.

## Core Defaults

- Use `Effect.fn("Namespace.method")` for every Effect-returning service operation and exported generator operation, including zero-argument reads. Keep plain `Effect.gen` for local composition and factories.
- Keep decisions over known values pure; use generators to obtain inputs and coordinate effects, and attach timeout, retry, tracing, provisioning, and interruption policy with combinators.
- Compose bottom-up: schema primitives -> concrete values and `make` factories -> pure policies and layers. Wire cross-slice dependencies only at the composition root.
- For reusable policy, prefer a canonical pipeable value; treat options objects as convenience syntax that normalizes to it rather than as the policy algebra.
- Build and provide Layers near the runtime boundary; run Effects only at application, framework, script, or test edges.
- Decode unknown input once at ingress and pass validated values inward.
- Never inspect, compare, switch on, destructure, or index `_tag` at runtime. Use generated union matchers/predicates (`Union.match`, `Union.isAnyOf`, `Match.tag` + `Match.exhaustive`) or Effect's domain helpers.
- Keep expected failures in `E`. Preserve defects and interruption unless a named supervision boundary has a truthful policy for them.
- Make resource, Scope, and fiber ownership explicit.

## Quick Selection

| Need | Default |
| --- | --- |
| Named domain concept | Branded `Schema.Class` (`Schema.Class<Self, { readonly brand: unique symbol }>("id")(fields)`) |
| Anonymous shape, tool input, or fragment | `Schema.Struct` |
| Scalar identity | Checked schema, then `Schema.brand` |
| Nominal plain object (no methods) | `Schema.Opaque` |
| Domain variant | Branded `Schema.TaggedClass` in `Schema.Union([...]).pipe(Schema.toTaggedUnion("_tag"))` |
| Tagged-union membership | `Union.isAnyOf` (decoded) / `Union.guards.Tag` (unknown) |
| Tagged-union branching | `Union.match`, or `Match.tag` with `Match.exhaustive` |
| Expected failure | Branded `Schema.TaggedError` |
| Fold success and typed failure into a value | `Effect.match` |
| Branch into effects on success or typed failure | `Effect.matchEffect` |
| Keep a typed outcome as data for later decisions | `Effect.result` (defects and interruption still propagate) |
| Translate only the typed error channel | `Effect.mapError` |
| Forward a call or add tracing only | Compose directly; add `Effect.withSpan` for a tracing boundary instead of a forwarding-only `Effect.gen` |
| Unknown payload | `Schema.decodeUnknownEffect` |
| Trusted construction | `schema.make` |
| Fallible Effect construction | `schema.makeEffect` |
| Existing value | `Effect.succeed` |
| Non-throwing synchronous work | `Effect.sync` |
| Throwing synchronous API | `Effect.try` |
| Promise API | `Effect.tryPromise` with immediate error normalization |
| One callback result | `Effect.callback` |
| Many time-ordered values | `Stream` |
| Runtime settings | `Config`, installed with `ConfigProvider` at a boundary |
| Retry or polling policy | `Schedule` |
| Keyed TTL lookup dedupe | `Cache` |
| One memoized Effect | `Effect.cached` / `cachedWithTTL` |

## Repository Rules

- Use package-private source-rooted `#` imports inside `src/` (for example, `#billing/model`) and relative `../src/billing/billing.ts` from `test/`. Import other packages through their public exports.
- Add definition-site `Stream.withSpan` when the stream is a useful tracing boundary.
- Inside Effect operations, use services instead of ambient globals: `Config` instead of `process.env`, `HttpClient` instead of global `fetch`, `Clock` / `DateTime` instead of global time, and Effect sleep/delay instead of global timers.
- Use barrel imports (`import { Effect, Schema } from "effect"`) and construct `Schema.Class`, `Schema.TaggedClass`, and `Schema.TaggedError` values with `.make(...)` (`MyError.make(...)`, never `new MyError(...)`; `newSchemaClass: "error"`).
- Give every `Context.Service` a deterministic package+path key matching `deterministicKeys` (for example `@scope/pkg/slice/service/MyService`, omitting `src/` and `index`, and deduplicating when filename matches class name).
- Run `bun run fix <path>` to apply Ultracite/Oxfmt formatting and safe lint fixes on touched paths before wider checks.
- Follow [source diagnostics](./references/architecture.md#enforced-conventions) for JSON codecs, generators, imports and service boundaries.
- Use `Random` only for non-security-sensitive randomness. Use the `SecureRandom` service from `effect/crypto` for secure bytes, UUIDs, and tokens; use its `Digest` service for digests.
- Follow [foreign adapter rules](./references/foreign-apis.md) for cancellation and error normalization.
- Yield Effect-native Drizzle builders directly. Do not wrap them in Promise adapters.
- Use result types and typed errors for expected control flow. Do not throw from Effect-native domain code.

## Boundary Rules

- For boundary errors, declare `cause: Schema.Redacted(Schema.Unknown)` and wrap the original failure with `Redacted.make(cause)` before construction.
- Keep HTTP/framework handlers thin: decode, read context, call a service, and translate typed outcomes.
- Keep network/provider calls outside authoritative database transactions.
- Retry only classified transient failures and only with proven idempotency.
- Keep exhausted failures visible unless the current boundary has a real fallback.
- Treat persisted and remote schemas as compatibility contracts.
- Do not claim exactly-once external effects from workflow, activity, cluster, queue, or persistence semantics; design idempotency and reconciliation.

## Do Not

- Do not silence Effect typing with `as any`, non-null assertions, or unchecked casts.
- Do not split capabilities into horizontal kind folders (`schemas/`, `services/`, `layers/`, `types.ts`, `utils.ts`) or put pattern words (`*Aggregate`, `*ValueObject`, `*Specification`) in domain names.
- Do not expose open write paths (`update(id, patch: Partial<X>)` or a public `save(entity)`) on shared records; expose domain verbs or a guarded transition door.
- Do not bypass class validation with plain object spreads (`{ ...entity, x }`); construct a new instance with `Entity.make({ id: entity.id, x })`.
- Do not use cause-level recovery when typed-error recovery is sufficient.
- Do not convert interruption into an ordinary success or failure.
- Do not use `Layer.mergeAll` or `provideMerge` as blind compile fixes.
- Do not hide required credentials, persistence, transport, or authority behind defaulted references.
- Synchronize tests with [explicit signals](../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers), not sleeps.
- Do not hand-roll TTL/in-flight caches when `Cache` fits.

## Error Recovery & Zero-Churn Triage

During iteration, run targeted package checks (`bun run fix <pkg>`, `bun run --cwd <pkg> typecheck`, `bun run --cwd <pkg> test`) before running root `bun run build` and `bun run check` once at completion. Do **not** run `bun run test:generators` unless you edited `turbo/generators/`.

| Failure | Fix |
| --- | --- |
| `TS377030 anyUnknownInErrorContext` or cascading `TS2305`/`TS2307`/`TS2339`/`no-unsafe-*` | **Zero-Churn Triage:** fix the **first** unresolved export, module, member, or non-yieldable error in the file before touching downstream `TS377030` lines; cascades usually vanish. |
| Declaration emit (`TS2883`, `TS2527`, `TS4020/4023/4026`) | Export every error class, branded schema, or type referenced by an exported function/layer signature, or annotate the exported return type explicitly. |
| Missing layer mapError/fail or v3/beta API | Translate acquisition errors inside `make` / `Layer.effect` with `Effect.mapError` + `Redacted.make(cause)`. Run `bun run lookup-api <query>` or check [Installed Version](./references/installed-version.md). |
| `Schema.make` type/runtime mismatch or `newSchemaClass` (`TS377094`) | Module-level `Schema.make` builds a schema from an AST; construct `Schema.Class`, `Schema.TaggedClass`, and `Schema.TaggedError` values with `MyClass.make(...)` or `MyClass.makeEffect(...)`, not `new MyClass(...)`. |
| `deterministicKeys` (`TS377049`) | Use the exact package+path identifier reported by `tsrs` for `Context.Service` (for example `@scope/pkg/slice/service/MyService`; `src/` and `index` are omitted, and matching filename/class names deduplicate). |
| `eslint(no-redeclare)` on schema + type | Never export a value and `type` with identical names: name the schema `FooSchema` and derive `export type Foo = typeof FooSchema.Type` (or use `Schema.Class`). |
| `TS377033 multipleEffectProvide` / `strict(no-incidental-facade)` | Merge layers (`Layer.merge` / `Layer.provideMerge`) into one `Effect.provide(...)` call; call owning functions directly instead of pass-through wrappers. |
| `typescript(no-invalid-void-type)` | Keep `void` only as a return type or `Effect.Effect<void>`; use `undefined` in unions, `Deferred`/`Queue` payloads, or generic type args when flagged. |
| `TS377006 missingReturnYieldStar` / `TS377037 schemaSyncInEffect` / `TS377188 missingConcurrencyOption` | Use `return yield*` for terminal failures, `Schema.decodeEffect`/`encodeEffect` inside generators, and explicit `{ concurrency: 1 }` or `{ concurrency: N }` on `Effect.forEach`. |
| `strict(no-exported-plain-effect-gen)` / `package-tests(no-manual-runner)` / `strict(no-anonymous-table)` | Wrap exported generator ops in `Effect.fn`, return Effects to `it.effect` instead of `Effect.runPromise`, and place long-lived `Map`/`Set` state inside a named service module. |
| `anti-slop-effect(no-manual-tagged-construction)` / `strict(no-name-comparison)` | Construct tagged values with `.make(...)` and compare branded/schema owners via `Schema.is` or `Union.match` rather than raw string checks. |
| Scoped resource closes before service use | Remove inner `Effect.scoped` inside `Layer.effect`; the layer already owns the `Scope`. |
| `TestClock` test hangs on sleep or retry | Use `sleepWitness` to confirm registration before advancing time. See [deterministic timers](../testing/references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers). |
| Effect language-service diagnostic (`schemaNumber`, `schemaClassMissingBrand`, `floatingEffect`) | Fix the cause: use `Schema.Finite`, add the schema brand, or compose/yield the Effect. `ignoreEffectSuggestionsInTscExitCode: false` fails typecheck on suggestions. |

## Validate Skill Changes

Each TypeScript fence compiles in isolation and must pass workspace Oxlint. Ordinary examples use `src/` diagnostics and generated-library types (ES2022, no ambient types). Explicit Bun or Node platform imports enable Bun types; `ts test` examples live in `test/` and also have Bun types.

Mark a fence `ts test` when it contains a Vitest `it.effect` regression case alongside the implementation it exercises. Use deterministic providers and resource signals so tests can run without network credentials or sleeps.

From the repository root, run:

```sh
bun run check:effect-skill
```

This check typechecks and lints every fence before running the marked ones.
