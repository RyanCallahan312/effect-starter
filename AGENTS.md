<!-- intent-skills:start -->

## Skill Loading

Use the repository’s installed Intent. If it is unavailable, report the missing dependency instead of downloading a replacement. Before editing files for a substantial task:

- Run `bunx --no-install --package @tanstack/intent intent list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `bunx --no-install --package @tanstack/intent intent load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.

<!-- intent-skills:end -->

## Before the first edit: Model / Own / Bound / Prove

- **Model:** Give the domain concept an Effect Schema and derive its type.
- **Own:** Identify the owning slice/module, its authorized writer, and the `Scope` that owns its resources.
- **Bound:** Trace the normal entry point and use its existing capability seam for I/O, waits, and writes.
- **Prove:** Choose the smallest check that observes the actual promise.

For lifecycle, ownership, or authority edits only (skip for routine changes), record five lines in the existing plan or task:

1. Ordinary entry point and its caller-visible promise.
2. Data owner, authorized writer, and resource lifetime owner.
3. Wait, admission, and cancellation protocol.
4. One vulnerable sequence and the assertion that observes its outcome.
5. Exact proof artifact: test file and case.

For Effect code, read the checked-in guidance in [`.agents/skills/effect-ts/SKILL.md`](.agents/skills/effect-ts/SKILL.md). Prefer the installed Effect source and documentation over upstream examples when APIs differ.

Run `bun install --frozen-lockfile` to install dependencies. From the repository root, use `bun run` for project scripts and installed tools rather than `bun x` or hardcoded `node_modules/.bin` paths.

## Fast iteration and testing

Work from the narrowest check outward:

1. **Edit loop:**
   - Format and lint touched paths only: `bun run oxfmt <path>` and `bun run oxlint <path>`.
   - Run one Vitest file or case: `bun run --cwd packages/core test -- test/<path> [-t "<title>"]`.
   - When editing `tools/`, lint rules, or configs: `bun run check:tools` and `bun run test:tools`.
2. **Pre-handoff verification:**
   - `bun run lint` runs Ultracite formatting and Oxlint checks with `--max-warnings 0`.
   - `bun run typecheck` checks workspace packages and `tools/` (including `oxlint.config.ts` and `oxfmt.config.ts`) with patched `@effect/tsgo`.
   - `bun run test` runs Vitest suites and `test:tools` (compiler witnesses, Oxlint sentinels, doc contracts, and package artifact checks).
   - `bun run check:effect-skill` validates `.agents/skills/effect-ts/` links, installed Effect APIs, isolated TypeScript examples, and executable `ts test` fences.
   - `bun run check` runs `lint`, `typecheck`, `test`, and `check:effect-skill`.

Reusable Effect test utilities live under `packages/core/test/support/` (`logs.ts`, `sync.ts`, `memory-fs.ts`, `env.ts`, `schema-coverage.ts`).

## Every diagnostic is a failure

Lint, formatting, type checking, builds, and tests must exit `0` and print no errors, warnings, hints, notices, or informational diagnostics. That includes Effect language-service diagnostics at every severity: `ignoreEffectSuggestionsInTscExitCode: false` makes suggestions fail `tsc`, too. A test that deliberately triggers a logged warning captures it and asserts it (`createLogCapture` / `expectWarnings` in `packages/core/test/support/logs.ts`). Never silence a diagnostic with a disable comment, an ignore entry, or a relaxed config: fix its cause.
