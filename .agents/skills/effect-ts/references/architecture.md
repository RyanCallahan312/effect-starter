# Workspace architecture

## Workspaces and dependency direction

Use [generators](../../../../README.md#generators) for new packages and slices. `bun run workspace:sync` updates references and build edges; `bun install` resolves new packages and dependencies. Follow the [single-writer protocol](../../../../AGENTS.md#parallel-worktree-single-writer-integration-protocol).

- `apps/<name>`: private Bun program in `src/index.ts`; only `src/main.ts` provides `BunServices.layer` and calls `BunRuntime.runMain`. For CLIs export `Command.run` and testable `Command.runWith`. Keep Playwright specs, fixtures and typechecking in the app's `e2e/`. Launch sibling APIs as scoped processes on port `0`.
- `packages/<name>` or `packages/<group>/<name>`: reusable libraries. `types: []`, side-effect-free `src/index.ts`, public exports from `dist/`. Supply platform layers in consumers.
- `packages/testing`: test-only `@starter/testing/*` under `support/`, independent of other workspaces. `bun run boundaries` rejects dependencies on app, infra (`packages/infra`) and tooling workspaces.
- Use package exports between workspaces. With `linker = "isolated"` declare every import locally. Keep exact versions in root Bun catalogs (`effect`, `typescript`, `quality`, `tooling`, `testing`). Libraries use `"effect": "catalog:effect"` in both `peerDependencies` and `devDependencies`.

## Generated slice

`bun run gen slice --args accounts billing Invoice`:

| File | Responsibility |
| --- | --- |
| `src/billing/model.ts` | Branded schemas, errors, pure transitions |
| `src/billing/service.ts` | Service factory and layer; one writer per shared record |
| `src/billing/billing.ts` | Named operations and accessors |
| `src/index.ts` | Public exports from `#billing/billing` |
| `test/billing.test.ts` | Behavior via `../src/billing/billing.ts` |

Import leaves with `#billing/model` inside `src/`. Leaves never import their own facade. `strict/no-incidental-facade` permits re-export facades only at app/library `src/index.ts` and `packages/testing/support/index.ts`.

## Enforced conventions

- Derive types from schemas and factories. Use [domain transitions](./domain-design.md) for mutations. `strictEffectProvide` in libraries: expose requirements; compose with `Layer.provide` and supply the graph in apps/tests. See [services](./services-layers.md).
- In `src/` use platform services, Effect logging, `Config`, `Schema.fromJsonString` and `Effect.gen`/`Effect.fn` in place of Node built-ins, console, env access, JSON methods, async functions and `Effect.Do`. Comment prefixes: `// Why:`, `// Invariant:`, `// Safety:`, `// Compat:`.
- Preserve causes on error narrowing, bound retries, use `Schema.Json` for arbitrary JSON, `Schema.Literals` for finite names, `Duration`/`DateTime.Utc` for time, `fs.stream` for large files. Yield services from context. Configure [JSON logging and OTLP](./runtime-observability.md) only at entry points.

## Verify module boundaries

Generated `test/architecture.test.ts` runs `assertAcyclicModules` from `@starter/testing/architecture`. Add `assertSliceBoundaries` for lazy and type-only imports ([module graph tests](../../testing/references/effect-native-and-concurrency.md#module-graph-tests)).
