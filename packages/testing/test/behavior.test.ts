import { DatabaseSync } from "node:sqlite";

import { it } from "@effect/vitest";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Queue,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import {
  cancellationProbe,
  commitFault,
  contend,
  observeRecovery,
} from "#behavior";
import { makeTestDir } from "#env";

const connect = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(path)),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  );

class Busy extends Schema.TaggedError<
  Busy,
  { readonly brand: unique symbol }
>()("Busy", {}) {}

class UnexpectedSqliteError extends Schema.TaggedError<
  UnexpectedSqliteError,
  { readonly brand: unique symbol }
>()("UnexpectedSqliteError", { message: Schema.String }) {}

class AckLost extends Schema.TaggedError<
  AckLost,
  { readonly brand: unique symbol }
>()("AckLost", {}) {}

const contention = Effect.fnUntraced(function* contention() {
  const path = `${makeTestDir()}/lock.sqlite`;
  const owner = yield* connect(path);
  const contender = yield* connect(path);
  owner.exec("CREATE TABLE ledger (amount INTEGER)");
  contender.exec("PRAGMA busy_timeout = 0");

  const writer = Effect.acquireRelease(
    Effect.sync(() => {
      owner.exec("BEGIN IMMEDIATE; INSERT INTO ledger VALUES (7)");
    }),
    () =>
      Effect.sync(() => {
        owner.exec("COMMIT");
      })
  );

  const attempts: number[] = [];

  const write = Effect.try({
    try: () => {
      attempts.push(owner.isTransaction ? 1 : 0);
      contender.exec("INSERT INTO ledger VALUES (19)");

      return 19;
    },
    catch: (cause) =>
      Predicate.hasProperty(cause, "errcode") && cause.errcode === 5
        ? Busy.make()
        : UnexpectedSqliteError.make({ message: String(cause) }),
  });

  const compete = (times: number) => (blocked: Effect.Effect<void>) =>
    write.pipe(
      Effect.tapErrorTag("Busy", () => blocked),
      Effect.retry({ times })
    );

  const rows = () =>
    owner.prepare("SELECT amount FROM ledger ORDER BY rowid").all();

  return { owner, writer, attempts, compete, rows };
});

it.live(
  "holds BEGIN IMMEDIATE through two SQLITE_BUSY errors to distinguish one retry from two",
  () =>
    Effect.gen(function* retries() {
      const { owner, writer, attempts, compete, rows } = yield* contention();
      const early = yield* contend(writer, compete(0), { parkOn: 2 });
      expect(early.witnessed).toBe(false);
      expect(early.observations).toBe(1);
      expect(Exit.findErrorOption(early.exit)).toEqual(
        Option.some(Busy.make())
      );
      expect(owner.isTransaction).toBe(false);
      expect(attempts).toEqual([1]);
      expect(rows()).toEqual([{ amount: 7 }]);

      const failed = yield* contend(writer, compete(1), { parkOn: 2 });
      expect(failed.witnessed).toBe(true);
      expect(failed.observations).toBe(2);
      expect(Exit.findErrorOption(failed.exit)).toEqual(
        Option.some(Busy.make())
      );
      expect(attempts).toEqual([1, 1, 1]);
      expect(rows()).toEqual([{ amount: 7 }, { amount: 7 }]);

      const success = yield* contend(writer, compete(2), { parkOn: 2 });
      expect(success.witnessed).toBe(true);
      expect(success.observations).toBe(2);
      expect(success.exit).toEqual(Exit.succeed(19));
      expect(attempts).toEqual([1, 1, 1, 1, 1, 0]);
      expect(rows()).toEqual([
        { amount: 7 },
        { amount: 7 },
        { amount: 7 },
        { amount: 19 },
      ]);
      expect(owner.isTransaction).toBe(false);
    })
);

it.effect(
  "rejects invalid observation targets before acquiring the writer",
  () =>
    Effect.gen(function* invalidTargets() {
      let acquired = false;

      const writer = Effect.sync(() => {
        acquired = true;
      });

      for (const parkOn of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        const exit = yield* Effect.exit(
          contend(writer, () => Effect.void, { parkOn })
        );

        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      }

      expect(acquired).toBe(false);
    })
);

it.live("parks on the first busy error by default", () =>
  Effect.gen(function* defaults() {
    const { owner, writer, attempts, compete, rows } = yield* contention();
    const failed = yield* contend(writer, compete(0));
    expect(failed.observations).toBe(1);
    expect(failed.witnessed).toBe(true);
    expect(Exit.findErrorOption(failed.exit)).toEqual(Option.some(Busy.make()));
    expect(attempts).toEqual([1]);

    const success = yield* contend(writer, compete(1));
    expect(success.observations).toBe(1);
    expect(success.witnessed).toBe(true);
    expect(success.exit).toEqual(Exit.succeed(19));
    expect(attempts).toEqual([1, 1, 0]);
    expect(rows()).toEqual([{ amount: 7 }, { amount: 7 }, { amount: 19 }]);
    const early = yield* contend(writer, () => Effect.fail(Busy.make()));
    expect(early.observations).toBe(0);
    expect(early.witnessed).toBe(false);
    expect(owner.isTransaction).toBe(false);
  })
);

