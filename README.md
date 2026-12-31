# Effect starter

A Bun and Turborepo Effect workspace with `apps/*` and `packages/*` layout, shared Effect test utilities in [packages/testing](packages/testing/) (`@starter/testing`), and Turborepo generators (`bun run gen`) for workspace packages, browser apps, vertical slices, SQLite and artifact storage, RPC servers, CLI clients, MCP servers, deployment tooling, secret management, mutation testing, and oracle verification.

## Starting a project

Create a repository from this template, clone it, and install the Bun version in [mise.toml](mise.toml). From the repository root:

```sh
bun install --frozen-lockfile
bun run gen init --args my-app "@my-org" "An Effect application."
bun run gen package --args accounts library "Account management."
bun install
bun run check
bun run build
```

Run `init` once, before adding packages. It sets the root name, testing and tooling package scopes, Turbo lint and test dependencies, Codex environment name, doc references, and this introduction. Commit the updated lockfile.

## Everyday work

- **Workspace layout (`apps/*` vs `packages/*`):** Put deployable Bun applications in `apps/*` (tagged `app` via their `turbo.json`) and reusable libraries in `packages/*` or `packages/<group>/*`. `bun run boundaries` enforces Turborepo workspace boundaries so libraries stay independent of apps and internal imports stay within package boundaries.
- The private [tooling workspace](tooling/) (`@starter/tooling`) runs directly from TypeScript. Use `bun run tooling --help` for suppression checks, skill documentation, and releases. Bun links both `tooling` and `strict-vitest` at the root; package tests use `strict-vitest` to forward Vitest filters and enforce clean output.
- `bun run check` runs formatting, type-aware Oxlint, TypeScript with Effect diagnostics, skill checks, `bun run boundaries`, Vitest, and tooling contracts. It runs offline after installation.
- `bun run build` emits JavaScript and declarations in each buildable package’s `dist`. Use `bun run dev` for watch mode and `bun run fix` for formatting and lint fixes.
- `bun run lookup-api --list FileSystem.File` lists members. Read declarations with `bun run lookup-api FileSystem.File.sync --limit 1` or target an installed adapter with `bun run lookup-api --module @effect/platform-bun/BunServices layer`. A miss exits nonzero, keeps successful results and may suggest related names in scope on stderr.
- `bun run lookup-ref --list [document]` lists documents or their section IDs. Read sections with `bun run lookup-ref sqlite#file-ownership journals#commit-point`.
- `bun run fix --diagnose packages/testing` lints and typechecks without changing source or running tests. The compiler may update its cache.
- `bun run fix --verify packages/accounts/src/index.ts` formats and lints the files you pass, then runs the owning package’s `typecheck` and `test` together. Even if lint fails, you see diagnostics from both scripts. Use existing literal workspace paths; build new dependencies first. The final gate remains `bun run check`.
- [Testing support](packages/testing/support/) (`@starter/testing`) provides log capture, virtual-time checkpoints, isolated environments, in-memory files, property checks, and module-graph assertions. See [contention, cancellation and recovery examples](packages/testing/test/behavior.test.ts) and [the harness tests](packages/testing/test/harness.test.ts) for examples.

## Toolchain and workspace maintenance

The root manifest pins `bun@1.5.0`, `tsrs@7.1.0`, `@effect/tsgo@0.79.0` and `effect@4.2.2`. In each new worktree review `mise.toml`, run `mise trust` and `mise install`, then `bun install --frozen-lockfile` and `bun run doctor`. Installation runs `bun run prepare` to patch `tsrs` with Effect diagnostics. `bun run dev` uses `turbo watch build` for Windows-compatible recompilation.

- Change Bun in `packageManager` or update compiler and Effect catalogs, then run `bun run toolchain:sync`, `bun install` and `bun run toolchain:sync:check`. Review the skill’s installed version reference alongside pin changes.
- Register directories in root `workspaces`. `bun run workspace:sync` derives sorted project references and Turbo clean/build edges from workspace manifests. `bun run workspace:sync:check` rejects drift. Generators stage the same updates. After parallel changes, one integrator should sync and regenerate `bun.lock` once.
- Source-import rules, entry-point facades and Vitest projects follow registered workspaces. Keep temporary migration exclusions in `tooling/src/ignores.ts`, shared by Oxlint and Oxfmt; remove each as its directory moves into the workspace.

### Verification modes

