import { DatabaseSync } from "node:sqlite";

import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, Exit, Fiber, FileSystem, Result, Schedule } from "effect";
import { ChildProcess } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { commitFault, contendProcess, tailPair, whilePaused } from "#behavior";
import { resolveBun } from "#bun";
import { isolatedTestEnv, scopedTestDir } from "#env";

const competitor = `
import { Database } from "bun:sqlite";
const db = new Database("shared.sqlite");
db.exec("PRAGMA busy_timeout=0");
try {
  db.exec("INSERT INTO ledger VALUES (19)");
} catch (error) {
  if (error.errno !== 5 && error.code !== "SQLITE_BUSY") throw error;
  console.error("busy:second");
  for await (const line of console) {
    if (line !== "resume") throw Error("unexpected release");
    db.exec("INSERT INTO ledger VALUES (19)");
    break;
  }
}
db.close();
console.log("done");
`;

it.live(
  "releases a real writer only after a Bun process observes SQLITE_BUSY",
  () =>
    Effect.gen(function* crossProcess() {
      const cwd = yield* scopedTestDir();
      const env = yield* isolatedTestEnv(cwd);
      const bun = yield* resolveBun();

      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(`${cwd}/shared.sqlite`)),
        (connection) =>
          Effect.sync(() => {
            connection.close();
          })
      );

      db.exec("CREATE TABLE ledger (amount INTEGER)");

      const writer = Effect.acquireRelease(
        Effect.sync(() => {
          db.exec("BEGIN IMMEDIATE; INSERT INTO ledger VALUES (7)");
        }),
        () =>
          Effect.sync(() => {
            db.exec("COMMIT");
          })
      );

      const command = ChildProcess.make(bun, ["-e", competitor], {
        cwd,
        env,
        stdin: "pipe",
      });

      const result = yield* contendProcess(writer, command, "busy:second");
      expect(result.witnessed).toBe(true);
      expect(result.observations).toBe(1);
      expect(yield* result.exit).toEqual({
        code: 0,
        stdout: "done\n",
        stderr: ["busy:second"],
      });
      const serial = yield* contendProcess(Effect.void, command, "busy:second");
      expect(serial.witnessed).toBe(false);
      expect(yield* serial.exit).toEqual({
        code: 0,
        stdout: "done\n",
        stderr: [],
      });
      expect(
        db.prepare("SELECT amount FROM ledger ORDER BY rowid").all()
      ).toEqual([{ amount: 7 }, { amount: 19 }, { amount: 19 }]);
    }).pipe(Effect.provide(BunServices.layer))
);

it.effect("distinguishes stale publication even when both writes succeed", () =>
  Effect.gen(function* cache() {
    for (const guarded of [true, false]) {
      let cached = 1;

      const result = yield* whilePaused(
        (reply) =>
          Effect.gen(function* delayed() {
            yield* reply;

            if (!guarded || cached < 2) {
              cached = 2;
            }

            return 2;
          }),
        Effect.sync(() => {
          cached = 3;

          return cached;
        })
      );

      expect(result.paused).toBe(true);
      expect(result.observation).toBe(3);
      expect(yield* result.exit).toBe(2);
      expect(cached).toBe(guarded ? 3 : 2);
    }
  })
);

it.effect(
  "fails closed if the peer disconnects during the last output write",
  () =>
    Effect.gen(function* blockedOutput() {
      for (const guarded of [true, false]) {
        let open = true;
        const events: string[] = [];

        const result = yield* whilePaused(
          (output) =>
            Effect.gen(function* follow() {
              yield* output;
              events.push("printed");

              if (guarded && !open) {
                return yield* Effect.fail("Closed");
              }

              events.push("ack");
            }),
          Effect.sync(() => {
            open = false;
            events.push("closed");
          })
        );

        expect(Exit.isFailure(result.exit)).toBe(guarded);
        expect(events).toEqual(
          guarded ? ["closed", "printed"] : ["closed", "printed", "ack"]
        );
      }

      const early = yield* whilePaused(
        () => Effect.succeed("early"),
        Effect.fail("unreachable")
      );

      expect(early.paused).toBe(false);
      expect(yield* early.exit).toBe("early");
    })
);

it.effect("clears only the draft field after refreshing a different list", () =>
  Effect.gen(function* clearField() {
    for (const guarded of [true, false]) {
      let saved = { draft: "pending", rows: ["local"] };

      const refresh = yield* whilePaused(
        (wait) => Effect.as(wait, ["remote"]),
        Effect.sync(() => saved)
      );

      const rows = yield* refresh.exit;
      saved = { draft: "", rows: guarded ? saved.rows : rows };
      const reopened = structuredClone(saved);
      expect(reopened).toEqual({
        draft: "",
        rows: guarded ? ["local"] : ["remote"],
      });
    }
  })
);

