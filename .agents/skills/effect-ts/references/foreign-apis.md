# Foreign API Adapters

Contents: [Adapter choice](#choose-the-boundary-adapter) · [Lifecycle and tests](#callbacks-events-and-streams)

Keep the adapter small: translate failure, cancellation, and lifetime once, then keep the feature Effect-native.

## Choose the Boundary Adapter

| Foreign API | Use |
| --- | --- |
| Cannot throw | `Effect.sync` |
| May throw synchronously | `Effect.try({ try, catch })` |
| Returns a Promise or may throw before returning one | `Effect.tryPromise({ try, catch })` |
| Reports one callback result | `Effect.callback` |
| Reports many values | `Stream.callback` |

Normalize unknown failures immediately using the [boundary error rules](../SKILL.md#boundary-rules).

Pass a unary function such as `try: async (signal) => await client.get(url, signal)` to `Effect.tryPromise`. In 4.2.2, a zero-arity function gets no signal. Binding a method with a default or rest parameter can silently reduce its arity to zero. Interrupt a pending request and check that the provider's signal aborted as well as the fiber. Leave Effect-native APIs and yieldable queries unwrapped.

## Callbacks, Events, and Streams

Use `Effect.callback` for a single completion and return the foreign cancellation finalizer when one exists. Guard synchronous registration work inside `Effect.callback` so an exception thrown before registration completes translates to a redacted typed error rather than escaping as an unredacted defect, and test that path directly. Use `Stream.callback` for repeated values; acquire the listener in stream scope and remove it when that scope closes. Do not let a listener, timer, or subscription outlive its Effect scope.

Classify structured `status`/`code` first. Accept text only under an unambiguous provider format. Conflicting, historical or unknown statuses fail closed: test a permanent denial mentioning an earlier transient response and assert a single call.

Use `Stream.fromAsyncIterable` for async iterables. For Node, Bun, and Web native streams, use an installed, compatible platform adapter. Translate foreign errors at this edge instead of exposing `unknown` downstream.

```ts test
import { once } from "node:events";

import { it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Redacted, Schema } from "effect";
import { expect } from "vitest";

class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("RequestError", {
  url: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

it.effect("aborts pending I/O even with a defaulted signal parameter", () =>
  Effect.gen(function* checkAbort() {
    const started = yield* Deferred.make<AbortSignal>();

    const client = {
      async get(_url: string, signal = new AbortController().signal) {
        Deferred.doneUnsafe(started, Effect.succeed(signal));
        await once(signal, "abort");

        return "late reply";
      },
    };

    const url = "https://example.test";

    const load = Effect.tryPromise({
      try: async (signal) => await client.get(url, signal),
      catch: (cause) => RequestError.make({ url, cause: Redacted.make(cause) }),
    });

    const fiber = yield* Effect.forkChild(load);
    const signal = yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(signal.aborted).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
  })
);

const fetchLabel = (url: string, response: Response) =>
  Effect.tryPromise({
    try: response.json.bind(response),
    catch: (cause) => RequestError.make({ url, cause: Redacted.make(cause) }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.String)),
    Effect.mapError((cause) =>
      Schema.is(RequestError)(cause)
        ? cause
        : RequestError.make({ url, cause: Redacted.make(cause) })
    )
  );

it.effect("normalizes promise rejections into a redacted tagged error", () =>
  Effect.gen(function* checkAdapter() {
    const ok = yield* fetchLabel(
      "https://example.test",
      new Response('"ready"')
    );

    expect(ok).toBe("ready");

    const failure = yield* fetchLabel(
      "https://example.test",
      new Response("{")
    ).pipe(Effect.flip);

    expect(failure).toBeInstanceOf(RequestError);
    expect(Redacted.isRedacted(failure.cause)).toBe(true);
  })
);
```