it.effect(
  "preserves typed failure, defect and interruption at the commit boundary",
  () =>
    Effect.gen(function* faults() {
      const values: number[] = [];
      const commit = Effect.sync(() => values.push(17));

      const before = yield* commitFault(
        "beforeCommit",
        Effect.fail(AckLost.make())
      );

      const typed: Effect.Effect<number, AckLost> = before.wrap(commit);
      expect(yield* Effect.result(typed)).toEqual(Result.fail(AckLost.make()));
      expect(values).toEqual([]);
      expect(yield* before.snapshot).toEqual({
        attempts: 1,
        committed: 0,
        injected: true,
      });
      expect(yield* Effect.result(typed)).toEqual(Result.succeed(1));
      const after = yield* commitFault("afterCommit", Effect.interrupt);
      expect(
        yield* Effect.result(after.wrap(Effect.fail(Busy.make())))
      ).toEqual(Result.fail(Busy.make()));
      expect(yield* after.snapshot).toEqual({
        attempts: 1,
        committed: 0,
        injected: false,
      });
      const exit = yield* Effect.exit(after.wrap(commit));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true
      );
      expect(values).toEqual([17, 17]);
      expect(yield* after.wrap(commit)).toBe(3);
      const mixed = Cause.combine(Cause.fail(Busy.make()), Cause.die("broken"));

      const broken = yield* commitFault(
        "beforeCommit",
        Effect.failCause(mixed)
      );

      expect(yield* Effect.exit(broken.wrap(commit))).toEqual(
        Exit.failCause(mixed)
      );
      expect(values).toHaveLength(3);
    })
);

const queued = Effect.fnUntraced(function* queued(honorCancellation: boolean) {
  const probe = yield* cancellationProbe<string>();

  const jobs = yield* Queue.unbounded<{
    id: string;
    done: Deferred.Deferred<string>;
  }>();

  const finished = yield* Queue.unbounded<string>();
  const cancelled = new Set<string>();

  const request = Effect.fnUntraced(function* request(id: string) {
    const done = yield* Deferred.make<string>();

    return yield* Effect.gen(function* enqueue() {
      yield* Queue.offer(jobs, { id, done });
      yield* probe.admit(id);

      return yield* Deferred.await(done);
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          cancelled.add(id);
        })
      )
    );
  });

  const execute = Effect.gen(function* execute() {
    const { id, done } = yield* Queue.take(jobs);
    yield* probe.beforeExecution;

    if (!honorCancellation || !cancelled.has(id)) {
      yield* probe.transmit(id);
      yield* Deferred.succeed(done, `sent:${id}`);
    }

    yield* Queue.offer(finished, id);
  });

  yield* Effect.forkScoped(Effect.forever(execute));

  return yield* probe.cancel(
    request("drop"),
    Queue.take(finished),
    request("keep")
  );
}, Effect.scoped);

it.effect(
  "observes the executor after cancellation and drains a subsequent request",
  () =>
    Effect.gen(function* cancellation() {
      const good = yield* queued(true);
      expect(good.value).toBe("drop");
      expect(Exit.hasInterrupts(good.exit)).toBe(true);
      expect(good.drained).toBe("drop");
      expect(good.afterDrain).toEqual([]);
      expect(good.result).toBe("sent:keep");
      expect(good.afterProgress).toEqual(["keep"]);
      const broken = yield* queued(false);
      expect(Exit.hasInterrupts(broken.exit)).toBe(true);
      expect(broken.afterDrain).toEqual(["drop"]);
      expect(broken.afterProgress).toEqual(["drop", "keep"]);
    })
);

it.effect("cancels a parked executor when the probe scope closes", () =>
  Effect.gen(function* cleanup() {
    const scope = yield* Effect.scope;

    const worker = yield* Effect.gen(function* park() {
      const probe = yield* cancellationProbe<number>();

      return yield* Effect.forkIn(probe.beforeExecution, scope, {
        startImmediately: true,
      });
    }).pipe(Effect.scoped);

    expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true);
  })
);

