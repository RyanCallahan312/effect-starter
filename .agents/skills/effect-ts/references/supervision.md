# Mixed causes and supervision

Contents: [Failure policy](#failure-policy) · [Tests](#partition-and-recovery-tests)

## Failure policy

`Effect.onExit` receives an Exit. `Effect.onError` receives a Cause. In 4.2.2 a failed `onError` finalizer can turn typed failures into defects. A failed `Effect.tapCause` can replace the original cause. Check reason kinds as well as values.

- For a batch that consumes typed rejections as data, partition only pure rejections. Protect each item first: if cleanup dies or the same item is interrupted, rethrow every non-Fail reason. Test mixed causes on one item and observe whether later work starts.
- For a supervisor that preserves the error channel, use `Effect.catchCause(task, (cause) => reportDefects(cause, observer))`. Suspend the callback to catch construction defects. Remove reported defects **only after** success; combine a failed report with the original cause.

## Partition and recovery tests

```ts test
import { it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { expect } from "vitest";

const protect = <A, E, R>(task: Effect.Effect<A, E, R>) =>
  Effect.catchCauseIf(
    task,
    (cause) => Cause.hasInterrupts(cause) || Cause.hasDies(cause),
    (cause) =>
      Effect.failCause(
        Cause.fromReasons<never>(
          cause.reasons.filter((r) => !Cause.isFailReason(r))
        )
      )
  );

it.effect("keeps only the fatal reasons when partitioning rejections", () =>
  Effect.gen(function* classify() {
    const rejected = Cause.fail("conflict");

    for (const fatal of [Cause.die("cleanup"), Cause.interrupt(1)]) {
      const mixed = Effect.failCause(Cause.combine(rejected, fatal));

      const exit = yield* Effect.exit(
        Effect.partition([mixed], protect, { concurrency: 1 })
      );

      expect(exit).toMatchObject({ cause: { reasons: fatal.reasons } });
    }
  })
);

const reportDefects = Effect.fnUntraced(function* reportDefects<E>(
  cause: Cause.Cause<E>,
  observer: (defects: Cause.Cause<never>) => Effect.Effect<void>
) {
  if (!Cause.hasDies(cause)) {
    return yield* Effect.failCause(cause);
  }

  const defects = Cause.fromReasons<never>(
    cause.reasons.filter(Cause.isDieReason)
  );

  const observed = yield* Effect.exit(Effect.suspend(() => observer(defects)));

  if (Exit.isFailure(observed)) {
    return yield* Effect.failCause(Cause.combine(cause, observed.cause));
  }

  const rest = cause.reasons.filter((r) => !Cause.isDieReason(r));

  if (rest.length > 0) {
    return yield* Effect.failCause(Cause.fromReasons(rest));
  }
});

it.effect("removes only reported defects and keeps typed failures typed", () =>
  Effect.gen(function* checkObserver() {
    const original = Cause.combine(
      Cause.fail("conflict"),
      Cause.die("cleanup")
    );

    const reports: Cause.Cause<never>[] = [];

    const handled = yield* Effect.exit(
      reportDefects(original, (defects) =>
        Effect.sync(() => {
          reports.push(defects);
        })
      )
    );

    expect(reports).toMatchObject([{ reasons: [{ defect: "cleanup" }] }]);
    expect(handled).toMatchObject({
      cause: { reasons: [{ error: "conflict" }] },
    });

    const observerFailure = Cause.die("observer");

    const failed = yield* Effect.exit(
      reportDefects(original, () => Effect.failCause(observerFailure))
    );

    expect(failed).toMatchObject({
      cause: {
        reasons: [
          { error: "conflict" },
          { defect: "cleanup" },
          { defect: "observer" },
        ],
      },
    });
  })
);
```
