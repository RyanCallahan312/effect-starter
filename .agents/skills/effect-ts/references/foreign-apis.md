# Foreign API Adapters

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

```ts
import { Effect, Redacted, Schema } from "effect";

class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("RequestError", {
  url: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

type RequestSignal = Parameters<Parameters<typeof Effect.promise>[0]>[0];

declare const request: (url: string, signal: RequestSignal) => Promise<string>;

export const response = Effect.tryPromise({
  try: request.bind(null, "https://example.test"),
  catch: (cause) =>
    RequestError.make({
      url: "https://example.test",
      cause: Redacted.make(cause),
    }),
});
```

Use `tryPromise` even if an API claims it cannot reject. Pass its supplied `AbortSignal` to cancellation-aware APIs. Do not wrap an Effect-native API or yieldable query builder.

## Callbacks, Events, and Streams

Use `Effect.callback` for a single completion and return the foreign cancellation finalizer when one exists. Guard synchronous registration work inside `Effect.callback` so an exception thrown before registration completes translates to a redacted typed error rather than escaping as an unredacted defect, and test that path directly. Use `Stream.callback` for repeated values; acquire the listener in stream scope and remove it when that scope closes. Do not let a listener, timer, or subscription outlive its Effect scope.

When classifying foreign failures into transient vs. permanent typed errors for retry policy, inspect structured fields (`status`, `code`) first; if falling back to message text, match only explicit HTTP/status syntax—never bare numeric substrings that can collide with business IDs (for example an account number preceding `HTTP 401`)—and default ambiguous errors to non-retryable.

Use `Stream.fromAsyncIterable` for async iterables. For Node, Bun, and Web native streams, use an installed, compatible platform adapter. Translate foreign errors at this edge instead of exposing `unknown` downstream.

```ts test
import { it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import { expect } from "vitest";

class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("RequestError", {
  url: Schema.String,
  cause: Schema.Redacted(Schema.Unknown),
}) {}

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
