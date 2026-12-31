# SQLite backup and restore

WAL databases can have committed data in sidecars. Use `VACUUM INTO` outside a transaction. Keep the private staging scope open through verification and publication. On scope close, the example removes the staging directory on success, failure or interruption.

Supply `verifySqlite()` with a **new** client layer opened on the staged path. Disable WAL for verification when supported, or open read-write: a read-only open can require missing sidecars. Close the verifier before publishing a copy or moving the file out of staging. Also check migration history and a representative query.

Prove the verifier reads the snapshot. After copying, damage **only** the copy, keeping it readable:

- Violate a CHECK with `PRAGMA ignore_check_constraints = ON`. On a fresh connection require exactly one `integrity_check` row equal to `"ok"`.
- Separately create an orphan with enforcement off. Require zero `foreign_key_check` rows.

```ts test
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";

export class BackupFailed extends Schema.TaggedError<
  BackupFailed,
  { readonly brand: unique symbol }
>()("BackupFailed", {
  operation: Schema.Literals(["prepare", "vacuum", "verify"]),
  cause: Schema.Redacted(Schema.Unknown),
}) {}

export const stageSnapshot = Effect.fn("Sqlite.stageSnapshot")(
  function* stageSnapshot(parent: string) {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* fs.makeTempDirectoryScoped({ directory: parent }).pipe(
      Effect.mapError((cause) =>
        BackupFailed.make({
          operation: "prepare",
          cause: Redacted.make(cause),
        })
      )
    );

    const backupPath = path.join(dir, "snapshot.sqlite");
    yield* sql`VACUUM INTO ${backupPath}`.pipe(
      Effect.mapError((cause) =>
        BackupFailed.make({ operation: "vacuum", cause: Redacted.make(cause) })
      )
    );

    return backupPath;
  }
);

const integrity = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ integrity_check: Schema.Literal("ok") })])
);

const noViolations = Schema.decodeUnknownEffect(Schema.Tuple([]));

export const verifySqlite = Effect.fn("Sqlite.verify")(
  function* verifySqlite() {
    const sql = yield* SqlClient.SqlClient;
    yield* integrity(yield* sql`PRAGMA integrity_check`);
    yield* noViolations(yield* sql`PRAGMA foreign_key_check`);
  },
  Effect.mapError((cause) =>
    BackupFailed.make({ operation: "verify", cause: Redacted.make(cause) })
  )
);

it.effect(
  "rejects ambiguous integrity reports and foreign key violations",
  () =>
    Effect.gen(function* checkReports() {
      const ok = { integrity_check: "ok" };
      expect(yield* integrity([ok])).toEqual([ok]);
      expect(yield* noViolations([])).toEqual([]);

      for (const rows of [[], [ok, ok], [{ integrity_check: "failed" }]]) {
        expect(yield* Effect.flip(integrity(rows))).toBeInstanceOf(
          Schema.SchemaError
        );
      }

      expect(
        yield* Effect.flip(noViolations([{ table: "child" }]))
      ).toBeInstanceOf(Schema.SchemaError);
    })
);
```
