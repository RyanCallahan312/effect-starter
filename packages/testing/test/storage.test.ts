import { DatabaseSync } from "node:sqlite";

import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Schedule, Effect, Layer, Predicate, Result, Schema } from "effect";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  Rpc,
  RpcClient,
  RpcGroup,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";
import { expect } from "vitest";

import { contend, contendWrite, whilePaused } from "#behavior";
import { resolveBun } from "#bun";
import { isolatedTestEnv, makeTestDir, scopedTestDir } from "#env";
import { onSleep } from "#sync";

const connect = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(path)),
    (db) =>
      Effect.sync(() => {
        db.close();
      })
  );

class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()("Unavailable", {}) {}

const api = RpcGroup.make(
  Rpc.make("Reserve", {
    payload: { seat: Schema.String },
    success: Schema.String,
    error: Unavailable,
  })
);

it.live(
  "a suppressed INSERT becomes a declared RPC failure and leaves the seat free",
  () =>
    Effect.gen(function* reserve() {
      const path = `${makeTestDir()}/seats.sqlite`;
      const db = yield* connect(path);
      db.exec(`CREATE TABLE reserved (seat TEXT PRIMARY KEY);
      CREATE TRIGGER refuse BEFORE INSERT ON reserved BEGIN SELECT RAISE(IGNORE); END`);
      const insert = db.prepare("INSERT INTO reserved VALUES (?)");

      const handlers = api.toLayer({
        Reserve: ({ seat }) =>
          Effect.try({
            try: () => insert.run(seat),
            catch: () => Unavailable.make(),
          }).pipe(
            Effect.flatMap(({ changes }) =>
              changes === 1 ? Effect.succeed(seat) : Unavailable.make()
            )
          ),
      });

      const serve = yield* RpcServer.toHttpEffect(api).pipe(
        Effect.provide(Layer.merge(handlers, RpcSerialization.layerJson))
      );

      const transport = HttpClient.make((request) =>
        Effect.gen(function* send() {
          const wire = yield* HttpClientRequest.toWeb(request).pipe(
            Effect.orDie
          );

          const reply = yield* serve.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(wire)
            ),
            Effect.scoped
          );

          return HttpClientResponse.fromWeb(
            request,
            HttpServerResponse.toWeb(reply)
          );
        })
      );

      const protocol = RpcClient.layerProtocolHttp({
        url: "http://localhost/rpc",
      }).pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, transport))
      );

      const client = yield* RpcClient.make(api).pipe(Effect.provide(protocol));

      const rows = Effect.scoped(
        connect(path).pipe(
          Effect.map((reader) =>
            reader.prepare("SELECT seat FROM reserved").all()
          )
        )
      );

      const request = { seat: "B7" };
      expect(yield* Effect.result(client.Reserve(request))).toEqual(
        Result.fail(Unavailable.make())
      );
      expect(yield* rows).toEqual([]);
      db.exec("DROP TRIGGER refuse");
      expect(yield* Effect.result(client.Reserve(request))).toEqual(
        Result.succeed("B7")
      );
      expect(yield* rows).toEqual([request]);
    })
);

class Busy extends Schema.TaggedError<
  Busy,
  { readonly brand: unique symbol }
>()("Busy", {}) {}

