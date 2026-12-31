# Streams

A `Stream<A, E, R>` is lazy and pull-based; a `run*` destructor starts acquisition, demand, and finalization. Keep data streaming to the consumer boundary. Use [scheduling](./scheduling.md) for repeated effects with no emitted values.

## Sources, transforms, and destructors

- **Sources:** `fromEffect`, `fromIterable`, `fromAsyncIterable`, `fromEffectSchedule`, `fromSchedule`, `paginate` (terminate with `Option.none()`, reject non-advancing cursors), `callback` (bounded `bufferSize`, register/unregister in `Effect.acquireRelease`), `fromQueue`, `fromPubSub`.
- **Transforms:** `map`/`filter`, `mapEffect` (preserves order unless `unordered: true`), `flatMap`, `decodeText`, `splitLines`, `pipeThroughChannel`, `mapError`/`catchTag`/`catch`. Never pass `"unbounded"` concurrency for remote/untrusted input.
- **Destructors:** `runForEach`, `runDrain`, `runFold`/`runFoldEffect`, `runCollect` (guard with `Stream.take` first), `run(sink)`. Use `Effect.timeout` for overall deadlines (`Stream.timeout` only detects idle gaps).

## Backpressure, fan-out, and tracing

Test two capacities through the public operation. Count demand with a slow subscriber held. Include in-flight pulls and chunk sizes. A helper tested in isolation can hide a fixed capacity passed by its caller.

- **Buffering:** `Stream.buffer({ capacity, strategy: "suspend" })` (default lossless; use `"dropping"`/`"sliding"` only when loss is product semantics).
- **Fan-out:** `const [left, right] = yield* src.pipe(Stream.broadcastN({ n: 2, capacity, strategy: "suspend" }))` inside `Effect.scoped` (returns `Effect<TupleOf<N, Stream<A, E>>, never, Scope | R>`; consume all branches concurrently); `Stream.broadcast` (with optional `replay`) for late joiners; `Stream.share` for overlapping shared upstream.
- **Push callback:** `Stream.callback<A, E, R>((queue) => Effect.acquireRelease(subscribe(queue), unsubscribe), { bufferSize })` where `queue` is `Queue.Queue<A, E | Cause.Done>` (emit via `Queue.offer(queue, a)`, finish via `Queue.end(queue)`, fail via `Queue.failCause(queue, cause)`).
- **Lifecycle & tracing:** run long-lived consumers via `Effect.forkScoped` in their owning Layer; end queues gracefully (`Queue.end`) and drain before failing pending callers ([subprocess-protocols.md](./subprocess-protocols.md)). Attach definition-site `Stream.withSpan("Domain.stream")` on lazy pipelines. Reserve `catchCauseIf` for explicit supervision boundaries.

```ts test
import { it } from "@effect/vitest";
import { Effect, Number as Num, Option, Ref, Stream } from "effect";
import { expect } from "vitest";

it.effect("pulls paginated pages lazily and stops at Stream.take", () =>
  Effect.gen(function* checkPagination() {
    const pagesFetched = yield* Ref.make(0);

    const pages = Stream.paginate(0, (cursor) =>
      Ref.update(pagesFetched, Num.increment).pipe(
        Effect.as([
          [`page-${cursor}`],
          cursor < 5 ? Option.some(cursor + 1) : Option.none(),
        ] as const)
      )
    );

    const collected = yield* pages.pipe(Stream.take(2), Stream.runCollect);

    expect(collected).toEqual(["page-0", "page-1"]);
    expect(yield* Ref.get(pagesFetched)).toBe(2);
  })
);
```
