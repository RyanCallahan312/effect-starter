# Data boundaries

Contents: [Atomic files](#publish-a-file-atomically) · [Filesystem + SQL](#filesystem--sql-compensation) · [Variant schemas](#derive-database-and-public-schemas) · [Shared config & HTTP errors](#shared-configuration-and-http-errors)

## Publish a file atomically

Stage on the destination filesystem. For create-only writes, use `fs.link(staged, target)` (preserves `AlreadyExists` without check-then-write races); for replacement, preserve mode bits and `fs.rename(staged, target)` (add a lock or version check when last-writer-wins is unacceptable). For multi-file artifacts, acquire a new exclusive temp directory, write payloads first, and make the manifest rename + `committed = true` transition `Effect.uninterruptible` so finalizers only delete uncommitted staging dirs.

```ts test
import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vitest";

const PublishMode = Schema.Literals(["create", "replace"]);
const isCreate = Schema.is(Schema.Literal("create"));

export const publishText = Effect.fn("Files.publishText")(function* publishText(
  target: string,
  contents: string,
  mode: typeof PublishMode.Type
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const staged = yield* fs.makeTempFileScoped({
    directory: path.dirname(target),
    prefix: ".publish-",
  });

  yield* fs.writeFileString(staged, contents);

  if (isCreate(mode)) {
    yield* fs.link(staged, target);

    return;
  }

  const previous = yield* fs.stat(target);
  yield* fs.chmod(staged, previous.mode);
  yield* fs.rename(staged, target);
}, Effect.scoped);

it.effect("publishes exactly one creator's bytes and clears staging", () =>
  Effect.gen(function* checkPublication() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const target = path.join(dir, "result.txt");

    const winners = yield* Effect.forEach(
      ["first", "second"],
      (body) =>
        publishText(target, body, "create").pipe(
          Effect.as(body),
          Effect.catchReason("PlatformError", "AlreadyExists", () =>
            Effect.succeed(null)
          )
        ),
      { concurrency: 2 }
    );

    expect(winners.filter((winner) => winner !== null)).toEqual([
      yield* fs.readFileString(target),
    ]);
    yield* publishText(target, "replacement", "replace");
    expect(yield* fs.readFileString(target)).toBe("replacement");
    expect(yield* fs.readDirectory(dir)).toEqual(["result.txt"]);
  }).pipe(Effect.provide(BunServices.layer))
);
```

## Filesystem + SQL compensation

SQL rollback cannot undo a file write. Reject nested transactions (`Option.isSome(yield* Effect.serviceOption(sql.transactionService))`), stage into an exclusive temp directory outside the DB lock using `Effect.acquireUseRelease` + `Effect.uninterruptibleMask`, set `mayCommit = true` right after the `INSERT` inside `sql.withTransaction`, and only remove the temp dir on pre-commit failure (retain bytes on ambiguous commit acknowledgement for restart reconciliation). Record superseded paths in a cleanup table in the same transaction; delete only after commit and reference check.

## Derive database and public schemas

Use `VariantSchema.make({ variants: ["row", "insert", "public"], defaultVariant: "row" })` from `effect/schema` with `views.FieldOnly([...])` and `views.extract(schema, "public")` when storage and wire shapes share validation but differ in field visibility. Always encode responses with `Schema.encodeEffect(PublicSchema)` so private fields (e.g. `passwordHash`) are stripped at runtime, and set `onExcessProperty: "error"` on insert codecs that reject server-generated IDs.

## Shared configuration and HTTP errors

- **Shared configuration:** compose common settings via `Config.all(shared)` while each package adds its own `Config.Redacted(...)` credentials inside its `Context.Service` layer and masks errors per key ([config.md](./config.md#secret-injection-and-error-masking)).
- **Unified HTTP error representation:** implement `HttpServerRespondable.Respondable` (`[HttpServerRespondable.symbol]()`) and `{ httpApiStatus }` on branded `Schema.TaggedError` classes shared across `HttpRouter` and `HttpApiEndpoint` / `OpenApi`. Never catch-all database outages or defects into a 404; reserve `ErrorReporter.ignore` for expected failures every reporter should suppress.