it.live(
  "only the losing writer witnesses the lock, then the winner owns its receipt",
  () =>
    Effect.gen(function* receipt() {
      const path = `${makeTestDir()}/receipts.sqlite`;
      const owner = yield* connect(path);
      const other = yield* connect(path);
      owner.exec("CREATE TABLE receipts (id TEXT PRIMARY KEY, value TEXT)");
      other.exec("PRAGMA busy_timeout=0");

      const holder = Effect.acquireRelease(
        Effect.sync(() => {
          owner.exec(
            "BEGIN IMMEDIATE; INSERT INTO receipts VALUES ('x','red')"
          );
        }),
        () =>
          Effect.sync(() => {
            owner.exec("COMMIT");
          })
      );

      const write = (value: string) =>
        Effect.try({
          try: () => {
            const result = other
              .prepare("INSERT OR IGNORE INTO receipts VALUES ('x',?)")
              .run(value);

            if (result.changes === 1) {
              return "created";
            }

            const saved = other
              .prepare("SELECT value FROM receipts WHERE id='x'")
              .get();

            return saved?.["value"] === value ? "replayed" : "conflict";
          },
          catch: (error) =>
            Predicate.hasProperty(error, "errcode") && error.errcode === 5
              ? Busy.make()
              : Unavailable.make(),
        });

      const isBusy = Schema.is(Busy);
      const attempt = yield* contendWrite(holder, write("blue"), isBusy);
      expect(attempt.witnessed).toBe(true);
      expect(yield* Effect.result(attempt.exit)).toEqual(
        Result.fail(Busy.make())
      );
      expect(yield* Effect.result(write("red"))).toEqual(
        Result.succeed("replayed")
      );
      const serial = yield* contendWrite(Effect.void, write("blue"), isBusy);
      expect(serial.witnessed).toBe(false);
      expect(yield* Effect.result(serial.exit)).toEqual(
        Result.succeed("conflict")
      );

      const unrelated = yield* contendWrite(
        Effect.void,
        Effect.fail(Unavailable.make()),
        isBusy
      );

      expect(unrelated.witnessed).toBe(false);
      expect(yield* Effect.result(unrelated.exit)).toEqual(
        Result.fail(Unavailable.make())
      );
      expect(owner.prepare("SELECT * FROM receipts").all()).toEqual([
        { id: "x", value: "red" },
      ]);
    })
);

it.live(
  "commits after the first materialized read and detects mixed snapshots",
  () =>
    Effect.gen(function* snapshot() {
      const path = `${makeTestDir()}/snapshot.sqlite`;
      const reader = yield* connect(path);
      const writer = yield* connect(path);
      writer.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE stock(n INTEGER, version INTEGER)"
      );
      const stock = () => reader.prepare("SELECT n FROM stock").get()?.["n"];

      const version = () =>
        reader.prepare("SELECT version FROM stock").get()?.["version"];

      writer.exec("INSERT INTO stock VALUES (9,1)");

      for (const atomic of [true, false]) {
        writer.exec("UPDATE stock SET n=9, version=1");

        const result = yield* whilePaused(
          (pause) =>
            Effect.gen(function* read() {
              if (atomic) {
                yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    reader.exec("BEGIN");
                  }),
                  () =>
                    Effect.sync(() => {
                      reader.exec("ROLLBACK");
                    })
                );
              }

              const remaining = stock();
              yield* pause;

              return [remaining, version()];
            }),
          Effect.sync(() => {
            writer.exec("UPDATE stock SET n=6, version=2");
          })
        );

        expect(result.paused).toBe(true);
        expect(yield* result.exit).toEqual(atomic ? [9, 1] : [9, 2]);
        expect([stock(), version()]).toEqual([6, 2]);
      }
    })
);

