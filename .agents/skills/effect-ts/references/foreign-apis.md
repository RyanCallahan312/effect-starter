# Foreign API adapters

## Choose the boundary adapter

- Safe synchronous work: `Effect.sync`. May throw: `Effect.try({ try, catch })`.
- Promise or a throw before returning one: `Effect.tryPromise({ try: signal => client.get(url, signal), catch: classify })`. Only a function with positive arity receives the signal. Default parameters, rest parameters and binding can silently break cancellation. Assert the pending provider actually aborts.
- Leave native Effects and yieldable queries unwrapped. Map unknown failures to [typed errors with redacted causes](../SKILL.md#boundary-rules). Share one [retry classifier](./scheduling.md#classify-once) across adapters. Preserve a known typed rejection before checking status or text.

## Callbacks, events, and streams

- One completion: `Effect.callback<A, E>(resume => ...)`. Guard registration itself with `try`/`catch`; translate a synchronous throw with `resume(Effect.fail(classify(error)))`. Return `Effect.sync(cancel)` when the provider supplies a cancellation handle. Test registration failure, late completion and cancellation.
- Many values: `Stream.callback`; scope listener removal to the stream. Use `Stream.fromAsyncIterable` for async iterables or a compatible platform stream adapter.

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
