# Runtime and observability

Contents: [Host](#choose) · [Delivery](#rules) · [Example](#worker-lifetime)

## Choose

- Repeated calls from a non-Effect host: create one `ManagedRuntime.make(AppLive)` in the worker or framework adapter. Stop admission, finish or cancel active calls, then await `runtime.dispose()` in `finally`. Inside Effect, `runtime.contextEffect` and `runtime.disposeEffect` let tests exercise the same owner.
- CLI or server process: `BunRuntime.runMain(program)` or `BunRuntime.runMain(Layer.launch(AppLive))` from `@effect/platform-bun` at `src/main.ts`. Libraries expose operations and layers.

## Rules

- [Compose layers](./services-layers.md#build-and-compose-layers) once. Use `Effect.fn` on operations and `Stream.withSpan` on lazy pipelines. Use bounded attributes; redact secrets. Derive log labels with the union’s `.match` or owner predicates; avoid reading `_tag` at runtime. OTLP lives in `effect/observability`.
- Keep a batch pending until its sink acknowledges it. This serial example holds a `SynchronizedRef` during send. Interruption before delivery leaves the batch for shutdown. For an uncertain acknowledgement use stable IDs and receiver deduplication. A fallible final flush needs a bounded recovery policy.

## Worker lifetime

The host submits multiple batches, then closes after its callers have settled. A fresh runtime per call would lose pending work.

```ts test
import { it } from "@effect/vitest";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Stream,
  SynchronizedRef,
} from "effect";
import { expect } from "vitest";

class Flusher extends Context.Service<
  Flusher,
  { readonly record: (item: string) => Effect.Effect<void> }
>()("app/runtime/Flusher") {}

const checkBatch = Effect.fn("Inventory.checkBatch")(function* checkBatch(
  ids: readonly string[]
) {
  yield* Effect.annotateCurrentSpan({ "batch.size": ids.length });
  const flusher = yield* Flusher;

  return yield* Stream.fromIterable(ids).pipe(
    Stream.map((id) => id.toUpperCase()),
    Stream.tap((id) => flusher.record(id)),
    Stream.withSpan("Inventory.normalize"),
    Stream.runCollect
  );
});

export const openWorker = (live: Layer.Layer<Flusher>) => {
  const runtime = ManagedRuntime.make(live);

  const submit = Effect.fn("Inventory.submit")(function* submit(
    ids: readonly string[]
  ) {
    const context = yield* runtime.contextEffect;

    return yield* checkBatch(ids).pipe(Effect.provideContext(context));
  });

  return { submit, close: runtime.disposeEffect };
};

const buffered = (send: (items: readonly string[]) => Effect.Effect<void>) =>
  Layer.effect(
    Flusher,
    Effect.gen(function* makeFlusher() {
      const pending = yield* SynchronizedRef.make<readonly string[]>([]);

      const flush = SynchronizedRef.modifyEffect(pending, (items) =>
        items.length === 0
          ? Effect.succeed([undefined, items] as const)
          : send(items).pipe(Effect.as([undefined, []] as const))
      );

      yield* Effect.addFinalizer(() => flush);

      return Flusher.of({
        record: Effect.fn("Flusher.record")(function* record(item: string) {
          const size = yield* SynchronizedRef.modify(pending, (items) => [
            items.length + 1,
            [...items, item],
          ]);

          if (size >= 3) {
            yield* flush;
          }
        }),
      });
    })
  );

it.effect(
  "shutdown redelivers an interrupted batch in order, including earlier calls",
  () =>
    Effect.gen(function* verifyManagedRuntime() {
      const entered = yield* Deferred.make<undefined>();
      const delivered: string[][] = [];
      let attempts = 0;

      const worker = openWorker(
        buffered((batch) =>
          Effect.gen(function* send() {
            attempts += 1;

            if (attempts === 1) {
              yield* Deferred.succeed(entered, undefined);

              return yield* Effect.never;
            }

            delivered.push([...batch]);
          })
        )
      );

      const session = Effect.gen(function* session() {
        expect(yield* worker.submit(["a"])).toEqual(["A"]);
        expect(attempts).toBe(0);
        const job = yield* Effect.forkChild(worker.submit(["b", "c"]));
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(job);
        expect(Exit.hasInterrupts(yield* Fiber.await(job))).toBe(true);
        expect(delivered).toEqual([]);

        return yield* Effect.fail("stop");
      });

      expect(
        yield* Effect.flip(session.pipe(Effect.ensuring(worker.close)))
      ).toBe("stop");
      expect(attempts).toBe(2);
      expect(delivered).toEqual([["A", "B", "C"]]);
    })
);

it.effect(
  "clears delivered items and flushes just the remainder on close",
  () =>
    Effect.gen(function* delivered() {
      const batches: string[][] = [];

      const worker = openWorker(
        buffered((items) =>
          Effect.sync(() => {
            batches.push([...items]);
          })
        )
      );

      const result = yield* worker
        .submit(["a", "b", "c", "d"])
        .pipe(Effect.ensuring(worker.close));

      expect(result).toEqual(["A", "B", "C", "D"]);
      expect(batches).toEqual([["A", "B", "C"], ["D"]]);
    })
);
```