it.live(
  "witnesses a one-shot Bun writer through its own busy exit before a separate retry",
  () =>
    Effect.gen(function* childWriter() {
      const cwd = yield* scopedTestDir();
      const env = yield* isolatedTestEnv(cwd);
      const bun = yield* resolveBun();
      const db = yield* connect(`${cwd}/shared.sqlite`);
      db.exec("CREATE TABLE jobs (job TEXT PRIMARY KEY)");

      const holder = Effect.acquireRelease(
        Effect.sync(() => {
          db.exec("BEGIN IMMEDIATE; INSERT INTO jobs VALUES ('one')");
        }),
        () =>
          Effect.sync(() => {
            db.exec("COMMIT");
          })
      );

      const driver = `
      import { Database } from "bun:sqlite";
      using db = new Database("shared.sqlite");
      db.exec("PRAGMA busy_timeout=0");
      try {
        db.exec("INSERT INTO jobs VALUES ('two')");
      } catch (error) {
        if (error.code !== "SQLITE_BUSY") throw error;
        process.exitCode = 75;
      }
    `;

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = ChildProcess.make(bun, ["-e", driver], { cwd, env });

      const write = spawner.exitCode(command).pipe(
        Effect.filterOrFail(
          (code) => code !== 75,
          () => Busy.make()
        )
      );

      const result = yield* contendWrite(holder, write, Schema.is(Busy));
      expect(result.witnessed).toBe(true);
      expect(yield* Effect.result(result.exit)).toEqual(
        Result.fail(Busy.make())
      );
      expect(yield* Effect.result(write)).toEqual(Result.succeed(0));
      expect(db.prepare("SELECT job FROM jobs ORDER BY job").all()).toEqual([
        { job: "one" },
        { job: "two" },
      ]);
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
  "signals the competing writer's retry delay before the holder commits",
  () =>
    Effect.gen(function* busyRetry() {
      const path = `${makeTestDir()}/retry.sqlite`;
      const owner = yield* connect(path);
      const rival = yield* connect(path);
      owner.exec("CREATE TABLE bookings(id TEXT PRIMARY KEY)");
      rival.exec("PRAGMA busy_timeout=0");

      const lock = Effect.acquireRelease(
        Effect.sync(() => {
          owner.exec("BEGIN IMMEDIATE; INSERT INTO bookings VALUES ('A')");
        }),
        () =>
          Effect.sync(() => {
            owner.exec("COMMIT");
          })
      );

      let attempts = 0;

      const insert = Effect.try({
        try: () => {
          attempts += 1;

          return rival
            .prepare("INSERT OR IGNORE INTO bookings VALUES ('A')")
            .run().changes;
        },
        catch: (cause) =>
          Predicate.hasProperty(cause, "errcode") && cause.errcode === 5
            ? Busy.make()
            : Unavailable.make(),
      });

      const attempt = yield* contend(lock, (blocked) =>
        Effect.sleep("1 millis").pipe(
          Effect.andThen(
            insert.pipe(
              Effect.retry({
                while: Schema.is(Busy),
                times: 1,
                schedule: Schedule.spaced("2 millis"),
              })
            )
          ),
          onSleep("2 millis", blocked)
        )
      );

      expect(attempt.witnessed).toBe(true);
      expect(attempt.observations).toBe(1);
      expect(attempts).toBe(2);
      expect(yield* Effect.result(attempt.exit)).toEqual(Result.succeed(0));
      expect(rival.prepare("SELECT * FROM bookings").all()).toEqual([
        { id: "A" },
      ]);
    })
);

it.live(
  "a damaged receipt rolls back before reporting failure and permits reuse",
  () =>
    Effect.gen(function* readback() {
      const path = `${makeTestDir()}/readback.sqlite`;
      const db = yield* connect(path);
      const reader = yield* connect(path);
      db.exec(`CREATE TABLE receipts(id TEXT PRIMARY KEY, content TEXT);
      CREATE TRIGGER damage AFTER INSERT ON receipts BEGIN
        UPDATE receipts SET content='wrong' WHERE id=NEW.id;
      END`);

      const save = Effect.try({
        try: () => {
          db.exec("BEGIN IMMEDIATE");

          try {
            db.exec("INSERT INTO receipts VALUES ('key','expected')");

            const row = db
              .prepare("SELECT content FROM receipts WHERE id='key'")
              .get();

            if (row?.["content"] !== "expected") {
              throw new Error("Receipt mismatch");
            }

            db.exec("COMMIT");

            return row["content"];
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        },
        catch: () => Unavailable.make(),
      });

      const rows = reader.prepare("SELECT * FROM receipts");
      expect(yield* Effect.result(save)).toEqual(
        Result.fail(Unavailable.make())
      );
      expect(rows.all()).toEqual([]);
      db.exec("DROP TRIGGER damage");
      expect(yield* Effect.result(save)).toEqual(Result.succeed("expected"));
      expect(rows.all()).toEqual([{ id: "key", content: "expected" }]);
    })
);
