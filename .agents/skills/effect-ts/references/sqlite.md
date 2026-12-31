# SQLite

Contents: [Runtime](#runtime-and-imports) · [Lifetime & init](#client-lifetime-and-initialization) · [JSON repository](#schema-backed-json-repository) · [Transactions](#transactions-and-units-of-work) · [Backup & restore](#backup-and-restore-rehearsal)

Use for SQLite under Bun + Node alongside [SQL](./sql.md). Verify optional driver exports (`@effect/sql-sqlite-bun` / `@effect/sql-sqlite-node`) against installed packages.

## 4.2.2 SQL Quick Signatures

- `SqlClient.SqlClient`: tagged template `sql\`...\``, `sql.withTransaction(effect)`, `sql.transactionService`, `SqlClient.activeTransactionConnection(tx)`.
- `SqlSchema`: `SqlSchema.findOne`, `SqlSchema.findOneOption`, `SqlSchema.findAll`, `SqlSchema.void` (each takes `{ Request, Result?, execute }`).
- `Migrator`: `Migrator.fromRecord({ "0001_name": effect })`, `Migrator.make({})({ loader })`.
- `SqlError.SqlError` (from `effect/sql`): wrap startup, query, and `COMMIT` errors inside a branded `Schema.TaggedError` with `cause: Schema.Redacted(Schema.Unknown)` via `Redacted.make(cause)`.

## Runtime and imports

Select the driver once in the owning package's `package.json` via conditional `#sqlite` (`bun` first, then `node`/`default` pointing to `@effect/sql-sqlite-node/SqliteClient`). Keep domain/repository code dependent only on `SqlClient.SqlClient` from `effect/sql`.

## Client lifetime and initialization

- Acquire one `SqlClient.SqlClient` per `Layer.effect` scope and reuse it across all queries (Effect SQLite drivers serialize one connection via a semaphore—never acquire per query). Keep short-lived clients only for backup verification and restore rehearsals.
- Run PRAGMAs **before** `Migrator.make` (foreign keys and journal mode cannot change inside a transaction):
  - `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, `PRAGMA synchronous = NORMAL` (or `FULL` for power-loss durability) are **per connection**.
  - `PRAGMA journal_mode = WAL` is persistent for file DBs; verify `wal` only for file-backed databases. Preserve supported memory modes, including `:memory:` and SQLite memory URIs.
- `Migrator.make` records migrations in `effect_sql_migrations`. Treat applied migrations as immutable; test schema upgrades against a DB with prior migrations already recorded, and assert startup/migration errors preserve the underlying driver diagnostic inside their redacted cause.

```ts
import { Effect } from "effect";
import { Migrator, SqlClient } from "effect/sql";

const migrations = Migrator.fromRecord({
  "0001_create_items": Effect.gen(function* createItems() {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, tags TEXT NOT NULL)`;
  }),
});

export const initializeSqlite = Effect.fn("Sqlite.initialize")(
  function* initializeSqlite() {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`PRAGMA busy_timeout = 5000`;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* sql`PRAGMA synchronous = NORMAL`;
    yield* Migrator.make({})({ loader: migrations });
  }
);
```

## Schema-backed JSON repository

Use `SqlSchema` (`findOne`, `findOneOption`, `findAll`, `void`) to encode requests and decode rows at runtime; store JSON columns as `TEXT` with `Schema.fromJsonString(...)`. Map SQL/schema failures to a redacted `Schema.TaggedError` at the boundary.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";
import { expect } from "vitest";

const ItemIdSchema = Schema.NonEmptyString.pipe(Schema.brand("ItemId"));

class ItemTags extends Schema.Class<
  ItemTags,
  { readonly brand: unique symbol }
>("app/ItemTags")({ labels: Schema.Array(Schema.NonEmptyString) }) {}

class Item extends Schema.Class<Item, { readonly brand: unique symbol }>(
  "app/Item"
)({
  id: ItemIdSchema,
  title: Schema.NonEmptyString,
  tags: Schema.fromJsonString(ItemTags),
}) {}

it.effect("encodes and decodes JSON TEXT columns through SqlSchema", () =>
  Effect.gen(function* checkSqliteJson() {
    const stored: {
      readonly id: string;
      readonly title: string;
      readonly tags: string;
    }[] = [];

    const findOne = SqlSchema.findOne({
      Request: Item,
      Result: Item,
      execute: (row) => {
        stored.push(row);

        return Effect.succeed([row]);
      },
    });

    const input = Item.make({
      id: ItemIdSchema.make("item-1"),
      title: "Notes",
      tags: ItemTags.make({ labels: ["wal", "backup"] }),
    });

    const decoded = yield* findOne(input);
    expect(stored[0]?.tags).toBe('{"labels":["wal","backup"]}');
    expect(decoded).toEqual(input);
  })
);
```

## Transactions and units of work

- Wrap dependent mutations in `sql.withTransaction(...)`; keep remote fetches outside the transaction. For concurrent WAL snapshot reads, use a separate read-only client layer.
- **File ownership:** reject nesting before staging. In `Effect.scoped`, register cleanup with `Effect.acquireRelease`. Keep connection waits interruptible. With a fresh `pending = yield* Ref.make(false)` per write, use `sql.withTransaction(lastInsert.pipe(Effect.onExit(exit => Ref.set(pending, Exit.isSuccess(exit)))))`. The finalizer marks a successful body before COMMIT, without masking acquisition. Delete only on known rollback or pre-handoff failure. `sql.afterCommit` cannot rule out a lost acknowledgement; retain uncertain files and reconcile by ID.
- Hold a connection in a sibling, interrupt a queued writer and **observe cleanup before releasing**. Check duplicate-ID rollback preserves the original bytes. Simulate COMMIT then failure with no callback and read every committed file.
- **Transaction-escape guard:** When exposing write handles inside a `UnitOfWork.transaction` callback, capture `const owner = yield* Effect.serviceOption(sql.transactionService)` on entry and verify `current.value === owner.value` + `SqlClient.activeTransactionConnection(current.value)` before every write so escaped closures cannot run under autocommit or another transaction.
- Test rollback on both failure and interruption (neither write survives), plus transaction-level (`COMMIT`) SQL failure mapping into your redacted store error.

## Backup and restore rehearsal

WAL databases hold uncommitted-to-main pages in `-wal`/`-shm` sidecars; never copy only the main file. Run `VACUUM INTO ${backupPath}` (outside any transaction) into a fresh private temp directory, then verify on a **fresh** `SqlClient` connection (open with `disableWAL: true` or normal read-write mode—opening a fresh non-WAL snapshot with `readonly: true` when no `-wal`/`-shm` exists can fail under SQLite drivers):

1. `PRAGMA integrity_check` returns exactly `"ok"` and `PRAGMA foreign_key_check` returns `0` rows. Test each failure separately: a readable DB with a CHECK violation (insert with `PRAGMA ignore_check_constraints = ON`, then verify on a fresh connection) and an orphan row. For **each** check, break only the snapshot after copying and leave the live database healthy. An unreadable file cannot prove either check ran.
2. Verify latest migration history and a representative read query.
3. Reclaim incomplete staging directories on failure. In tests, prove verification inspects the **backup file** (not the live DB) by diverging/corrupting only one of the two files after `VACUUM INTO`.

```ts
import { Effect, FileSystem, Path, Redacted, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

export class BackupFailed extends Schema.TaggedError<
  BackupFailed,
  { readonly brand: unique symbol }
>()("BackupFailed", {
  operation: Schema.Literals(["prepare", "vacuum", "verify"]),
  cause: Schema.Redacted(Schema.Unknown),
}) {}

export const backupSqlite = Effect.fn("Sqlite.backup")(function* backupSqlite(
  parent: string
) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const dir = yield* fs
    .makeTempDirectory({ directory: parent })
    .pipe(
      Effect.mapError((cause) =>
        BackupFailed.make({ operation: "prepare", cause: Redacted.make(cause) })
      )
    );

  const backupPath = path.join(dir, "snapshot.sqlite");
  yield* sql`VACUUM INTO ${backupPath}`.pipe(
    Effect.mapError((cause) =>
      BackupFailed.make({ operation: "vacuum", cause: Redacted.make(cause) })
    )
  );

  return backupPath;
});

export const verifySqlite = Effect.fn("Sqlite.verify")(
  function* verifySqlite() {
    const sql = yield* SqlClient.SqlClient;

    const integrity = SqlSchema.findOne({
      Request: Schema.Void,
      Result: Schema.Struct({ integrity_check: Schema.Literal("ok") }),
      execute: () => sql`PRAGMA integrity_check`,
    });

    const violations = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ table: Schema.String }),
      execute: () => sql`PRAGMA foreign_key_check`,
    });

    yield* integrity(undefined).pipe(
      Effect.mapError((cause) =>
        BackupFailed.make({ operation: "verify", cause: Redacted.make(cause) })
      )
    );

    yield* violations(undefined).pipe(
      Effect.mapError((cause) =>
        BackupFailed.make({ operation: "verify", cause: Redacted.make(cause) })
      ),
      Effect.filterOrFail(
        (rows) => rows.length === 0,
        (rows) =>
          BackupFailed.make({ operation: "verify", cause: Redacted.make(rows) })
      ),
      Effect.asVoid
    );
  }
);
```
