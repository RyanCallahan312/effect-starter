# Changesets

This repository uses [Changesets](https://github.com/changesets/changesets) for versioning and Git tags, and Bun for publishing to npm from `packages/*`. Nothing publishes automatically on push.

Configuration lives in [`.changeset/config.json`](config.json): `baseBranch` is `main`, `access` is `public`, `commit` is `false` (all commits are manual), `updateInternalDependencies` is `patch`, and changelogs use `@changesets/cli/changelog`.

`bun run release` uses the configured `access` (`public` or `restricted`) by default. An explicit `--access` flag overrides it for that run. For example, `bun run release --dry-run --access=restricted` previews a restricted release.

## Authoring

Run from the repository root whenever a change affects a published package:

```sh
bun run changeset
```

Select the affected package(s), choose the semver bump (`patch`, `minor`, or `major`), and write a concise user-facing summary. Commit the generated `.changeset/<name>.md` file with your change.

Skip creating a changeset for internal-only changes (root tooling, CI, or private examples) that do not change any published package.

## Checking pending changesets

Inspect queued changesets and planned version bumps against `main` without modifying files:

```sh
bun run changeset status --since=main
```

## Versioning

When ready to prepare a release on `main`:

```sh
bun run version-packages
bun install
```

`bun run version-packages` (`changeset version`) consumes pending `.changeset/*.md` files, bumps `package.json` versions, and prepends entries to each affected package's `CHANGELOG.md`. Running `bun install` refreshes `bun.lock` for the updated workspace versions.

Before committing the version bump:

- Review the updated `package.json` and `CHANGELOG.md` diffs.
- If any package `CHANGELOG.md` contains a pending `Unreleased` section, reconcile and merge those notes into the newly generated version section so no stale or duplicate `Unreleased` entries remain.
- Commit the version bumps, changelogs, removed changeset files, and updated `bun.lock` to `main`.

## Publishing

Optionally inspect the packed tarball for each package being released (for example, `bun pm pack --dry-run` inside the package directory).

Configure Bun’s npm registry credentials, then verify and publish from the repository root:

```sh
bun run check
bun run release
```

The [release script](../tooling/src/commands/release.ts) (`bun run release`) builds the workspace and runs `bun publish --recursive` to publish eligible versions. Bun resolves `catalog:` and `workspace:` ranges in the published tarballs. After publishing, `bun run changeset git-tag` creates the Git tags. Push the commits and tags to `main` after publishing.
