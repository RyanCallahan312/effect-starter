import { Effect, Exit, Fiber, Schema, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { ChildProcess } from "effect/process";

import { checkpoints } from "#sync";

const barrier = Effect.fnUntraced(function* barrier(
  sync: Effect.Success<typeof checkpoints>,
  name: string
) {
  const gate = yield* sync.gate(name, { onClose: "cancel" });

  const wait = Effect.interruptible(gate.enter).pipe(
    Effect.flatMap((decision) =>
      decision === "released" ? Effect.void : Effect.interrupt
    )
  );

  const finish = <A, E>(exit: Exit.Exit<A, E>) =>
    Effect.asVoid(Exit.isSuccess(exit) ? gate.release : gate.cancel);

  return { entered: gate.entered, observe: gate.observe, wait, finish };
});

const ObservationTarget = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * Run one sequential competitor in its own scope while holding a scoped writer.
 * Tap `blocked` once per event, e.g. `tapErrorTag("Busy", () => blocked)` on
 * the write inside `retry`. The helper never retries. `observations` counts all
 * taps, including any after release. The tap numbered `parkOn` (default 1)
 * waits for writer finalization. Earlier exits report `witnessed: false`.
 * Invalid targets defect before acquisition; use a positive safe integer.
 */
export const contend = Effect.fn("Testing.contend")(function* contend<
  A,
  E,
  R,
  B,
  F,
  S,
>(
  writer: Effect.Effect<B, F, S>,
  compete: (blocked: Effect.Effect<void>) => Effect.Effect<A, E, R>,
  { parkOn = 1 }: { readonly parkOn?: number } = {}
) {
  const target = ObservationTarget.make(parkOn);

  const sync = yield* checkpoints;
  const scope = yield* Effect.scope;
  const gate = yield* barrier(sync, "contender");
  let observations = 0;

  const blocked = Effect.suspend(() => {
    observations += 1;

    return observations === target ? gate.wait : Effect.void;
  });

  const start = Effect.gen(function* start() {
    yield* writer;

    const fiber = yield* Effect.forkIn(
      compete(blocked).pipe(Effect.scoped),
      scope
    );

    const observation = yield* gate.observe(fiber, "writer held");

    return { fiber, witnessed: observation.entered };
  });

  const { fiber, witnessed } = yield* start.pipe(
    Effect.scoped,
    Effect.onExit((exit) => gate.finish(exit))
  );

  const exit = yield* sync.watchdog("writer released", Fiber.await(fiber));

  return { witnessed, observations, exit };
}, Effect.scoped);

/**
 * Run one actual write while the holder is live. Only a matching typed
 * failure from that write can witness contention. Retry explicitly afterwards.
 */
export const contendWrite = <A, E, R, B, F, S>(
  holder: Effect.Effect<B, F, S>,
  write: Effect.Effect<A, E, R>,
  isBusy: (error: E) => boolean
) =>
  contend(holder, (blocked) =>
    write.pipe(
      Effect.tapError((cause) => (isBusy(cause) ? blocked : Effect.void))
    )
  );

/** Capture the first restart before any retry can repair the evidence. */
export const observeRestart = Effect.fn("Testing.observeRestart")(
  function* observeRestart<Store, E, R, A, F, S, State, G, T>(
    open: Effect.Effect<Store, E, R>,
    command: (store: Store) => Effect.Effect<A, F, S>,
    read: (store: Store) => Effect.Effect<State, G, T>
  ) {
    const snapshot = (store: Store) =>
      read(store).pipe(Effect.map((value) => structuredClone(value)));

    const live = yield* Effect.gen(function* live() {
      const store = yield* open;
      const initial = yield* snapshot(store);
      const result = yield* Effect.result(command(store));
      const after = yield* snapshot(store);

      return { initial, result, after };
    }).pipe(Effect.scoped);

    const reopened = yield* Effect.scoped(open.pipe(Effect.flatMap(snapshot)));

    return { ...live, reopened };
  }
);

/** Wrap one operation at a time, counting executions, including failures. */
export const failOnCall = <F, S>(
  occurrence: number,
  fault: Effect.Effect<never, F, S>
) =>
  Effect.sync(() => {
    const target = ObservationTarget.make(occurrence);
    let calls = 0;

    return {
      calls: Effect.sync(() => calls),
      wrap: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
        Effect.suspend((): Effect.Effect<A, E | F, R | S> => {
          calls += 1;

          return calls === target ? fault : operation;
        }),
    };
  });

export const CommitPhase = Schema.Literals(["beforeCommit", "afterCommit"]);

/** Inject once at the chosen boundary. Failed commits never consume an acknowledgement fault. */
export const commitFault = <F, S>(
  phase: typeof CommitPhase.Type,
  fault: Effect.Effect<never, F, S>
) =>
  Effect.sync(() => {
    let injected = false;
    let attempts = 0;
    let committed = 0;

    const inject = Effect.suspend(() => {
      if (injected) {
        return Effect.void;
      }

      injected = true;

      return fault;
    });

    const wrap = Effect.fnUntraced(function* wrap<A, E, R>(
      commit: Effect.Effect<A, E, R>
    ) {
      attempts += 1;

      if (phase === "beforeCommit") {
        yield* inject;
      }

      const value = yield* commit;
      committed += 1;

      if (phase === "afterCommit") {
        yield* inject;
      }

      return value;
    });

    return {
      wrap,
      snapshot: Effect.sync(() => ({ attempts, committed, injected })),
    };
  });

/**
 * One scenario per probe. Pause the executor at `beforeExecution`, signal
 * `admit` after enqueue, and tap `transmit` at the actual transport boundary.
 * `drain` must wait for processing to finish, including any in-flight work.
 */
export const cancellationProbe = Effect.fn("Testing.cancellationProbe")(
  function* cancellationProbe<A>() {
    const sync = yield* checkpoints;
    const gate = yield* barrier(sync, "executor");
    const admitted = yield* sync.checkpoint<A>("admitted");
    const sent: A[] = [];

    const transmit = (value: A) =>
      Effect.sync(() => {
        sent.push(value);
      });

    const cancel = Effect.fnUntraced(function* cancel<
      B,
      E,
      R,
      D,
      F,
      S,
      P,
      G,
      T,
    >(
      request: Effect.Effect<B, E, R>,
      drain: Effect.Effect<D, F, S>,
      progress: Effect.Effect<P, G, T>
    ) {
      const fiber = yield* Effect.forkScoped(request);

      const interrupt = Effect.gen(function* interrupt() {
        const value = yield* admitted.await;
        yield* gate.entered;
        yield* Fiber.interrupt(fiber);

        return value;
      });

      const value = yield* sync
        .watchdog("cancel admitted request", interrupt)
        .pipe(Effect.onExit((exit) => gate.finish(exit)));

      const exit = yield* Fiber.await(fiber);
      const drained = yield* sync.watchdog("drain cancelled request", drain);
      const afterDrain = [...sent];
      const result = yield* sync.watchdog("subsequent request", progress);
      yield* sync.watchdog("drain subsequent request", drain);

      return {
        value,
        exit,
        drained,
        afterDrain,
        result,
        afterProgress: [...sent],
      };
    }, Effect.scoped);

    return {
      admit: admitted.reach,
      beforeExecution: gate.wait,
      transmit,
      cancel,
    };
  }
);

/**
 * Read structured-cloneable plain data at each boundary. Supply cumulative physical events and
 * a stable identity (e.g. write:id or deliver:id), independent of payload.
 * Each open has its own lifetime; replay runs only after the original closes.
 */
export const observeRecovery = Effect.fn("Testing.observeRecovery")(
  function* observeRecovery<Store, E, R, A, F, S, State, Event, G, T>(
    open: Effect.Effect<Store, E, R>,
    command: (store: Store) => Effect.Effect<A, F, S>,
    read: (
      store: Store
    ) => Effect.Effect<
      { readonly state: State; readonly events: readonly Event[] },
      G,
      T
    >,
    key: (event: Event) => string
  ) {
    const capture = Effect.fnUntraced(function* capture(store: Store) {
      const { state, events } = structuredClone(yield* read(store));
      const seen = new Set<string>();

      const duplicates = events.filter((event) => {
        const id = key(event);

        if (seen.has(id)) {
          return true;
        }

        seen.add(id);

        return false;
      });

      return { state, events, duplicates };
    });

    const attempt = Effect.fnUntraced(function* attempt(store: Store) {
      const result = yield* Effect.result(command(store));
      const snapshot = yield* capture(store);

      return { result, snapshot };
    });

    const live = yield* Effect.gen(function* live() {
      const store = yield* open;
      const initial = yield* capture(store);
      const first = yield* attempt(store);
      const retry = yield* attempt(store);

      return { initial, first, retry };
    }).pipe(Effect.scoped);

    const restart = yield* Effect.gen(function* restart() {
      const store = yield* open;
      const reopened = yield* capture(store);
      const replay = yield* attempt(store);

      return { reopened, replay };
    }).pipe(Effect.scoped);

    return { ...live, ...restart };
  }
);

/**
 * Collect a test child that sends a single contention marker on stderr and
 * waits for a line on stdin before retrying. Keep stdout free for its reply.
 */
export const contendProcess = <A, E, R>(
  writer: Effect.Effect<A, E, R>,
  command: ChildProcess.Command,
  marker: string
) =>
  contend(writer, (blocked) =>
    Effect.gen(function* compete() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(command);

      const resume = Stream.make(new TextEncoder().encode("resume\n")).pipe(
        Stream.run(child.stdin)
      );

      const stderr = child.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.tap((line) =>
          line === marker ? Effect.andThen(blocked, resume) : Effect.void
        ),
        Stream.runCollect
      );

      return yield* Effect.all(
        {
          code: child.exitCode,
          stderr,
          stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        },
        { concurrency: "unbounded" }
      );
    })
  );

