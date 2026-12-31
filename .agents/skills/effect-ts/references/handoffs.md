# Ownership at commit

`Effect.acquireRelease` pairs private staging with cleanup, including preparation defects. `Effect.scoped` releases at the end of this call. Only commit and the ownership flag change run under a new interruption mask. Each call owns a separate flag.

This contract assumes commit failures leave staging private. If acknowledgement can fail after commit, reconcile by ID before cleanup; see [SQLite file ownership](./sqlite.md#file-ownership). For file replacement see [journals](./journals.md#commit-point).

The test overlaps a waiting preparation with a different commit. Cancellation must drop only the private record.

```ts test
import { it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Ref } from "effect";
import { expect } from "vitest";

const publish = Effect.fn("Record.publish")(function* publish<E>(
  stage: Effect.Effect<string>,
  prepare: Effect.Effect<void, E>,
  commit: (key: string) => Effect.Effect<void>,
  discard: (key: string) => Effect.Effect<void>
) {
  const owned = yield* Ref.make(true);

  const key = yield* Effect.acquireRelease(stage, (item) =>
    Ref.get(owned).pipe(
      Effect.flatMap((pending) => (pending ? discard(item) : Effect.void))
    )
  );

  yield* prepare;
  yield* commit(key).pipe(
    Effect.andThen(Ref.set(owned, false)),
    Effect.uninterruptible
  );

  return key;
}, Effect.scoped);

it.effect(
  "drops private work on defects or cancellation and retains a completed handoff",
  () =>
    Effect.gen(function* checkOwnership() {
      const entered = yield* Deferred.make<undefined>();
      const resume = yield* Deferred.make<undefined>();
      const log: string[] = [];

      const record = (s: string) =>
        Effect.sync(() => {
          log.push(s);
        });

      const run = <E>(key: string, before: Effect.Effect<void, E>) =>
        publish(
          Effect.succeed(key),
          before,
          (id) =>
            Effect.gen(function* commit() {
              yield* record(`start:${id}`);
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(resume);
              yield* record(`saved:${id}`);
            }),
          (id) => record(`drop:${id}`)
        );

      const defect = Cause.die("prepare");
      const failed = yield* Effect.exit(run("a", Effect.failCause(defect)));
      expect(Exit.hasDies(failed)).toBe(true);

      expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toBe(
        Cause.squash(defect)
      );

      expect(yield* Effect.flip(run("x", Effect.fail("invalid")))).toBe(
        "invalid"
      );
      expect(log).toEqual(["drop:a", "drop:x"]);

      const waiting = yield* Deferred.make<undefined>();

      const other = yield* Effect.forkChild(
        run(
          "c",
          Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Effect.never)
          )
        )
      );

      yield* Deferred.await(waiting);
      const f = yield* Effect.forkChild(run("b", Effect.void));
      yield* Deferred.await(entered);
      f.interruptUnsafe();
      yield* Deferred.succeed(resume, undefined);
      expect(Exit.hasInterrupts(yield* Fiber.await(f))).toBe(true);
      yield* Fiber.interrupt(other);
      expect(Exit.hasInterrupts(yield* Fiber.await(other))).toBe(true);
      expect(log).toEqual(["drop:a", "drop:x", "start:b", "saved:b", "drop:c"]);
    })
);
```
