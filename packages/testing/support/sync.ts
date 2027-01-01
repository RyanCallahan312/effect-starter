import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Queue,
  RcMap,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

interface Snapshot {
  readonly checkpointsSeen: readonly string[];
  readonly openGates: readonly string[];
}

export class HarnessWatchdogError extends Schema.TaggedError<
  HarnessWatchdogError,
  { readonly brand: unique symbol }
>()("HarnessWatchdogError", {
  checkpointsSeen: Schema.Array(Schema.String),
  openGates: Schema.Array(Schema.String),
  label: Schema.String,
  state: Schema.UndefinedOr(Schema.String),
}) {
  override get message() {
    const seen = this.checkpointsSeen.join(", ") || "none";
    const open = this.openGates.join(", ") || "none";

    return `Harness watchdog [${this.label}] timed out (checkpoints seen: ${seen}; open gates: ${open}${this.state === undefined ? "" : `; state: ${this.state}`})`;
  }
}

const bounded =
  (snapshot: () => Snapshot) =>
  <A, E, R>(
    label: string,
    effect: Effect.Effect<A, E, R>,
    options: { duration?: Duration.Input; state?: () => string } = {}
  ) => {
    const duration = Duration.fromInputUnsafe(options.duration ?? "5 seconds");

    const timeout = Effect.failSync(() =>
      HarnessWatchdogError.make({
        ...snapshot(),
        label,
        state: options.state?.(),
      })
    );

    return Effect.raceFirst(
      effect,
      Effect.andThen(Clock.Clock.defaultValue().sleep(duration), timeout)
    );
  };

export const checkpoints = Effect.sync(() => {
  const seen: string[] = [];
  const waiting = new Set<{ name: string }>();

  const snapshot = () => ({
    checkpointsSeen: [...seen],
    openGates: [...new Set([...waiting].map(({ name }) => name))],
  });

  const signal = <A>(deferred: Deferred.Deferred<A>, value: A, name: string) =>
    Effect.sync(() => {
      const first = Deferred.doneUnsafe(deferred, Effect.succeed(value));

      if (first) {
        seen.push(name);
      }

      return first;
    });

  const checkpoint = <A = true>(name: string) =>
    Effect.map(Deferred.make<A>(), (ready) => ({
      name,
      await: Deferred.await(ready),
      reach: (value: A) => signal(ready, value, name),
    }));

  const gate = Effect.fnUntraced(function* createGate(
    name: string,
    options: { onClose?: "release" | "cancel" } = {}
  ) {
    const entered = yield* checkpoint(`${name}:entered`);
    const decision = yield* Deferred.make<"released" | "cancelled">();

    const release = signal(decision, "released", `${name}:released`);
    const cancel = signal(decision, "cancelled", `${name}:cancelled`);
    yield* Effect.addFinalizer(() =>
      options.onClose === "cancel" ? cancel : release
    );

    let waiterCount = 0;
    const isOpen = Effect.sync(() => waiterCount > 0);

    const enter = Effect.acquireUseRelease(
      Effect.sync(() => {
        const waiter = { name };
        waiting.add(waiter);
        waiterCount += 1;

        return waiter;
      }),
      () => Effect.andThen(entered.reach(true), Deferred.await(decision)),
      (waiter) =>
        Effect.sync(() => {
          waiting.delete(waiter);
          waiterCount -= 1;
        })
    );

    /** One worker per gate. Observe entry or its earlier Exit without joining or interrupting it. */
    const observe = <A, E>(worker: Fiber.Fiber<A, E>, label = name) =>
      bounded(snapshot)(
        label,
        Effect.raceFirst(
          Effect.as(entered.await, { entered: true as const }),
          Effect.map(Fiber.await(worker), (exit) => ({
            entered: false as const,
            exit,
          }))
        )
      );

    return {
      cancel,
      enter,
      entered: entered.await,
      isOpen,
      name,
      observe,
      release,
    };
  });

  return {
    checkpoint,
    diagnostics: { snapshot },
    gate,
    snapshot,
    watchdog: bounded(snapshot),
  };
});

/** Observe a specific scheduled delay in a live driver. Delegate to the original clock. */
export const onSleep = (
  expected: Duration.Input,
  notify: Effect.Effect<void>
) => {
  const target = Duration.fromInputUnsafe(expected);

  return Effect.updateService(Clock.Clock, (clock) => ({
    currentTimeMillis: clock.currentTimeMillis,
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (duration) =>
      Duration.equals(duration, target)
        ? Effect.andThen(notify, clock.sleep(duration))
        : clock.sleep(duration),
  }));
};

/** Announce each sleep only after the TestClock has registered it. */
export const sleepWitness = (diagnostics?: {
  readonly snapshot: () => Snapshot;
}) =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function* witness() {
      const armed = yield* RcMap.make({
        idleTimeToLive: Duration.infinity,
        lookup: (_: Duration.Duration) =>
          Effect.acquireRelease(
            Queue.unbounded<{ duration: Duration.Duration }>(),
            Queue.shutdown
          ),
      });

      const watchdog = bounded(
        diagnostics?.snapshot ??
          (() => ({ checkpointsSeen: [], openGates: [] }))
      );

      const watchedClock: Clock.Clock = {
        ...clock,
        sleep: (duration) =>
          Effect.acquireUseRelease(
            Effect.forkChild(clock.sleep(duration), { startImmediately: true }),
            (sleeper) =>
              Effect.andThen(
                RcMap.get(armed, duration).pipe(
                  Effect.flatMap((queue) => Queue.offer(queue, { duration })),
                  Effect.scoped
                ),
                Fiber.join(sleeper)
              ),
            Fiber.interrupt
          ),
      };

      return {
        awaitArmed: (
          expected: Duration.Input,
          duration: Duration.Input = "5 seconds"
        ) => {
          const target = Duration.fromInputUnsafe(expected);

          return watchdog(
            `sleep:${Duration.toMillis(target)}ms`,
            RcMap.get(armed, target).pipe(
              Effect.flatMap(Queue.take),
              Effect.scoped
            ),
            {
              duration,
              state: () => `virtualNow=${clock.currentTimeMillisUnsafe()}`,
            }
          );
        },
        provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, Clock.Clock, watchedClock),
      };
    })
  );
