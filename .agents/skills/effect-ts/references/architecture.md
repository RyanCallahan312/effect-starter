# Workspace architecture

## Workspaces and dependency direction

[Generators](../../../../README.md#generators) scaffold packages and slices. `bun run workspace:sync` updates references and build edges. `bun install` resolves new packages/dependencies. Follow the [single-writer protocol](../../../../AGENTS.md#parallel-worktree-single-writer-integration-protocol).

- `apps/<name>`: `src/index.ts` holds the program. Only `src/main.ts` supplies `BunServices.layer` and calls `BunRuntime.runMain`. Expose CLI `Command.runWith` for parser tests. Keep Playwright specs and typechecking in `e2e/`. Bind loopback on port `0`.
- `packages/[<group>/]<name>`: portable (`types: []`), pure `src/index.ts`. Preserve the generated string export `".": "./dist/index.js"` and `./package.json`. Build libraries before consumers. Composition uses `Layer.provide`; platform layers belong to the app.
- The root README checks commands against scripts and bins. Document a real package script (`bun run --cwd apps/<name> start`) with its working directory; put direct source invocations and local paths in the app README. `--cwd` examples in the root README require a declared script even for installed CLIs.
- Tests import `@starter/testing/*` from `packages/testing/support`. `bun run boundaries` rejects dependencies on apps, infra and tooling.
- Isolated linking requires local declarations for imports. Pin versions in root Bun catalogs. Libraries put `"effect": "catalog:effect"` in both peer and dev dependencies.

## Generated slice

`bun run gen slice --args accounts billing Invoice` creates `src/billing/{model,service,billing}.ts` (schemas and pure transitions, service factory and layer, named operations). One writer per shared record. Only `src/index.ts` re-exports from `#billing/billing`. Leaves import `#billing/model` directly. Test via `../src/billing/billing.ts`.

## Enforced conventions

- [Services](./services-layers.md) own I/O; [domain operations](./domain-design.md) own mutations. Named `Effect.fn` exports. In `src/` use platform services, `Config`, `Schema.fromJsonString`, `Duration`/`DateTime.Utc`, `fs.stream` for large files and [Effect logging](./runtime-observability.md).
- Comment prefixes: `// Why:`, `// Invariant:`, `// Safety:`, `// Compat:`. Separate value and type export statements with a blank line.

## Verify module boundaries

Generated `test/architecture.test.ts` uses `assertAcyclicModules`. Add `assertSliceBoundaries` for lazy and type-only imports ([module graph tests](../../testing/references/effect-native-and-concurrency.md#module-graph-tests)).