- During iteration use `bun run --cwd packages/testing test -- test/harness.test.ts` or, after building, `bun run --cwd tooling test -- tooling/test/package.test.ts`.
- `bun run test` starts source contracts as soon as testing builds, then runs package tests and artifact contracts together in isolated forks. Fixture writers finish before packing. `bun run check` also verifies sync, lint, types, skills and boundaries.
- `bun run test:generators` runs six parallel generator suites separately. Run it for generator and starter infrastructure changes.
- Measure warm runs normally; set `TURBO_FORCE=true` to bypass cache reads. For cold timings use a fresh installed checkout with no outputs or Turbo cache. Uncached clean tasks run before build cache restores to remove obsolete files.

## Generators

Run a command in the first column for prompts, or supply its answers in order with `--args`. Names use kebab-case; entities use PascalCase. Generators refuse to overwrite existing targets.

### Core Scaffolding

| Command | Non-interactive example | Result |
| --- | --- | --- |
| `bun run gen init` | `bun run gen init --args my-app "@my-org" "An Effect application."` | Set the project identity and scope both private workspaces. |
| `bun run gen package` | `bun run gen package --args accounts library "Account management."` | Add a scoped `library` in `packages/` or Bun `app` in `apps/`, wired to the testing package with tests and a module-cycle check. |
| `bun run gen slice` | `bun run gen slice --args accounts billing Invoice` | Add a model, error, service, public entry point, and tests to an existing source package. |

Choose a package kind with `bun run gen package`:

- Set the optional fourth argument to group libraries: `bun run gen package --args accounts library "Account management." shared` creates `packages/shared/accounts` and registers `packages/shared/*`.
- **`library`** creates `packages/<name>` with pure `effect`, no ambient platform types (`types: []`), and a public `src/index.ts`. It uses `catalog:effect` in both `peerDependencies` and `devDependencies` to share the consumer's Effect runtime.
- **`app`** creates a private Bun app in `apps/<name>` with Turbo `tags: ["app"]`, `effect`, and `@effect/platform-bun`. Its `start` script runs `src/main.ts`, which provides Bun services and runs the program defined in the side-effect-free `src/index.ts`.

### Web, backend, and connected clients

| Command | Non-interactive example | Result |
| --- | --- | --- |
| `bun run gen sqlite` | `bun run gen sqlite --args storage "Storage"` | Add a SQLite library in `packages/storage` (optional third argument: group) with `#sqlite` Bun/Node drivers and `catalog:effect` driver pins. |
| `bun run gen artifact-store` | `bun run gen artifact-store --args packages/storage` | Add private artifact staging and storage modules plus their exports to an existing library. |
| `bun run gen rpc-app` | `bun run gen rpc-app --args api "Local API"` | Add `apps/api` and, when `contractsDir` is blank, `packages/api-contracts`; pass an existing library directory to reuse its contracts. |
| `bun run gen cli` | `bun run gen cli --args command "Command client" packages/api-contracts` | Add an RPC command line client in `apps/command` against the contracts library. |
| `bun run gen mcp` | `bun run gen mcp --args bridge "Local tools" packages/api-contracts` | Add a local stdio MCP server in `apps/bridge` against the contracts library. |
| `bun run gen web` | `bun run gen web --args desk "Local notebook." true packages/api-contracts` | Add an Effect UI browser app in `apps/desk`. `e2e` defaults to `true` and includes Playwright; `contractsDir` links an existing RPC contracts library or stays blank for the in-memory transport. |

### Connected RPC, CLI, MCP, and web apps

Run these generators in order to share one contracts library:

```sh
bun run gen rpc-app --args api "Local API"
bun run gen cli --args command "Command client" packages/api-contracts
bun run gen mcp --args bridge "Local tools" packages/api-contracts
bun run gen web --args desk "Local notebook." true packages/api-contracts
```

Run `bun install` and `bun run build` at the root. Set `RPC_TOKEN` to a non-empty value in the server environment, then run `bun run --cwd apps/<name> start` (replace `<name>` with `desk`). This starts the matching RPC server and serves `dist/public` on the same origin. Open the printed loopback URL (`http://127.0.0.1:3000` by default). CLI and MCP clients use the same `RPC_TOKEN` and `RPC_PORT`. The browser requests a short-lived session instead. Notes are saved locally and synced to the server's in-memory board; restarting the server clears its copy.

With `e2e` enabled, install Chromium once using `bun run --cwd apps/<name> playwright install chromium`. Run the generated `e2e` script at the root. It builds and typechecks each participating app, then runs Playwright with an isolated server on a system-assigned port. No running server or token is needed for the tests.

