import { it } from "@effect/vitest";
import {
  ByteSize,
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Predicate,
  Ref,
  Scope,
  Stream,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";

import { isolatedTestEnv, scopedTestDir } from "#env";
import { createLogCapture, scopedLogCapture } from "#logs";
import { memoryFileSystemLayer } from "#memory-fs";
import { checkProperty } from "#schema-coverage";
import { checkpoints, HarnessWatchdogError, sleepWitness } from "#sync";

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
          const duplicate = yield* Effect.flip(
            fs.writeFileString("/tree/note", "lost", { flag })
          );

          expect(Predicate.isTagged(duplicate.reason, "AlreadyExists")).toBe(
            true
          );
        }

        expect(yield* fs.readFileString("/tree/note")).toBe("Résumé ✓");
        yield* fs.rename("/tree/note", "/tree/new");
        expect(yield* fs.realPath("/tree/./new")).toBe("/tree/new");
        const missing = yield* Effect.flip(fs.readFile("/tree/note"));
        expect(Predicate.isTagged(missing.reason, "NotFound")).toBe(true);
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
        const collision = yield* Effect.flip(fs.makeDirectory("/tree/top"));
        expect(Predicate.isTagged(collision.reason, "AlreadyExists")).toBe(
          true
        );
        const nonempty = yield* Effect.flip(fs.remove("/tree"));
        expect(Predicate.isTagged(nonempty.reason, "DirectoryNotEmpty")).toBe(
          true
        );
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
    "captures Effect logs and fails on unexpected or missing warnings",
    () =>
      Effect.gen(function* verifyLogCapture() {
        const logs = createLogCapture();
        logs.expectWarnings(/degraded mode/gu);

        yield* Effect.logWarning("running in degraded mode").pipe(logs.provide);
        yield* Effect.logWarning("still in degraded mode").pipe(logs.provide);
        expect(logs.verify).not.toThrow();

        yield* Effect.logError("surprise warning").pipe(logs.provide);
        expect(logs.verify).toThrow(/surprise warning/u);

        logs.expectWarnings(/never emitted/u);
        expect(logs.verify).toThrow(/never emitted/u);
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
        yield* gate.entered;

        const failure = yield* Effect.flip(
          sync.watchdog("waiting", Effect.never, { duration: 0 })
        );

        expect(failure.checkpointsSeen).toEqual(["ready", "work:entered"]);
        expect(failure.openGates).toEqual(["work"]);
        expect(failure.label).toBe("waiting");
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

  it.effect("bounds missing sleep registrations with a live watchdog", () =>
    Effect.gen(function* verifyMissingSleep() {
      const sleeps = yield* sleepWitness();
      const failure = yield* Effect.flip(sleeps.awaitArmed("1 second", 0));
      expect(failure).toBeInstanceOf(HarnessWatchdogError);
      expect(failure.label).toBe("sleep:1000ms");
      expect(failure.state).toMatch(/^virtualNow=/u);
    })
  );

  it.effect("reports the failing property input and a reproducible seed", () =>
    Effect.gen(function* verifyProperty() {
      const input = Arbitrary.Constant("sentinel");
      yield* checkProperty(input, () => Effect.void, { seed: 1, runs: 2 });

      const failed = yield* Effect.exit(
        checkProperty(input, () => Effect.fail("invalid"), { seed: 42 })
      );

      expect(Exit.isFailure(failed)).toBe(true);
      expect(String(failed)).toContain("shrunkInput: 'sentinel'");
      expect(String(failed)).toContain("seed: 42, replay:");
    })
  );
});
