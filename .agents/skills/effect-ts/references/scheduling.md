# Scheduling and retry

Retry typed failures only for idempotent work. `Effect.repeat` repeats successes. `Schedule.recurs(3)` permits four attempts including the first. `Schedule.exponential("100 millis").pipe(Schedule.jittered, Schedule.upTo({ times: 4 }))` adds bounded backoff. `Schedule.max([...])` waits for the slowest and needs all to continue; `Schedule.min([...])` takes the fastest and needs only one.

## Classify once

A typed permanent rejection wins even if a diagnostic contains a transient HTTP status. Otherwise prefer the provider's structured status. When a legacy provider sends only `Error.message`, accept its complete documented format, including supported reason phrases and metadata. Ignore incidental digits, previous attempts and unknowns. Redact the original at ingress. Test both the Promise and callback paths, including synchronous throws.

Here the text protocol permits a maintenance reference in parentheses. The retry guard sees only the classification.

```ts test
import { it } from "@effect/vitest";
import { Effect, Number as Num, Ref, Schedule, Schema } from "effect";
import { expect } from "vitest";

class RequestFailed extends Schema.TaggedError<
  RequestFailed,
  { readonly brand: unique symbol }
>()("RequestFailed", { retryable: Schema.Boolean }) {}

const unavailable = /^HTTP 503 Service Unavailable(?: \([^()\r\n]+\))?$/u;

const classify = (message: string, status?: number) =>
  RequestFailed.make({
    retryable:
      status === undefined ? unavailable.test(message) : status === 503,
  });

it.effect("recovers on the last attempt and respects a permanent status", () =>
  Effect.gen(function* checkRetry() {
    const attempt = Effect.fn("Request.attempt")(function* attempt(
      failure: RequestFailed,
      succeedAt: number
    ) {
      const calls = yield* Ref.make(0);

      const result = yield* Ref.updateAndGet(calls, Num.increment).pipe(
        Effect.flatMap((n) =>
          n === succeedAt ? Effect.succeed("ok") : Effect.fail(failure)
        ),
        Effect.retry({
          while: (error) => error.retryable,
          schedule: Schedule.recurs(2),
        }),
        Effect.catchTag("RequestFailed", (error) =>
          Effect.succeed(error.retryable)
        )
      );

      return [yield* Ref.get(calls), result];
    });

    const message = "HTTP 503 Service Unavailable (ref=42)";

    expect(yield* attempt(classify(message), 3)).toEqual([3, "ok"]);
    expect(yield* attempt(classify("offline", 503), 4)).toEqual([3, true]);
    expect(yield* attempt(classify(message, 403), 2)).toEqual([1, false]);
    expect(yield* attempt(classify(`${message}; denied`), 2)).toEqual([
      1,
      false,
    ]);
    expect(yield* attempt(classify("unknown"), 2)).toEqual([1, false]);
  })
);
```

## Timing

`Schedule.spaced` delays after completion; `Schedule.fixed` aligns to cadence. For `Retry-After` use `Schedule.setInputType<Err>()` and `Schedule.modifyDelay(({ input, duration }) => Effect.succeed(Duration.max(duration, retryAfter)))`. For [HTTP clients](./http.md#choose-a-client), test a failed request as well as a failed response. Use `Effect.timeout` for deadlines, `Effect.delay` to defer and [virtual time](../../testing/SKILL.md) in tests.
