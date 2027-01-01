# SQLite

## Runtime and imports

Select `#sqlite` in the owning package's conditional imports (`bun` first, then `node`/`default`). Verify exports of `@effect/sql-sqlite-bun` and `@effect/sql-sqlite-node`. Repositories depend on `SqlClient.SqlClient` from `effect/sql`. Layer scope owns one serialized connection; reuse it across calls.

## Client lifetime and initialization

- A durable file must survive closing **all** clients. Reject ephemeral names such as `""`, `:memory:` and enabled memory URIs when persistence is promised. Preserve memory support for callers that request it explicitly.
- Set per-connection PRAGMAs **before** migration transactions. `synchronous = FULL` for power-loss durability. WAL persists; check the returned mode for files only. Map startup and PRAGMA failures with the original redacted driver cause.
- `Migrator.make` tracks `effect_sql_migrations`. Leave applied migrations immutable. Test against an existing database as well as a fresh one.

For a **file-only** API, reject SQLite URIs at ingress. Validate URI-enabled modes separately. This example requires WAL on disk.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { expect } from "vitest";

const migrations = Migrator.fromRecord({
  "0001_create_items": Effect.gen(function* createItems() {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, tags TEXT NOT NULL)`;
  }),
});

const requireWal = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Tuple([Schema.Literal("wal")])])
);

export const initializeFile = Effect.fn("Sqlite.initializeFile")(
  function* initializeFile() {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`PRAGMA busy_timeout = 5000`;
    yield* requireWal(yield* sql`PRAGMA journal_mode = WAL`.values);
    yield* sql`PRAGMA synchronous = FULL`;
    yield* Migrator.make({})({ loader: migrations });
  }
);

it.effect("rejects a connection that could not enable WAL on disk", () =>
  Effect.gen(function* checkMode() {
    expect(yield* requireWal([["wal"]])).toEqual([["wal"]]);
    expect(yield* Effect.flip(requireWal([["memory"]]))).toBeInstanceOf(
      Schema.SchemaError
    );
  })
);

const durable = Schema.is(
  Schema.NonEmptyString.check(Schema.isPattern(/^(?!:memory:$|file:)/iu))
);

it.effect("keeps ephemeral databases out of a filename-only store", () =>
  Effect.sync(() => {
    expect(durable("catalog.sqlite")).toBe(true);
    expect(durable("orders/memory.sqlite")).toBe(true);
    expect(durable("")).toBe(false);
    expect(durable(":memory:")).toBe(false);
    expect(durable("file:catalog?mode=memory")).toBe(false);
  })
);
```

## Schema-backed JSON repository

Use `SqlSchema.findOne`, `findOneOption`, `findAll` or `void` with `Schema.fromJsonString` for JSON columns ([typed bindings and malformed row test](./sql.md#encode-and-decode-json-rows)).

## Transactions and units of work

[Executable SQLite controls](../../../../packages/testing/test/storage.test.ts): check direct changes or an expected `RETURNING` row. Triggers can alter that row afterward. When persisting evidence, read it back **inside the transaction** and fail before COMMIT if any field is missing or differs. Corrupt one field with an `AFTER INSERT` trigger; verify rollback, then reuse the key. A `BEFORE INSERT` trigger with `RAISE(IGNORE)` can suppress a write silently. Interleave identical and conflicting retries under one key, witnessing the competing writer itself. Pause after materializing the first read, commit on another connection and require one whole snapshot followed by the new state.

- Use `sql.withTransaction(effect)` for atomic changes. Map failures around the **whole** transaction, including COMMIT. Keep remote work outside. Inspect statements via `Statement.CurrentTransformer` from `effect/sql`.
- Even one autocommitted INSERT can persist after an `AFTER INSERT` trigger raises `RAISE(FAIL, 'stop')`. Test this fault and interruption with a prior record present. Reopen, check the prior record and absence of the failed write, then retry. With raw `bun:sqlite`, `db.transaction(syncFn).immediate(...)` rolls back on throw; keep the callback synchronous.
- A callback-scoped write handle captures `yield* Effect.serviceOption(sql.transactionService)`. On every write require the same present owner by identity and `yield* SqlClient.activeTransactionConnection(current.value)`. Reject escape into autocommit, a closed transaction or another owner.
- Include the expected revision in the UPDATE. Constrain idempotency keys in the database. Retry stale snapshots by restarting the whole safe transaction. Read related totals and rows in a single transaction.
- Use two connections to one file. Hold `BEGIN IMMEDIATE` on A, send a real command to B and witness contention (busy response or retry) before releasing A. A synchronous busy wait can block the event loop; use a separate process or bounded busy timeout. Race duplicates and conflicting edits. For a snapshot, gate the second SELECT via `Statement.CurrentTransformer`. If `gate.observe(reader)` reports an early successful exit, verify a single query. Otherwise commit from B before releasing the second query. Check a whole snapshot and the next read.
- At the transport, hold a real competing write until the retry is observed. In a test server wrap the provided server with [`onSleep`](../../testing/references/effect-native-and-concurrency.md#behavior-probes) at the retry delay. To test consistent reads, commit between related queries. Test the public error path too. Install a failing trigger, send a valid write, assert the documented status and unchanged state. Remove the fault, retry the same command and reopen. Verify one effect and one receipt.

### File ownership

Reject nesting before staging. Register cleanup with `Effect.acquireRelease` in a per-write scope. Keep connection waits interruptible. A successful INSERT can still roll back if interrupted during its finalizer. Setting an ownership flag in the body, even inside `onExit`, is premature.

Track whether the transaction body started. Before it starts, cancellation can discard the private file without waiting on the busy connection. After entry, reconcile ambiguous outcomes **after the transaction releases its connection** using a fresh read of the committed row. Keep bytes only for the exact staged path and ID. On a failed ownership check retain uncertain bytes for recovery. A missing `sql.afterCommit` callback can mean a lost reply.

Hold the connection, interrupt a queued writer and verify cleanup before release. Interrupt between INSERT and COMMIT. Simulate COMMIT then an error without a callback. Reopen SQLite and check rows and file contents in both directions, including duplicate IDs.

## Backup and restore rehearsal

[Stage with VACUUM INTO and verify on a fresh client](./sqlite-backup.md). Test integrity and foreign keys independently.