const recovery = Effect.fnUntraced(function* recovery(
  mode: "deduplicate" | "delete" | "repeat"
) {
  const path = `${makeTestDir()}/store.sqlite`;
  const open = connect(path);
  yield* open.pipe(
    Effect.tap((db) =>
      Effect.sync(() => {
        db.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, amount INTEGER);
    CREATE TABLE history (kind TEXT, id TEXT, amount INTEGER);
    CREATE TRIGGER record AFTER INSERT ON items BEGIN
      INSERT INTO history VALUES ('write', new.id, new.amount);
    END;
    INSERT INTO items VALUES ('a', 7);
  `);
      })
    ),
    Effect.scoped
  );
  const lost = yield* commitFault("afterCommit", Effect.fail(AckLost.make()));

  const command = (db: DatabaseSync) =>
    lost
      .wrap(
        Effect.sync(() => {
          const insert = mode === "repeat" ? "REPLACE" : "IGNORE";

          const { changes } = db
            .prepare(`INSERT OR ${insert} INTO items VALUES ('b', 19)`)
            .run();

          if (changes === 1) {
            db.exec("INSERT INTO history VALUES ('deliver','b',19)");
          }

          return "b";
        })
      )
      .pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (mode === "delete") {
              db.exec("DELETE FROM items WHERE id='b'");
            }
          })
        )
      );

  return yield* observeRecovery(
    open,
    command,
    (db) =>
      Effect.sync(() => ({
        state: db.prepare("SELECT * FROM items ORDER BY id").all(),
        events: db.prepare("SELECT * FROM history ORDER BY rowid").all(),
      })),
    (row) => `${String(row["kind"])}:${String(row["id"])}`
  );
});

it.live(
  "keeps committed payload after acknowledgement loss through retry, reopen and replay",
  () =>
    Effect.gen(function* persistence() {
      const good = yield* recovery("deduplicate");
      const a = { id: "a", amount: 7 };
      const b = { id: "b", amount: 19 };

      const events = [
        { kind: "write", ...a },
        { kind: "write", ...b },
        { kind: "deliver", ...b },
      ];

      expect(good.initial.state).toEqual([a]);
      expect(good.first.result).toEqual(Result.fail(AckLost.make()));
      expect(good.first.snapshot).toEqual({
        state: [a, b],
        events,
        duplicates: [],
      });
      expect(good.retry.result).toEqual(Result.succeed("b"));
      expect(good.retry.snapshot).toEqual(good.first.snapshot);
      expect(good.reopened).toEqual(good.first.snapshot);
      expect(good.replay).toEqual(good.retry);
      const deleted = yield* recovery("delete");
      expect(deleted.first.snapshot.state).toEqual([a]);
      expect(deleted.reopened.state).toEqual([a, b]);
      expect(deleted.retry.snapshot.duplicates).toEqual(events.slice(1));
      const duplicate = yield* recovery("repeat");
      expect(duplicate.replay.snapshot.state).toEqual(
        good.replay.snapshot.state
      );
      expect(duplicate.retry.snapshot.duplicates).toEqual(events.slice(1));
      expect(duplicate.reopened).toEqual(duplicate.retry.snapshot);
      expect(duplicate.replay.snapshot.duplicates).toEqual([
        ...events.slice(1),
        ...events.slice(1),
      ]);
    })
);

it.effect(
  "detaches mutable observations and closes each store before the next open",
  () =>
    Effect.gen(function* mutableHistory() {
      const order: string[] = [];
      const state = { balance: 0 };
      const events: { id: string; amount: number }[] = [];

      const open = Effect.acquireRelease(
        Effect.sync(() => {
          order.push("open");

          return { state, events };
        }),
        () =>
          Effect.sync(() => {
            order.push("close");
          })
      );

      const history = yield* observeRecovery(
        open,
        (store) =>
          Effect.sync(() => {
            const amount = store.events.length === 0 ? 7 : 19;
            store.state.balance += amount;
            store.events.push({ id: "entry", amount });
          }),
        (store) => Effect.succeed(store),
        (event) => event.id
      );

      expect(order).toEqual(["open", "close", "open", "close"]);
      expect(history.initial.state.balance).toBe(0);
      expect(history.first.snapshot.state.balance).toBe(7);
      expect(history.retry.snapshot.state.balance).toBe(26);
      expect(history.reopened.events).toEqual([
        { id: "entry", amount: 7 },
        { id: "entry", amount: 19 },
      ]);
      expect(history.replay.snapshot.state.balance).toBe(45);
      expect(history.retry.snapshot.duplicates).toEqual([
        { id: "entry", amount: 19 },
      ]);
    })
);

it.effect(
  "interrupting a contention scenario closes both the lock and the stalled competitor",
  () =>
    Effect.gen(function* closeContention() {
      const started = yield* Deferred.make<true>();
      const closed: string[] = [];

      const writer = Effect.acquireRelease(Effect.void, () =>
        Effect.sync(() => closed.push("writer"))
      );

      const work = contend(writer, () =>
        Effect.andThen(Deferred.succeed(started, true), Effect.never).pipe(
          Effect.ensuring(Effect.sync(() => closed.push("competitor")))
        )
      );

      const scenario = yield* Effect.forkChild(work);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(scenario);
      expect(closed.toSorted()).toEqual(["competitor", "writer"]);
    })
);
