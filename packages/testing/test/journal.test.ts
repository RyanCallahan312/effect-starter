import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Deferred, Exit, Effect, FileSystem, Result } from "effect";
import { expect } from "vitest";

import { interruptAt, failOnCall, observeRestart } from "#behavior";
import { scopedTestDir } from "#env";

it.live(
  "reopens before retry when a full write fails sync and rollback also fails",
  () =>
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scopedTestDir();
      const path = `${dir}/events`;
      const encoder = new TextEncoder();
      const previous = "résumé\n";
      const prior = encoder.encode(previous);
      const next = "draft\n";

      for (const fallback of [true, false]) {
        const sync = yield* failOnCall(2, Effect.fail("sync"));
        const undo = yield* failOnCall(1, Effect.fail("truncate"));

        const seed = Effect.gen(function* seed() {
          const file = yield* fs.open(path, { flag: "w" });
          yield* file.writeAll(prior);
          yield* sync.wrap(file.sync);
        });

        yield* Effect.scoped(seed);
        const lifecycle: string[] = [];

        const open = Effect.gen(function* open() {
          const file = yield* fs.open(path, { flag: "r+" });
          lifecycle.push("open");
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              lifecycle.push("close");
            })
          );

          return file;
        });

        const result = yield* observeRestart(
          open,
          (file) =>
            Effect.gen(function* append() {
              yield* file.seek(BigInt(prior.length), "start");
              yield* file.writeAll(encoder.encode(next));
              const truncate = undo.wrap(file.truncate(prior.length));

              const restore = fallback
                ? truncate.pipe(
                    Effect.catch(() => fs.truncate(path, prior.length))
                  )
                : truncate;

              yield* sync
                .wrap(file.sync)
                .pipe(
                  Effect.tapError(() => restore.pipe(Effect.andThen(file.sync)))
                );
            }),
          () => fs.readFileString(path)
        );

        expect(yield* sync.calls).toBe(2);
        expect(yield* undo.calls).toBe(1);
        expect(lifecycle).toEqual(["open", "close", "open", "close"]);
        expect(result.initial).toBe(previous);
        expect(result.result).toEqual(
          Result.fail(fallback ? "sync" : "truncate")
        );
        expect(result.after).toBe(fallback ? previous : previous + next);
        expect(result.reopened).toBe(result.after);
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it.live(
  "interrupts after the real rename and before publication without unmasking the writer",
  () =>
    Effect.gen(function* publish() {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scopedTestDir();
      const stage = `${dir}/stage`;
      const target = `${dir}/log`;

      for (const masked of [true, false]) {
        yield* fs.writeFileString(target, "old");
        yield* fs.writeFileString(stage, "next");
        const changed = yield* Deferred.make<string>();

        const result = yield* interruptAt((pause) => {
          const replace = fs
            .rename(stage, target)
            .pipe(
              Effect.andThen(pause),
              Effect.andThen(Deferred.succeed(changed, "next"))
            );

          return masked ? Effect.uninterruptible(replace) : replace;
        });

        expect(result.entered).toBe(true);
        expect(Exit.hasInterrupts(result.exit)).toBe(true);
        expect(yield* fs.readFileString(target)).toBe("next");
        expect(yield* Deferred.isDone(changed)).toBe(masked);
      }
    }).pipe(Effect.provide(BunServices.layer))
);

it.effect(
  "returns the original failure when the worker exits before the interruption point",
  () =>
    Effect.gen(function* early() {
      const result = yield* interruptAt(() => Effect.fail("staging"));
      expect(result.entered).toBe(false);
      expect(yield* Effect.result(result.exit)).toEqual(Result.fail("staging"));
    })
);
