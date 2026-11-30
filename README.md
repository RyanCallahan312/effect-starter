# Effect starter

A Bun workspace with one Effect library in `packages/core`. Use **Use this template** on GitHub to create a project, then clone your new repository.

## Getting started

Install the versions of Bun and Node listed in `mise.toml` (or run `mise install` with mise activated), then run these commands from the repository root.

```sh
bun install --frozen-lockfile
bun run check
bun run build
```

The check runs Ultracite with the shared Oxlint rules, TypeScript with Effect diagnostics, and Vitest. The build emits JavaScript and declarations in `packages/core/dist`. Use `bun run dev` to watch the package or `bun run format` to format and apply lint fixes. [Shared Oxlint rules](https://github.com/RyanCallahan312/oxlint-rules)

## Starting a project

Rename the root and package manifests and update the name in `.codex/environments/environment.toml`. Run `bun install` after changing a manifest and commit the updated lockfile. The example package starts private. To publish it, choose a package name you own, remove its private flag and use the included Changesets scripts.