it.effect("a cap on delay alone never hands off pending releases", () =>
  Effect.gen(function* compensation() {
    for (const bounded of [true, false]) {
      const pending: string[] = [];
      let attempts = 0;

      const schedule = Schedule.min([
        Schedule.exponential("10 millis"),
        Schedule.spaced("20 millis"),
      ]);

      const release = Effect.suspend(() => {
        attempts += 1;

        return Effect.fail("Unavailable");
      });

      const rollback = release.pipe(
        Effect.retry(bounded ? { schedule, times: 2 } : { schedule }),
        Effect.catch(() =>
          Effect.sync(() => {
            pending.push("last", "first");
          })
        )
      );

      const worker = yield* Effect.forkChild(rollback, {
        startImmediately: true,
      });

      yield* TestClock.adjust("50 millis");
      expect(attempts).toBe(bounded ? 3 : 4);
      expect(pending).toEqual(bounded ? ["last", "first"] : []);
      yield* Fiber.interrupt(worker);
    }
  })
);

it.live("checks file ownership after SQLite rollback and reopen", () =>
  Effect.gen(function* rollback() {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* scopedTestDir();

    const open = Effect.acquireRelease(
      Effect.sync(() => new DatabaseSync(`${root}/ledger.sqlite`)),
      (connection) =>
        Effect.sync(() => {
          connection.close();
        })
    );

    const read = open.pipe(
      Effect.map((db) => db.prepare("SELECT id FROM ledger").all()),
      Effect.scoped
    );

    for (const early of [false, true]) {
      const path = `${root}/${String(early)}.txt`;
      yield* fs.writeFileString(path, "private");

      const result = yield* Effect.gen(function* session() {
        const db = yield* open;
        db.exec("CREATE TABLE IF NOT EXISTS ledger (id TEXT)");

        return yield* whilePaused(
          (pause) =>
            Effect.gen(function* insert() {
              db.exec("BEGIN; INSERT INTO ledger VALUES ('private')");
              yield* pause;

              return yield* Effect.interrupt;
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  db.exec("ROLLBACK");
                })
              )
            ),
          Effect.sync(() => db.prepare("SELECT id FROM ledger").all())
        );
      }).pipe(Effect.scoped);

      expect(result.observation).toEqual([{ id: "private" }]);
      expect(Exit.hasInterrupts(result.exit)).toBe(true);
      const durable = yield* read;
      const owner = early ? result.observation : durable;

      if (owner?.length === 0) {
        yield* fs.remove(path);
      }

      expect(durable).toEqual([]);
      expect(yield* fs.exists(path)).toBe(early);
    }
  }).pipe(Effect.provide(BunServices.layer))
);

it.effect("cancels the parked worker when the competing action fails", () =>
  Effect.gen(function* cancelled() {
    const events: string[] = [];

    const outcome = yield* Effect.result(
      whilePaused(
        (pause) =>
          pause.pipe(
            Effect.andThen(
              Effect.sync(() => {
                events.push("published");
              })
            ),
            Effect.ensuring(
              Effect.sync(() => {
                events.push("closed");
              })
            )
          ),
        Effect.fail("failed")
      )
    );

    expect(outcome).toEqual(Result.fail("failed"));
    expect(events).toEqual(["closed"]);
  })
);

it.live(
  "detects rollback that covers a partial write but misses failed sync",
  () =>
    Effect.gen(function* failedSync() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* scopedTestDir();
      const file = `${root}/journal`;

      for (const guarded of [true, false]) {
        yield* fs.writeFileString(file, "prior\n");
        const flush = yield* commitFault("beforeCommit", Effect.fail("sync"));

        const append = Effect.gen(function* append() {
          const handle = yield* fs.open(file, { flag: "a" });
          yield* handle.writeAll(new TextEncoder().encode("next\n"));
          yield* flush.wrap(handle.sync);
        }).pipe(Effect.scoped);

        expect(yield* Effect.result(append)).toEqual(Result.fail("sync"));
        expect(yield* fs.readFileString(file)).toBe("prior\nnext\n");

        if (guarded) {
          yield* fs.truncate(file, 6);
        }

        expect(yield* fs.readFileString(file)).toBe(
          guarded ? "prior\n" : "prior\nnext\n"
        );
        expect(yield* Effect.result(append)).toEqual(Result.succeed(undefined));
        expect(yield* fs.readFileString(file)).toBe(
          guarded ? "prior\nnext\n" : "prior\nnext\nnext\n"
        );
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it("exposes first-chunk-only comparisons with equal-length UTF-8 inputs", () => {
  const { left, right } = tailPair(65_536, "é\n", "a\n", "b\n");

  const length = 65_536;

  const prefix = (value: string) =>
    new TextEncoder().encode(value).slice(0, length);

  expect(Buffer.compare(prefix(left), prefix(right))).toBe(0);
  expect(left).not.toBe(right);
  expect(() => tailPair(16, "", "a", "b")).toThrow(RangeError);
  expect(() => tailPair(16, "a", "é", "a")).toThrow(RangeError);
});
