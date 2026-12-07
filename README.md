# Effect starter

A Bun workspace with one Effect library in `packages/core`. Use **Use this template** on GitHub to create a project, then clone your new repository.

## Getting started

Install the versions of Bun and Node listed in `mise.toml` (or run `mise install` with mise activated), then run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run check
bun run build
```

`bun run check` runs:

- `bun run lint`: Ultracite formatting and [shared Oxlint rules](https://github.com/RyanCallahan312/oxlint-rules) with `--max-warnings 0`.
- `bun run typecheck`: TypeScript with `@effect/tsgo` diagnostics (including `ignoreEffectSuggestionsInTscExitCode: false` and `bun run check:tools` for `tools/` and root configs).
- `bun run test`: Vitest package suites (including reusable Effect test helpers in `packages/core/test/support/` and resolved module-graph checks) plus `bun run test:tools` (Effect compiler witnesses, Oxlint CLI sentinels, doc contracts, and packed artifact checks).
- `bun run check:effect-skill`: validates links, installed Effect APIs, isolated TypeScript examples, and executable test fences in `.agents/skills/effect-ts/`.

The build emits JavaScript and declarations in `packages/core/dist`. Use `bun run dev` to watch the package or `bun run format` to format and apply lint fixes.

## Starting a project

Rename the root and package manifests and update the name in `.codex/environments/environment.toml`. Run `bun install` after changing a manifest and commit the updated lockfile. The example package starts private. To publish it, choose a package name you own, remove its private flag and use the included Changesets scripts.
