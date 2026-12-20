# Agent Context

<!-- intent-skills:start -->

## Skill Loading

Before substantial edits, run `bun run intent list` at the workspace root to discover dependency-shipped skills. Load the most specific match with `bun run intent load <package>#<skill>`. If Intent is unavailable, report the missing dependency instead of downloading a replacement.

<!-- intent-skills:end -->

Workspace skills live in `.agents/skills/`: use [effect-ts](.agents/skills/effect-ts/SKILL.md) for Effect code and [testing](.agents/skills/testing/SKILL.md) for tests and harnesses.

## Environment & Tooling

- Install dependencies with `bun install --frozen-lockfile`. Run project scripts and installed binaries from the repository root with `bun run` rather than `bun x` or hardcoded `node_modules/.bin` paths.
- Prefer installed `node_modules/effect` source and declarations over upstream examples when APIs differ. Public APIs exported by installed `effect` and `@effect/*` packages—including APIs marked unstable—are permitted by the shared TypeScript config across app code, tests, tools, and skill examples. The integrated `tsconfig.base.json` also permits experimental UI APIs via `"allowedExperimentalApis": ["effect/ui"]` in the Effect plugin.
- Follow the [workspace and slice conventions](.agents/skills/effect-ts/references/architecture.md) for Bun catalogs, library peers, app entrypoints, `allowedFacades` and `#` imports.

### Generator and workspace commands

Use `bun run gen` with the generator name; see [generator examples](README.md#generators). Check the registered generators and root scripts first: branches adopting the overhaul in stages may have only the core set.

| Task | Generator |
| --- | --- |
| Initialize, create a workspace, add a capability | `init`, `package` (optional `--group` for `packages/<group>/<name>`), `slice` |
| Persistence and private artifacts | `sqlite`, `artifact-store` |
| Shared transport and application adapters | `rpc-app`, `cli`, `mcp`, `web` |
| Deployment, configuration and test add-ons | `infra`, `env`, `mutation`, `oracles` |

Run workspace scripts with `bun run <script>`: `doctor` diagnoses setup and drift, `toolchain:sync` aligns version pins after an intentional upgrade, `workspace:sync` regenerates workspace metadata from discovered manifests, and `test:generators` exercises scaffold contracts. Review generated diffs. Run `bun install` after adding packages or dependencies.

### Parallel-Worktree Single-Writer Integration Protocol

1. Assign one integrator and disjoint package paths before generation. Agree on package names, public contracts, dependency versions and who owns each shared file.
2. Workers commit package-local sources, manifests and tests. Report required catalog, membership and configuration changes with targeted proof. Route generators that write shared files through the integrator; keep root references, catalogs, lockfile and shared config under one writer.
3. The integrator combines package changes, applies shared edits once, runs `workspace:sync` then `bun install` and reviews the references and lockfile together. Re-run sync to confirm no drift, resolve cross-package failures and run the final gate on the combined tree.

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
| CSS, layout or chart sizing | Format, bundle the web app, run affected responsive specs at 375, 1440 and 2560px; check overflow and rendered label size. |
| UI reducer, command or kit control | Mounted interaction tests, web lint and typecheck, then affected keyboard or browser specs. |
| Transport or API contract | Typecheck both ends; run contract tests and real client/server tests on ephemeral ports, including disconnect and failure paths. |
| Generators or shared configuration | Run `test:generators`, check sync for drift, build affected fixtures and verify workspace boundaries. |
| Final integration | Run cached `bun run check` and the app's full E2E suite where present. Reserve Turbo `--force` for build-graph or cache-invalidation changes. |

Work from the narrowest check outward:

- Format/lint touched paths: `bun run oxfmt <path>` and `bun run oxlint <path>`.
- Run a single Vitest file or case: `bun run --cwd packages/testing test -- test/<path> [-t "<title>"]` (replace `packages/testing` with another workspace package).
- Tooling lives in the private `@starter/tooling` workspace. Run `bun run typecheck` and `bun run test` through Turbo. For a single contract, build first and run `bun run --cwd tooling test -- tooling/test/<file>`; paths are relative to the repository root.
- Workspace checks: `bun run lint`, `bun run typecheck`, `bun run boundaries`, `bun run check:effect-skill`, and `bun run test`.
- Standard completion gate: `bun run check` (`lint`, `typecheck`, `check:effect-skill`, `boundaries`, and `test`).

**Zero-diagnostic invariant:** Lint, formatting, typecheck, builds, and tests must exit `0` with zero errors, warnings, hints, Vitest stderr, skipped tests, or unexpected Effect `Warn`/`Error`/`Fatal` logs. Capture intentional logged warnings via `createLogCapture()` and its `expectWarnings` method from `@starter/testing/logs`. Fix causes rather than silencing diagnostics with disable comments, ignores, or relaxed configs.

Shared test utilities live in [packages/testing/support/](packages/testing/support/). See the [harness guide](.agents/skills/testing/references/effect-native-and-concurrency.md#shared-test-harness) and [harness.test.ts](packages/testing/test/harness.test.ts) for examples.
