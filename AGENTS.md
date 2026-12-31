# Agent Context

Workspace skills live in `.agents/skills/`: use [effect-ts](.agents/skills/effect-ts/SKILL.md) for Effect code and [testing](.agents/skills/testing/SKILL.md) for tests and harnesses. Only run `bun run intent list` when editing third-party linter/formatter config (`ultracite`); skip it for ordinary workspace tasks.

## Environment & Tooling

- Install dependencies with `bun install --frozen-lockfile`. Run scripts and installed binaries from the repository root with `bun run` (never `bun x` or hardcoded `node_modules/.bin` paths).
- Use `bun run lookup-ref --list [document]` for skill sections and `bun run lookup-api Module.symbol --limit 1` for installed declarations (`--list FileSystem.File` lists members). Never read whole files or run multi-turn grep loops in `node_modules/effect`. Public APIs exported by installed `effect` and `@effect/*` packages—including unstable APIs (`"allowedUnstableApis": ["effect", "@effect"]`)—are permitted by `tsconfig.base.json`; web apps opt into `["effect/ui"]` in their own `tsconfig.json`.
- Use barrel imports (`import { Effect, Schema } from "effect"`), construct `Schema.Class`/`Schema.TaggedClass`/`Schema.TaggedError` with `.make(...)` (never `new`), and give every `Context.Service` a deterministic package+path key matching `deterministicKeys`.
- Follow [workspace and slice conventions](.agents/skills/effect-ts/references/architecture.md) for Bun catalogs, library peers, app entrypoints, `allowedFacades`, and `#` imports.

### Generator and workspace commands

Use `bun run gen` with kebab-case names, PascalCase entities, and positional `--args` ([generator examples](README.md#generators)). Run `bun install` after adding a workspace package or generator dependencies. Optional group arguments on `package` (4th) and `sqlite` (3rd) place libraries under `packages/<group>/<name>`.

| Task | Non-interactive example |
| --- | --- |
| Initialize project identity and private workspace scopes | `bun run gen init --args my-app "@my-org" "An Effect application."` |
| Create a library or Bun app | `bun run gen package --args accounts library "Account management."` |
| Add a vertical Effect slice | `bun run gen slice --args accounts billing Invoice` |
| Create a SQLite library | `bun run gen sqlite --args storage "Storage"` |
| Add private artifact storage to a library | `bun run gen artifact-store --args packages/storage` |
| Create an HTTP and WebSocket RPC server | `bun run gen rpc-app --args api "Local API"` |
| Create an RPC command line client | `bun run gen cli --args command "Command client" packages/api-contracts` |
| Create a local stdio MCP server | `bun run gen mcp --args bridge "Local tools" packages/api-contracts` |
| Add an Effect UI browser app | `bun run gen web --args desk "Local notebook." true packages/api-contracts` |
| Add an Alchemy Cloudflare deployment | `bun run gen infra --args my-app example.com my-profile proton-pass` |
| Add Varlock and an Effect configuration boundary | `bun run gen env --args accounts env` |
| Add Stryker mutation testing | `bun run gen mutation --args 90` |
| Add `@tanstack/oracles` verification | `bun run gen oracles --args accounts` |

Run `rpc-app` before `cli`, `mcp`, or connected `web` (omit `contractsDir` on `web` for in-memory sync). After `bun install` and `bun run build`, set `RPC_TOKEN` and start the connected web app on `127.0.0.1` (`RPC_PORT` defaults to `3000`); keep the token server-side. For Playwright (`e2e` defaults to `true`), install Chromium with `bun run --cwd apps/<name> playwright install chromium`.

- Utility scripts: `bun run doctor`, `bun run toolchain:sync` / `bun run toolchain:sync:check` ([installed versions](.agents/skills/effect-ts/references/installed-version.md)), `bun run workspace:sync` (then `bun install` after adding packages/deps), `bun run lookup-api <query...>`, `bun run check:templates`, `bun run typecheck:readme`, and `bun run test:generators` (only when editing `turbo/generators/` or `tooling/`).

### Parallel-Worktree Single-Writer Integration Protocol

Assign one integrator and disjoint package paths before generation. Workers commit package-local files and route shared root files (references, catalogs, lockfile, shared config) through the integrator, who runs `bun run workspace:sync && bun install`, verifies `bun run workspace:sync:check`, and runs the final gate.

## Before the First Edit: Model / Own / Bound / Prove

- **Model:** Give each domain concept an Effect Schema and derive its type.
- **Own:** Identify the owning slice/module, authorized writer, and owning `Scope`.
- **Bound:** Trace the normal entry point and use its existing capability seam for I/O, waits, and writes.
- **Prove:** Choose the smallest check that observes the actual promise. Keep rationale comments minimal (`// Why:`, `// Invariant:`, `// Safety:`, `// Compat:`; `strict/no-comment` rejects other comments in `src/`).

## Verification & Completion Criteria

### Change-Scoped Verification Matrix

| Change | During iteration |
| --- | --- |
| CSS, layout or chart sizing | Format, bundle the web app, run affected responsive specs at 375, 1440, 2560 and 3440px; check overflow and rendered label size. |
| UI reducer, command or kit control | Mounted interaction tests, web lint and typecheck, then affected keyboard or browser specs. |
| Transport or API contract | Typecheck both ends; run contract tests and real client/server tests on ephemeral ports, including disconnect and failure paths. |
| Edits under `turbo/generators/` or `tooling/` | Run `bun run test:generators`, check sync for drift, build affected fixtures and verify workspace boundaries. Do **not** run `test:generators` when only invoking `bun run gen` or `workspace:sync`. |
| Final integration | Run cached `bun run check` (and the app's E2E suite where present). Reserve Turbo `--force` for build-graph or cache-invalidation changes. |

Work from the narrowest check outward:

- `bun run fix --diagnose <paths>` lints without source edits and typechecks owning workspaces. `bun run fix <paths>` formats and applies safe lint fixes.
- `bun run fix --verify <paths>` also runs `typecheck` and `test` in each owning workspace, including after lint errors. Pass existing workspace files or directories. Keep `bun run check` as the final gate.
- Single Vitest file/case: `bun run --cwd packages/testing test -- test/<path> [-t "<title>"]` (substitute package dir).
- Tooling contracts (`@starter/tooling`): build first, then `bun run --cwd tooling test -- tooling/test/<file>`.
- Workspace checks: `bun run lint`, `bun run typecheck`, `bun run boundaries`, `bun run check:effect-skill`, `bun run check:templates`, `bun run typecheck:readme`, `bun run test`.
- Standard completion gate: `bun run check` (`workspace:sync:check`, `toolchain:sync:check`, `lint`, `typecheck`, `check:effect-skill`, `boundaries`, `test`).

**Zero-diagnostic invariant:** Lint, formatting, typecheck, builds, and tests must exit `0` with zero errors, warnings, hints, Vitest stderr, skipped tests, or unexpected Effect `Warn`/`Error`/`Fatal` logs (`ignoreEffectSuggestionsInTscExitCode: false` fails `tsrs` on Effect suggestions). Capture intentional warnings via `createLogCapture()` / `expectWarnings` from `@starter/testing/logs`. Never silence diagnostics with disable comments, ignores, or relaxed configs.

Shared test utilities live in [packages/testing/support/](packages/testing/support/) ([behavior tests](packages/testing/test/behavior.test.ts), [harness guide](.agents/skills/testing/references/effect-native-and-concurrency.md#shared-test-harness), [harness.test.ts](packages/testing/test/harness.test.ts)).
