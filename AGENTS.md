# Agent Context

<!-- intent-skills:start -->

## Skill Loading

Before substantial edits, run `bun run intent list` at the workspace root to discover dependency-shipped skills. Load the most specific match with `bun run intent load <package>#<skill>`. If Intent is unavailable, report the missing dependency instead of downloading a replacement.

<!-- intent-skills:end -->

Workspace skills live in `.agents/skills/`: use [effect-ts](.agents/skills/effect-ts/SKILL.md) for Effect code and [testing](.agents/skills/testing/SKILL.md) for tests and harnesses.

## Environment & Tooling

- Install dependencies with `bun install --frozen-lockfile`. Run project scripts and installed binaries from the repository root with `bun run` rather than `bun x` or hardcoded `node_modules/.bin` paths.
- Prefer installed `node_modules/effect` source and declarations (or `bun run lookup-api <query>`) over upstream examples when APIs differ. Public APIs exported by installed `effect` and `@effect/*` packages—including APIs marked unstable (`"allowedUnstableApis": ["effect", "@effect"]`)—are permitted by the shared TypeScript config across app code, tests, tools, and skill examples. `tsconfig.base.json` keeps `"allowedExperimentalApis": []`; web apps opt into `["effect/ui"]` in their own `tsconfig.json`.
- Use barrel imports (`import { Effect, Schema } from "effect"`), construct `Schema.Class`, `Schema.TaggedClass`, and `Schema.TaggedError` values with `.make(...)` (`MyError.make(...)`, not `new MyError(...)`), and give every `Context.Service` a deterministic package+path key matching `deterministicKeys`.
- Follow the [workspace and slice conventions](.agents/skills/effect-ts/references/architecture.md) for Bun catalogs, library peers, app entrypoints, `allowedFacades` and `#` imports.

### Generator and workspace commands

Use `bun run gen` with the generator name; see [generator examples](README.md#generators). Names use kebab-case, entities use PascalCase, and `--args` values follow the prompt order. Run `bun install` after adding a workspace package or generator dependencies. Optional group arguments on `package` (fourth argument) and `sqlite` (third argument) place libraries under `packages/<group>/<name>`. Use a library slug or full library directory for `contractsDir`.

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

Run `rpc-app` before `cli`, `mcp`, or connected `web`. The `api` example creates `packages/api-contracts`, shared by all three clients. Omit `contractsDir` on `web` for in-memory sync. After `bun install` and `bun run build`, set `RPC_TOKEN` and use the connected web app's `start` script to serve the UI and API together on `127.0.0.1` (`RPC_PORT` defaults to 3000). Keep the token server-side; the browser uses a same-origin session.

For Playwright (`e2e` defaults to `true`), install Chromium with `bun run --cwd apps/<name> playwright install chromium`. The generated root `e2e` script runs each app's tests with an isolated server.

- Run `bun run doctor` to check the Bun runtime and version pins.
- After a toolchain upgrade, run `bun run toolchain:sync` and review the [installed version reference](.agents/skills/effect-ts/references/installed-version.md). Use `bun run toolchain:sync:check` to check derived pins without writing.
- Run `bun run workspace:sync` to regenerate workspace metadata from discovered manifests. Review the diff and run `bun install` after adding packages or dependencies.
- Run `bun run lookup-api <query>` to inspect installed Effect 4 declarations locally, `bun run check:templates` to render and check generator templates, `bun run typecheck:readme` to typecheck README TypeScript fences, and `bun run test:generators` to exercise scaffold contracts.

### Parallel-Worktree Single-Writer Integration Protocol

1. Assign one integrator and disjoint package paths before generation. Agree on package names, public contracts, dependency versions and who owns each shared file.
2. Workers commit package-local sources, manifests and tests. Report required catalog, membership and configuration changes with targeted proof. Route generators that write shared files through the integrator; keep root references, catalogs, lockfile and shared config under one writer.
3. The integrator combines package changes, applies shared edits once, runs `bun run workspace:sync` then `bun install` and reviews the references and lockfile together. Run `bun run workspace:sync:check` to confirm no drift, resolve cross-package failures and run the final gate on the combined tree.

## Before the First Edit: Model / Own / Bound / Prove

- **Model:** Give each domain concept an Effect Schema and derive its type.
- **Own:** Identify the owning slice/module, its authorized writer, and the `Scope` that owns its resources.
- **Bound:** Trace the normal entry point and use its existing capability seam for I/O, waits, and writes.
- **Prove:** Choose the smallest check that observes the actual promise.

For lifecycle, ownership, or authority changes, record five lines in the plan or handoff note: entry point, owner, wait/cancellation protocol, vulnerable sequence, and proof test case. Keep this record out of `src/`; `strict/no-comment` reserves comments for rationale (`// Why:`, `// Invariant:`, `// Safety:`, `// Compat:`).

## Verification & Completion Criteria

### Change-Scoped Verification Matrix

| Change | During iteration |
| --- | --- |
| CSS, layout or chart sizing | Format, bundle the web app, run affected responsive specs at 375, 1440, 2560 and 3440px; check overflow and rendered label size. |
| UI reducer, command or kit control | Mounted interaction tests, web lint and typecheck, then affected keyboard or browser specs. |
| Transport or API contract | Typecheck both ends; run contract tests and real client/server tests on ephemeral ports, including disconnect and failure paths. |
| Generators or shared configuration | Run `test:generators`, check sync for drift, build affected fixtures and verify workspace boundaries. |
| Final integration | Run cached `bun run check` and the app's full E2E suite where present. Reserve Turbo `--force` for build-graph or cache-invalidation changes. |

Work from the narrowest check outward:

- Format before lint autofix on touched paths: `bun run fix <path>` (runs `oxfmt --write`, `oxlint --fix`, and `oxfmt --write` in order) or `bun run oxfmt <path> && bun run oxlint --fix <path> && bun run oxfmt <path>`.
- Run a single Vitest file or case: `bun run --cwd packages/testing test -- test/<path> [-t "<title>"]` (replace `packages/testing` with another workspace package).
- Tooling lives in the private `@starter/tooling` workspace. Run `bun run typecheck` and `bun run test` through Turbo. For a single contract, build first and run `bun run --cwd tooling test -- tooling/test/<file>`; paths are relative to the repository root.
- Workspace checks: `bun run lint`, `bun run typecheck`, `bun run boundaries`, `bun run check:effect-skill`, `bun run check:templates`, `bun run typecheck:readme`, and `bun run test`.
- Standard completion gate: `bun run check` (`workspace:sync:check`, `toolchain:sync:check`, `lint`, `typecheck`, `check:effect-skill`, `boundaries`, and `test`).

**Zero-diagnostic invariant:** Lint, formatting, typecheck, builds, and tests must exit `0` with zero errors, warnings, hints, Vitest stderr, skipped tests, or unexpected Effect `Warn`/`Error`/`Fatal` logs. `ignoreEffectSuggestionsInTscExitCode: false` causes Effect language-service suggestions to fail `tsrs`. Capture intentional logged warnings via `createLogCapture()` and its `expectWarnings` method from `@starter/testing/logs`. Fix causes rather than silencing diagnostics with disable comments, ignores, or relaxed configs.

Shared test utilities live in [packages/testing/support/](packages/testing/support/). See the [harness guide](.agents/skills/testing/references/effect-native-and-concurrency.md#shared-test-harness) and [harness.test.ts](packages/testing/test/harness.test.ts) for examples.