/** Signal the active worker at a boundary without changing its interruptibility. */
export const interruptAt = Effect.fn("Testing.interruptAt")(
  function* interruptAt<A, E, R>(
    run: (pause: Effect.Effect<void>) => Effect.Effect<A, E, R>
  ) {
    const sync = yield* checkpoints;
    const gate = yield* sync.gate("interrupt");

    const worker = yield* Effect.forkScoped(
      Effect.scoped(run(Effect.asVoid(gate.enter)))
    );

    const arrival = yield* gate.observe(worker).pipe(
      Effect.tap(({ entered }) =>
        Effect.sync(() => {
          if (entered) {
            worker.interruptUnsafe();
          }
        })
      ),
      Effect.ensuring(gate.release)
    );

    if (!arrival.entered) {
      return arrival;
    }

    const exit = yield* sync.watchdog("after interrupt", Fiber.await(worker));

    return { entered: true as const, exit };
  },
  Effect.scoped
);

/** Hold a response or output at the injected pause until the competing action settles. */
export const whilePaused = Effect.fn("Testing.whilePaused")(
  function* whilePaused<A, E, R, B, F, S>(
    run: (pause: Effect.Effect<void>) => Effect.Effect<A, E, R>,
    during: Effect.Effect<B, F, S>
  ) {
    const sync = yield* checkpoints;
    const gate = yield* barrier(sync, "pause");
    const worker = yield* Effect.forkScoped(Effect.scoped(run(gate.wait)));

    const arrival = yield* gate.observe(worker, "reach pause");

    if (!arrival.entered) {
      return { paused: false as const, exit: arrival.exit };
    }

    const observation = yield* sync
      .watchdog("during pause", during)
      .pipe(Effect.onExit((exit) => gate.finish(exit)));

    const exit = yield* sync.watchdog("after pause", Fiber.await(worker));

    return { paused: true as const, observation, exit };
  },
  Effect.scoped
);

/** Equal-sized UTF-8 inputs identical through at least one complete read. */
export const tailPair = (
  chunkBytes: number,
  row: string,
  left: string,
  right: string
) => {
  const size = ObservationTarget.make(chunkBytes);
  const encoder = new TextEncoder();
  const width = encoder.encode(row).length;

  if (
    width === 0 ||
    !row.isWellFormed() ||
    !left.isWellFormed() ||
    !right.isWellFormed() ||
    left === right ||
    encoder.encode(left).length !== encoder.encode(right).length
  ) {
    throw new RangeError("Supply a nonempty row and distinct equal-byte tails");
  }

  const prefix = row.repeat(Math.ceil(size / width));

  return { left: prefix + left, right: prefix + right };
};
