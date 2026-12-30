# Workspace architecture

Contents: [Workspaces](#workspaces-and-dependency-direction) · [Generated slice](#generated-slice) · [Enforced conventions](#enforced-conventions) · [Module boundaries](#verify-module-boundaries)

Start with `bun run gen package` / `bun run gen slice` ([generator arguments](../../../../README.md#generators)), then run `bun run workspace:sync` and `bun install`. See the [integration protocol](../../../../AGENTS.md#parallel-worktree-single-writer-integration-protocol).

## Workspaces and dependency direction

| Location | Owner and runtime |
| --- | --- |
| `apps/<name>` | Private Bun app (`tags: ["app"]`). `src/index.ts` defines the program without running it; `src/main.ts` imports `#index`, provides `BunServices.layer`, and calls `BunRuntime.runMain`. |
| `packages/<name>` or `packages/<group>/<name>` | Reusable library (`types: []`, side-effect-free `src/index.ts`, public exports -> `dist/`). Leave platform layers to consumers. |
| `packages/testing` | Test-only harness (`tags: ["testing"]`, source root `support/`), imported via `@starter/testing/*`. |
| `packages/infra` / `tooling` | Deployment (`tags: ["infra"]`) and private `@starter/tooling` CLI/contracts; apps and libraries never depend on them. |

- `bun run boundaries` forbids depending on `app`, `infra`, or `tooling` workspaces, and `testing` cannot depend on other workspaces. Use package exports across workspaces, never relative paths into another package's source.
- Flat `packages/*` is the default; optional `packages/<group>/*` is organizational only. Never hardcode `../../` or maintain root tsconfig references by hand—run `bun run workspace:sync`.
- Keep Playwright specs/fixtures/typecheck under the owning `apps/<name>/e2e/`; spawn sibling APIs as scoped subprocesses on port `0` rather than importing the API app.
- For CLIs in `apps/*`, `src/index.ts` exports `Command.run(command, { version })` and testable `Command.runWith(command, { version })`; only `src/main.ts` runs it.
- Pin all dependency versions in root Bun catalogs (`effect`, `typescript`, `quality`, `tooling`, `testing`). With `linker = "isolated"` and `exact = true`, declare every imported package in the consuming workspace; libraries declare `"effect": "catalog:effect"` in both `peerDependencies` and `devDependencies`.

## Generated slice

`bun run gen slice --args accounts billing Invoice` creates:

```text
src/index.ts                public facade exporting from #billing/billing
src/billing/model.ts        branded schemas, errors, pure transitions
src/billing/service.ts      make factory, Context.Service, layer
src/billing/billing.ts      named exports and accessors
test/architecture.test.ts   acyclic module check
test/billing.test.ts        deterministic slice tests
```

- Use `#billing/model` / `#billing/service` inside `src/` (`strict/prefer-source-imports`) and `../src/billing/billing.ts` from `test/`. Leaves never import their own facade.
- `strict/no-incidental-facade` allows facades only in `apps/*/src/index.ts`, library `src/index.ts`, and `packages/testing/support/index.ts`; avoid extra pass-through re-export files.
- Route shared-record mutations through one owning service with named domain transitions—never partial-update patches. See [Domain design](./domain-design.md).

## Enforced conventions

- Derive types from schemas/factories (`strict/no-handwritten-object-type`), construct schema classes/errors with `.make(...)` (`newSchemaClass: "error"`), use barrel imports (`preferBarrelImport: "error"`), and use deterministic package+path `Context.Service` keys (`deterministicKeys: "error"`). See [services and layers](./services-layers.md).
- `strictEffectProvide` applies to `packages/*/src/**`: return requirements to consumers and compose with `Layer.provide`; provide the full graph at app/test boundaries.
- In `src/`, Node built-ins, `console.*`, `process.env`, `JSON.parse`/`JSON.stringify`, `async` functions, and `Effect.Do` are disallowed—use platform services, Effect logging, `Config`, `Schema.fromJsonString`, and `Effect.gen`/`Effect.fn`. Line comments require rationale prefixes (`// Why:`, `// Invariant:`, `// Safety:`, `// Compat:`).
- Retain original causes when narrowing errors (`require-cause-when-narrowing`), bound retries (`no-unbounded-retry`), avoid `unknown` params/returns (`Schema.Json` for arbitrary JSON), model finite sets with `Schema.Literals` (`no-name-comparison`), use `Duration`/`DateTime.Utc` (`no-raw-time`), yield services from context (`no-service-parameters`), and stream large files (`fs.stream`).
- Configure structured logging (`Logger.consoleJson`) and OTLP exporters at app entrypoints only ([runtime & observability](./runtime-observability.md)).

## Verify module boundaries

Generated `test/architecture.test.ts` runs `assertAcyclicModules` from `@starter/testing/architecture`; add `assertSliceBoundaries` for lazy/type-only slice isolation ([module graph tests](../../testing/references/effect-native-and-concurrency.md#module-graph-tests)).
