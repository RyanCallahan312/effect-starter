# Runtime and Observability

Run effects at process or framework boundaries, not in domain logic or services.

## Choose

- `ManagedRuntime.make(AppLive)` for workers, batch processors, framework callbacks, or any runtime that executes work across multiple calls and must flush scoped finalizers cleanly on shutdown (`runtime.runPromise` + `runtime.dispose()` at the boundary; in tests, use `runtime.contextEffect` + `runtime.disposeEffect` to satisfy `strict/no-manual-runner`).
- `BunRuntime.runMain(program)` / `BunRuntime.runMain(Layer.launch(AppLive))` from `@effect/platform-bun` for thin `src/main.ts` CLI/server process entrypoints.
- Return the effect to `it.effect` / `it.live` in tests; see the [testing skill](../../testing/SKILL.md).

## Rules

- [Compose layers](./services-layers.md#build-and-compose-layers) once and follow the [repository rules](../SKILL.md#repository-rules) for platform services and randomness.
- Pair named `Effect.fn` operations with `Stream.withSpan("Domain.stream")` on lazy pipelines at tracing boundaries; annotate spans/logs with bounded identifiers and redact secrets/unbounded payloads.
- Do not impose application tracing or runtime ownership on library consumers.
- Use `effect/observability` for built-in Otlp modules (`@effect/opentelemetry` is not installed).

```ts test
import { it } from "@effect/vitest";
import { Context, Effect, Layer, ManagedRuntime, Stream } from "effect";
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

it.live(
  "runs traced batches and flushes scoped finalizers on ManagedRuntime dispose",
  () =>
    Effect.gen(function* verifyManagedRuntime() {
      const flushed: string[] = [];
      const pending: string[] = [];

      const layer = Layer.effect(
        Flusher,
        Effect.gen(function* makeFlusher() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              flushed.push(...pending.splice(0));
            })
          );

          return {
            record: (item) =>
              Effect.sync(() => {
                pending.push(item);
              }),
          };
        })
      );

      const runtime = ManagedRuntime.make(layer);
      const context = yield* runtime.contextEffect;

      const out = yield* checkBatch(["a1", "b2"]).pipe(
        Effect.provideContext(context)
      );

      yield* runtime.disposeEffect;

      expect(out).toEqual(["A1", "B2"]);
      expect(flushed).toEqual(["A1", "B2"]);
    })
);
```