For grouped libraries, `bun run gen sqlite --args storage "Storage" data` creates `packages/data/storage`. Use an unambiguous slug or a full library path for `artifact-store` and `contractsDir`, including `packages/<group>/<name>`. `slice`, `env`, and `oracles` also accept app paths.

### Opt-in Add-ons

| Command | Non-interactive example | Result |
| --- | --- | --- |
| `bun run gen infra` | `bun run gen infra --args my-app example.com my-profile proton-pass` | Add Alchemy v2, a Cloudflare Worker, Access, and release checks in `packages/infra`. |
| `bun run gen env` | `bun run gen env --args accounts env` | Add a root Varlock schema and tested Effect configuration to an existing source package. |
| `bun run gen mutation` | `bun run gen mutation --args 90` | Add `@systemfsoftware/stryker-js`, `mutant-cafe`, MCP server config, and Bun patches with a break threshold from 0 to 100 (default 90). |
| `bun run gen oracles` | `bun run gen oracles --args accounts` | Add `@tanstack/oracles` tooling, skills, and package oracle config. |

Run `bun install` at the root after adding workspace packages or dependencies. The generators use the installed `@turbo/gen` CLI.

### Secrets and deployment

Both `env` and `infra` accept `env` for environment-supplied values or `proton-pass` for the Proton Pass plugin. The `env` generator defaults `APP_ENV` to `development`; only `proton-pass` uses the optional vault name (default `My App`). The infra schema requires the approved Access email and one-time PIN provider UUID. With Proton Pass, set up the referenced vault and item or adjust the `pass://` paths. To switch providers, replace the plugin dependency, schema directives, and secret lookups together. Keep the schema annotations and Effect `Config` / `AppConfig` definitions, and commit only `.env.schema`.

After installation, `env:check` validates settings and `env:run` injects them into a command. With only `infra` installed, these root scripts delegate to `packages/infra`. For infra, configure the named Cloudflare profile with `infra profile`, validate secrets with `infra:env`, and run `verify` for a forced offline build and check. Use `plan:staging`, `deploy:staging`, and `smoke:staging` for staging; the same verbs support `production` and `preview`. Preview defaults to the current branch. `destroy:preview` requires an explicit branch. Keep Alchemy’s local state between deployments.

### Mutation testing and oracles

Mutation testing (`bun run gen mutation`) and `@tanstack/oracles` gap/replay checks (`oracle:gaps`, `oracle:gaps:changed`, `oracle:replay`) require Node.js `^24.13.1 || >=26.0.0`. The core workspace and `test:oracles` run on Bun alone.

- **Mutation testing (`bun run gen mutation`):** Adds runners in `tooling/mutation/` and a typed `stryker.config.ts` powered by `@systemfsoftware/stryker-js` (Vitest runner + TypeScript checker), contract mutation via `mutant-cafe`, an MCP entry in `mcp.json`, and bundled Bun `patches/` applied automatically by `bun install`. On Windows, the patches use directory junctions for Stryker sandbox dependencies and mutant-cafe scratch links. Mutant-cafe copies individual files. Added scripts: `stryker` (raw CLI passthrough), `mutate:local` and `mutate:ci` (diff-scoped runs against `origin/main`), `mutate:contracts` and `mutate:contracts:list` (exported contract mutation across changed packages), `mutate:mcp` (Stryker MCP server), and `test:mutation` (sequential per-package runs; pass a package slug or `apps/<name>` / `packages/<name>` to target one scope).
- **Oracle verification (`bun run gen oracles`):** Adds `vitest.oracle.config.ts` to the target package, root runners under `tooling/oracles/`, and the `.agents/skills/oracles-*` skills. Added scripts: `test:oracles`, `oracle:gaps`, `oracle:gaps:changed`, and `oracle:replay`.

## Publishing libraries

Generated packages start private. For a library you intend to publish, choose a name you own, set its `license`, remove `private`, and review the access and base branch in [`.changeset/config.json`](.changeset/config.json). Keep `apps/*` private.

Follow the [Changesets guide](.changeset/README.md) for release notes, versioning, access overrides, publishing and Git tags.

The [package contracts](tooling/test/package.test.ts) inspect `bun pm pack` archives for every export target and reject unresolved `catalog:` or `workspace:` ranges. Library testing helpers stay development-only: no testing subpath exports or runtime testing dependencies. Emitted `dist/` JavaScript must not import development-only dependencies.
