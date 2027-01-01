import { devNull } from "node:os";

import { it } from "@effect/vitest";
import {
  Arbitrary,
  ByteSize,
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Logger,
  Option,
  Predicate,
  Redacted,
  Ref,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";

import { withNonEnumerableSecret } from "#adversarial";
import { isolatedTestEnv, sanitizeAmbientCloudEnv, scopedTestDir } from "#env";
import { createLogCapture, scopedLogCapture } from "#logs";
import { memoryFileSystemLayer } from "#memory-fs";
import { checkCommands, checkProperty } from "#schema-coverage";
import { checkpoints, HarnessWatchdogError, sleepWitness } from "#sync";

class Increment extends Schema.TaggedClass<
  Increment,
  { readonly brand: unique symbol }
>()("Increment", {
  delta: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 })),
}) {}

class Reset extends Schema.TaggedClass<
  Reset,
  { readonly brand: unique symbol }
>()("Reset", {}) {}

const CounterCommand = Schema.Union([Increment, Reset]).pipe(
  Schema.toTaggedUnion("_tag")
);

describe("test support harness", () => {
  const windowsEnv = {
    Path: "C:\\bin",
    SystemRoot: "C:\\Windows",
    windir: "C:\\Windows",
  };

  it.effect(
    "scopedTestDir removes its contents when its own scope closes",
    () =>
      Effect.gen(function* verifyScopedDirectory() {
        const fs = yield* FileSystem.FileSystem;

        const dir = yield* Effect.gen(function* populateDirectory() {
          const root = yield* scopedTestDir();
          yield* fs.writeFileString(`${root}/nested.txt`, "inside");
          expect(yield* fs.exists(root)).toBe(true);

          return root;
        }).pipe(Effect.scoped);

        expect(yield* fs.exists(dir)).toBe(false);
        expect(yield* fs.exists(`${dir}/nested.txt`)).toBe(false);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect("keeps temporary files scoped and copies bytes independently", () =>
    Effect.gen(function* verifyBytes() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scopedTestDir();

      const file = yield* Effect.gen(function* populateFile() {
        const temp = yield* fs.makeTempFileScoped({
          directory: dir,
          suffix: ".bin",
        });

        const data = new Uint8Array([0, 254, 255]);
        yield* fs.writeFile(temp, data);
        data.fill(1);
        const bytes = yield* fs.readFile(temp);
        expect([...bytes]).toEqual([0, 254, 255]);
        bytes.fill(2);
        yield* fs.copyFile(temp, `${dir}/copy`);
        yield* fs.writeFileString(temp, "changed");
        expect((yield* fs.stat(`${dir}/copy`)).size).toEqual(ByteSize.bytes(3));

        return temp;
      }).pipe(Effect.scoped);

      expect(yield* fs.exists(file)).toBe(false);
      expect([...(yield* fs.readFile(`${dir}/copy`))]).toEqual([0, 254, 255]);
    }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "normalizes UTF-8 file paths and honors append and exclusive writes",
    () =>
      Effect.gen(function* verifyWrites() {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory("/tree");
        yield* fs.writeFileString("\\tree\\note", "Résumé", { flag: "ax" });
        yield* fs.writeFileString("/tree/note", " ✓", { flag: "a" });

        for (const flag of ["wx", "ax"] as const) {
          const duplicate = yield* Effect.result(
            fs.writeFileString("/tree/note", "lost", { flag })
          );

          expect(
            Result.isFailure(duplicate) &&
              Predicate.isTagged(duplicate.failure.reason, "AlreadyExists")
          ).toBe(true);
        }

        expect(yield* fs.readFileString("/tree/note")).toBe("Résumé ✓");
        yield* fs.rename("/tree/note", "/tree/new");
        expect(yield* fs.realPath("/tree/./new")).toBe("/tree/new");
        const missing = yield* Effect.result(fs.readFile("/tree/note"));
        expect(
          Result.isFailure(missing) &&
            Predicate.isTagged(missing.failure.reason, "NotFound")
        ).toBe(true);
        yield* fs.writeFileString("/tree/note", "new", { flag: "wx" });
        expect(yield* fs.readFileString("/tree/new")).toBe("Résumé ✓");
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "lists and moves only descendants, guarding non-empty removal",
    () =>
      Effect.gen(function* verifyTree() {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory("/tree/docs/empty", { recursive: true });
        yield* fs.writeFileString("/tree/top", "top");
        yield* fs.writeFileString("/tree/docs/page", "page");
        yield* fs.makeDirectory("/tree-other");
        expect((yield* fs.readDirectory("/tree")).toSorted()).toEqual([
          "docs",
          "top",
        ]);
        expect(
          (yield* fs.readDirectory("/tree", { recursive: true })).toSorted()
        ).toEqual(["docs", "docs/empty", "docs/page", "top"]);
        const collision = yield* Effect.result(fs.makeDirectory("/tree/top"));
        expect(
          Result.isFailure(collision) &&
            Predicate.isTagged(collision.failure.reason, "AlreadyExists")
        ).toBe(true);
        const nonempty = yield* Effect.result(fs.remove("/tree"));
        expect(
          Result.isFailure(nonempty) &&
            Predicate.isTagged(nonempty.failure.reason, "DirectoryNotEmpty")
        ).toBe(true);
        yield* fs.rename("/tree", "/moved");
        expect(yield* fs.exists("/tree/docs")).toBe(false);
        expect(yield* fs.readFileString("/moved/docs/page")).toBe("page");
        yield* fs.remove("/moved", { recursive: true });
        expect(yield* fs.exists("/moved/docs/page")).toBe(false);
        yield* fs.remove("/moved", { force: true });
        expect(yield* fs.exists("/tree-other")).toBe(true);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect("unsupported filesystem operations are defects", () =>
    Effect.gen(function* verifyUnsupported() {
      const fs = yield* FileSystem.FileSystem;

      for (const operation of [
        fs.chmod("/mem", 0),
        fs.chown("/mem", 1, 1),
        fs.utimes("/mem", 0, 0),
        fs.truncate("/mem"),
        fs.link("/mem", "/link"),
        fs.symlink("/mem", "/link"),
        Effect.asVoid(fs.readLink("/mem")),
        Effect.asVoid(fs.open("/mem")),
        Stream.runDrain(fs.watch("/mem")),
        Stream.runDrain(fs.stream("/mem")),
        Stream.run(Stream.make(new Uint8Array(1)), fs.sink("/mem")),
      ]) {
        const result = yield* Effect.exit(operation);
        expect(Exit.isFailure(result) && Cause.hasDies(result.cause)).toBe(
          true
        );
      }
    }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "captures Effect logs with bipartite warning matching, awaitEntry, and secret checks",
    () =>
      Effect.gen(function* verifyLogCapture() {
        const logs = createLogCapture();
        logs.expectWarnings(/degraded mode/gu, { count: 2 });

        yield* Effect.logWarning("running in degraded mode").pipe(logs.provide);
        yield* Effect.logWarning("still in degraded mode").pipe(logs.provide);
        expect(logs.verify).not.toThrow();

        // Why: Broad pattern must relinquish its match to the narrower pattern.
        logs.expectWarnings(/degraded/u, /degraded: specific/u);
        yield* Effect.logWarning("degraded: specific").pipe(logs.provide);
        yield* Effect.logWarning("degraded: general").pipe(logs.provide);
        expect(logs.verify).not.toThrow();

        // Why: Single expected pattern must reject two emitted warnings.
        logs.expectWarnings(/duplicate/u);
        yield* Effect.logWarning("duplicate one").pipe(logs.provide);
        yield* Effect.logWarning("duplicate two").pipe(logs.provide);
        expect(logs.verify).toThrow(/duplicate two/u);

        // Why: Error logs are never excused by expectWarnings.
        logs.expectWarnings(/surprise/u);
        yield* Effect.logError("surprise warning").pipe(logs.provide);
        expect(logs.verify).toThrow(/surprise warning/u);

        logs.expectWarnings(/never emitted/u);
        expect(logs.verify).toThrow(/never emitted/u);

        const waiter = yield* Effect.forkChild(
          logs.awaitEntry((entry) => entry.text.includes("async-signal"))
        );

        yield* Effect.logInfo("async-signal ready").pipe(logs.provide);
        const found = yield* Fiber.join(waiter);
        expect(found.level).toBe("Info");
        expect(found.text).toContain("async-signal ready");

        const redactedSecret = "super-redacted-token";

        yield* Effect.logInfo({
          token: Redacted.make(redactedSecret),
        }).pipe(logs.provide);

        expect(() => {
          logs.assertNoSecrets([redactedSecret]);
        }).not.toThrow();

        const rawSecret = "raw-leaked-secret";
        const hiddenPayload = withNonEnumerableSecret({}, rawSecret, "hidden");
        yield* Effect.logInfo(hiddenPayload).pipe(logs.provide);
        expect(() => {
          logs.assertNoSecrets([rawSecret]);
        }).toThrow(/Secret at index 0/u);
      })
  );

  it.effect(
    "shares the suiteChecks registry via Symbol.for on Logger.defaultLogger",
    () =>
      Effect.sync(() => {
        const registryKey = Symbol.for("@starter/testing/suiteChecks");
        expect(registryKey in Logger.defaultLogger).toBe(true);
      })
  );

  it.effect(
    "scoped verification preserves caught failures and their logs",
    () =>
      Effect.gen(function* verifyScopedCapture() {
        const warn = Effect.fnUntraced(function* logInScope(expected: boolean) {
          const logs = yield* scopedLogCapture;

          if (expected) {
            logs.expectWarnings(/scope sentinel/u);
          }

          yield* Effect.logWarning("scope sentinel").pipe(logs.provide);

          return logs;
        });

        const result = yield* warn(false).pipe(Effect.scoped, Effect.exit);

        expect(Exit.isFailure(result)).toBe(true);
        expect(String(result)).toContain("scope sentinel");

        const failed = yield* warn(true).pipe(
          Effect.andThen(Effect.fail("original")),
          Effect.scoped,
          Effect.exit
        );

        expect(failed).toEqual(Exit.fail("original"));

        const caught = yield* warn(false).pipe(
          Effect.flatMap((logs) => Effect.fail(logs)),
          Effect.scoped,
          Effect.flip
        );

        expect(caught.verify).toThrow(/scope sentinel/u);
      })
  );

  it.effect(
    "unregisters a witnessed sleep before caller interruption cleanup",
    () =>
      Effect.gen(function* verifySleepCleanup() {
        const sleeps = yield* sleepWitness();
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const pending = yield* Ref.make(-1);

        const worker = yield* Effect.forkChild(
          Effect.sleep("1 hour").pipe(
            sleeps.provide,
            Effect.onInterrupt(() =>
              Ref.set(pending, clock.stateUnsafe().sleeps.length)
            )
          )
        );

        yield* sleeps.awaitArmed("1 hour");
        expect(clock.stateUnsafe().sleeps).toHaveLength(1);
        yield* Fiber.interrupt(worker);
        expect(yield* Ref.get(pending)).toBe(0);
      })
  );

  it.effect("witnesses sleeps in reverse registration order", () =>
    Effect.gen(function* reverseRegistrations() {
      const sleeps = yield* sleepWitness();
      const clock = yield* TestClock.testClockWith(Effect.succeed);

      const short = yield* Effect.forkChild(
        Effect.sleep("1 second").pipe(sleeps.provide),
        { startImmediately: true }
      );

      expect(clock.stateUnsafe().sleeps).toHaveLength(1);

      const long = yield* Effect.forkChild(
        Effect.sleep("30 seconds").pipe(sleeps.provide),
        { startImmediately: true }
      );

      expect(clock.stateUnsafe().sleeps).toHaveLength(2);

      const later = yield* sleeps.awaitArmed("30 seconds");

      const earlier = yield* sleeps.awaitArmed(
        Duration.nanos(1_000_000_000n),
        "1 second"
      );

      expect(Duration.toMillis(later.duration)).toBe(30_000);
      expect(Duration.toMillis(earlier.duration)).toBe(1000);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(short);
      yield* Fiber.join(long);
    })
  );

  it.effect(
    "observes a blocked worker without releasing or interrupting it",
    () =>
      Effect.gen(function* blocked() {
        const gate = yield* (yield* checkpoints).gate("output");
        const worker = yield* Effect.forkChild(gate.enter);
        expect(yield* gate.observe(worker)).toEqual({ entered: true });
        expect(yield* gate.isOpen).toBe(true);
        expect(yield* gate.release).toBe(true);
        expect(yield* Fiber.join(worker)).toBe("released");
      })
  );

  it.effect("observes the first blocking callback in either order", () =>
    Effect.gen(function* observeOrder() {
      const sync = yield* checkpoints;

      for (const expected of ["display", "ack"] as const) {
        const display = yield* sync.gate("display");
        const ack = yield* sync.gate("ack");

        const [first, second] =
          expected === "display" ? [display, ack] : [ack, display];

        const worker = yield* Effect.forkChild(
          Effect.andThen(first.enter, second.enter)
        );

        const observed = yield* Effect.raceFirst(
          Effect.map(
            display.observe(worker),
            (seen) => ["display", seen] as const
          ),
          Effect.map(ack.observe(worker), (seen) => ["ack", seen] as const)
        );

        expect(observed).toEqual([expected, { entered: true }]);
        expect(yield* first.isOpen).toBe(true);
        expect(yield* second.isOpen).toBe(false);
        yield* first.release;
        expect(yield* second.observe(worker)).toEqual({ entered: true });
        yield* second.release;
        expect(yield* Fiber.join(worker)).toBe("released");
      }
    })
  );

  it.effect("reports a skipped checkpoint with the worker's actual exit", () =>
    Effect.gen(function* skipped() {
      const sync = yield* checkpoints;

      for (const task of [
        Effect.succeed(17),
        Effect.fail("offline"),
        Effect.interrupt,
        Effect.fail("broken").pipe(Effect.orDie),
      ]) {
        const gate = yield* sync.gate("dispatch");
        const worker = yield* Effect.forkChild(task);
        const observation = yield* gate.observe(worker);
        expect(observation).toEqual({
          entered: false,
          exit: yield* Fiber.await(worker),
        });
        expect(yield* gate.isOpen).toBe(false);
      }

      expect(sync.snapshot().checkpointsSeen).toEqual([]);
    })
  );

  it.effect(
    "tracks interrupted waiters separately for gates with the same name",
    () =>
      Effect.gen(function* independentGates() {
        const sync = yield* checkpoints;
        const first = yield* sync.gate("work");
        const second = yield* sync.gate("work");
        const worker = yield* Effect.forkChild(first.enter);
        yield* first.entered;
        expect(yield* first.isOpen).toBe(true);
        expect(yield* second.isOpen).toBe(false);
        yield* Fiber.interrupt(worker);
        expect(yield* first.isOpen).toBe(false);
        expect(sync.snapshot().openGates).toEqual([]);
      })
  );

  it.effect("settles waiting workers when the gate scope closes", () =>
    Effect.gen(function* verifyGateCleanup() {
      const sync = yield* checkpoints;
      const scope = yield* Scope.make();
      const work = yield* sync.gate("work").pipe(Scope.provide(scope));

      const pending = yield* sync
        .gate("pending", { onClose: "cancel" })
        .pipe(Scope.provide(scope));

      const worker = yield* Effect.forkChild(work.enter);
      const waiter = yield* Effect.forkChild(pending.enter);
      yield* work.entered;
      yield* pending.entered;

      yield* Scope.close(scope, Exit.void);
      expect(yield* Fiber.join(worker)).toBe("released");
      expect(yield* Fiber.join(waiter)).toBe("cancelled");
      expect(sync.snapshot().openGates).toEqual([]);
    })
  );

  it.effect(
    "reports the last checkpoint and open gate on watchdog expiry",
    () =>
      Effect.gen(function* verifyWatchdog() {
        const sync = yield* checkpoints;
        const ready = yield* sync.checkpoint("ready");
        const gate = yield* sync.gate("work");
        yield* ready.reach(true);
        expect(yield* sync.watchdog("ready", ready.await)).toBe(true);
        const worker = yield* Effect.forkChild(gate.enter);
        expect(yield* gate.observe(worker)).toEqual({ entered: true });

        const outcome = yield* Effect.result(
          sync.watchdog("waiting", Effect.never, { duration: 0 })
        );

        const failure = Option.getOrUndefined(Result.getFailure(outcome));
        expect(Schema.is(HarnessWatchdogError)(failure)).toBe(true);
        expect(failure?.checkpointsSeen).toEqual(["ready", "work:entered"]);
        expect(failure?.openGates).toEqual(["work"]);
        expect(failure?.label).toBe("waiting");
        yield* gate.cancel;
        expect(yield* Fiber.join(worker)).toBe("cancelled");
      })
  );

  it.effect("releases a gate explicitly and witnesses TestClock sleeps", () =>
    Effect.gen(function* verifySyncPrimitives() {
      const sync = yield* checkpoints;
      const gate = yield* sync.gate("work");

      const worker = yield* Effect.forkChild(gate.enter);
      yield* gate.entered;
      expect(yield* gate.isOpen).toBe(true);

      yield* gate.release;
      expect(yield* Fiber.join(worker)).toBe("released");
      expect(yield* gate.isOpen).toBe(false);

      const sleeps = yield* sleepWitness(sync.diagnostics);

      const sleeper = yield* Effect.forkChild(
        Effect.sleep("30 seconds").pipe(
          Effect.as("done" as const),
          sleeps.provide
        )
      );

      const armed = yield* sleeps.awaitArmed("30 seconds");
      expect(Duration.toMillis(armed.duration)).toBe(30_000);
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(sleeper)).toBe("done");
    })
  );

  it.effect(
    "isolatedTestEnv redirects HOME, TMPDIR, and XDG directories inside scratch",
    () =>
      Effect.gen(function* verifyEnvironment() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* scopedTestDir("starter-env-");

        const env = yield* isolatedTestEnv(
          root,
          { LANG: "en" },
          { ...windowsEnv, SECRET: "private" }
        );

        expect(env).not.toHaveProperty("SECRET");
        expect(env).toMatchObject({
          LANG: "en",
          PATH: windowsEnv.Path,
          SYSTEMROOT: windowsEnv.SystemRoot,
          WINDIR: windowsEnv.windir,
        });

        for (const key of Object.keys(windowsEnv)) {
          expect(env).not.toHaveProperty(key);
        }

        for (const dir of [
          env.HOME,
          env.TMPDIR,
          env.XDG_CACHE_HOME,
          env.XDG_CONFIG_HOME,
          env.XDG_DATA_HOME,
          env.XDG_STATE_HOME,
        ]) {
          expect(dir.startsWith(`${root}/`)).toBe(true);
          expect((yield* fs.stat(dir)).type).toBe("Directory");
        }

        expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  it.effect(
    "sanitizeAmbientCloudEnv strips ambient cloud credentials and shields ~/.aws and ~/.alchemy",
    () =>
      Effect.sync(() => {
        const env: Record<string, string | undefined> = Object.fromEntries([
          ["ALCHEMY_PASSWORD", "secret"],
          ["AWS_ACCESS_KEY_ID", "AKIA..."],
          ["AWS_PROFILE", "prod"],
          ["CLOUDFLARE_API_TOKEN", "cf-secret"],
          ["DATABASE_URL", "postgres://remote.example.com/db"],
          ["PATH", "/usr/bin"],
          ["S3_BUCKET", "prod-bucket"],
        ]);

        sanitizeAmbientCloudEnv(env);

        expect(env["AWS_ACCESS_KEY_ID"]).toBeUndefined();
        expect(env["AWS_PROFILE"]).toBeUndefined();
        expect(env["ALCHEMY_PASSWORD"]).toBeUndefined();
        expect(env["CLOUDFLARE_API_TOKEN"]).toBeUndefined();
        expect(env["DATABASE_URL"]).toBeUndefined();
        expect(env["S3_BUCKET"]).toBeUndefined();
        expect(env["PATH"]).toBe("/usr/bin");
        expect(env["AWS_CONFIG_FILE"]).toBe(devNull);
        expect(env["AWS_SHARED_CREDENTIALS_FILE"]).toBe(devNull);
        expect(env["AWS_EC2_METADATA_DISABLED"]).toBe("true");
        expect(env["AWS_SDK_LOAD_CONFIG"]).toBe("0");
        expect(env["ALCHEMY_HOME"]).toBe(devNull);

        const localCloudEnv: Record<string, string | undefined> =
          Object.fromEntries([
            ["AWS_SECRET_ACCESS_KEY", "ambient-aws"],
            ["DATABASE_URL", "postgres://127.0.0.1:5432/test"],
            ["LOCAL_CLOUD", "1"],
            ["S3_ENDPOINT", "http://127.0.0.1:9000"],
          ]);

        sanitizeAmbientCloudEnv(localCloudEnv);
        expect(localCloudEnv["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
        expect(localCloudEnv["DATABASE_URL"]).toBe(
          "postgres://127.0.0.1:5432/test"
        );
        expect(localCloudEnv["S3_ENDPOINT"]).toBe("http://127.0.0.1:9000");
        expect(localCloudEnv["ALCHEMY_HOME"]).toBe(devNull);
      })
  );

  it.effect("bounds missing sleep registrations with a live watchdog", () =>
    Effect.gen(function* verifyMissingSleep() {
      const sleeps = yield* sleepWitness();
      const outcome = yield* Effect.result(sleeps.awaitArmed("1 second", 0));
      const failure = Option.getOrUndefined(Result.getFailure(outcome));
      expect(Schema.is(HarnessWatchdogError)(failure)).toBe(true);
      expect(failure?.label).toBe("sleep:1000ms");
      expect(failure?.state).toMatch(/^virtualNow=/u);
    })
  );

  it.effect(
    "checkProperty shrinks defects, isolates per-attempt scopes, and resets freshTestClock",
    () =>
      Effect.gen(function* verifyProperty() {
        const input = Arbitrary.Constant("sentinel");
        yield* checkProperty(input, () => Effect.void, { seed: 1, runs: 2 });

        const failed = yield* Effect.exit(
          checkProperty(input, () => Effect.fail("invalid"), { seed: 42 })
        );

        expect(Exit.isFailure(failed)).toBe(true);
        expect(String(failed)).toContain("shrunkInput: 'sentinel'");
        expect(String(failed)).toContain("seed: 42, replay:");

        // Why: Converting non-interrupt defects into failures lets Arbitrary shrink them.
        const shrunkDefect = yield* Effect.exit(
          checkProperty(
            Arbitrary.schema(
              Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 0 }))
            ),
            (value) =>
              Effect.sync(() => {
                expect(value).toBeLessThan(7);
              }),
            { runs: 50, seed: 11 }
          )
        );

        expect(Exit.isFailure(shrunkDefect)).toBe(true);
        expect(String(shrunkDefect)).toContain("shrunkInput: 7");

        // Why: freshTestClock gives every attempt a clean clock starting at 0,
        // and each attempt closes its own Scope before the next attempt begins.
        const openScopes = yield* Ref.make(0);

        yield* checkProperty(
          Arbitrary.schema(
            Schema.Int.check(Schema.isBetween({ maximum: 10, minimum: 1 }))
          ),
          () =>
            Effect.gen(function* attempt() {
              expect(yield* Ref.get(openScopes)).toBe(0);
              expect(yield* Clock.currentTimeMillis).toBe(0);

              yield* Effect.acquireRelease(
                Ref.update(openScopes, (count) => count + 1),
                () => Ref.update(openScopes, (count) => count - 1)
              );

              yield* TestClock.adjust("10 seconds");
              expect(yield* Clock.currentTimeMillis).toBe(10_000);
            }),
          { freshTestClock: true, runs: 5, seed: 7 }
        );

        expect(yield* Ref.get(openScopes)).toBe(0);
      })
  );

  it.effect(
    "checkCommands verifies stateful models and reports failing step prefixes",
    () =>
      Effect.gen(function* verifyCommands() {
        yield* checkCommands(
          CounterCommand,
          {
            execute: (system, action, expected) =>
              Effect.gen(function* runCommand() {
                yield* CounterCommand.match(action, {
                  Increment: ({ delta }) =>
                    Ref.update(system, (value) => value + delta),
                  Reset: () => Ref.set(system, 0),
                });

                expect(yield* Ref.get(system)).toBe(expected);
              }),
            initial: () => 0,
            setup: Ref.make(0),
            transition: (model, action) =>
              CounterCommand.match(action, {
                Increment: ({ delta }) => model + delta,
                Reset: () => 0,
              }),
          },
          { maxLength: 8, runs: 15, seed: 19 }
        );

        const broken = yield* Effect.exit(
          checkCommands(
            CounterCommand,
            {
              execute: (system, action, expected) =>
                Effect.gen(function* runBroken() {
                  yield* CounterCommand.match(action, {
                    Increment: ({ delta }) =>
                      Ref.update(system, (value) => value + delta),
                    Reset: () => Ref.set(system, 1),
                  });

                  expect(yield* Ref.get(system)).toBe(expected);
                }),
              initial: () => 0,
              setup: Ref.make(0),
              transition: (model, action) =>
                CounterCommand.match(action, {
                  Increment: ({ delta }) => model + delta,
                  Reset: () => 0,
                }),
            },
            { maxLength: 6, minLength: 1, runs: 25, seed: 23 }
          )
        );

        expect(Exit.isFailure(broken)).toBe(true);
        expect(String(broken)).toContain("Failed at step");
        expect(String(broken)).toContain("Command prefix:");
      })
  );
});
