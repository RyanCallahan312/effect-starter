# Scheduling and Retry

Use `Schedule` instead of hand-written sleep loops for retries, repeats, polling, backoff, jitter, and timeouts.

## Core rules

- Retry only an explicit allowlist of transient failures. Prove exact attempts for neighboring excluded codes, unknowns and permanent failures, even if diagnostic text mentions a retryable code.

- `Effect.retry` retries typed failures only (never defects/interruption); `Effect.repeat` repeats successes. The effect runs once before the first schedule step (`Schedule.recurs(3)` = 1 initial run + 3 retries).
- Backoff & bounds: `Schedule.exponential("100 millis").pipe(Schedule.jittered, Schedule.upTo({ times: 4 }))`; `Schedule.spaced` delays after completion, `Schedule.fixed` aligns to cadence; combine via `Schedule.max([...])` (all continue, slowest delay) or `Schedule.min([...])` (any continues, fastest delay).
- Retry **only** classified transient idempotent errors via `Effect.retry({ while: (e) => ..., schedule })`. To honor provider `Retry-After`, pipe into `Schedule.setInputType<Err>()`, `Schedule.modifyDelay(({ input, duration }) => Effect.succeed(Duration.max(duration, retryAfter)))`.
- Use `Effect.timeout` for deadlines, `Effect.delay` for deferred start, `Clock`/`Effect.sleep` (never global timers), and `TestClock` in tests. Reserve `catchCauseIf` strictly for explicit supervision boundaries (never swallow interruption).

```ts test
import { it } from "@effect/vitest";
import { Effect, Number as Num, Ref, Schedule, Schema } from "effect";
import { expect } from "vitest";

class RequestFailed extends Schema.TaggedError<
  RequestFailed,
  { readonly brand: unique symbol }
>()("RequestFailed", { retryable: Schema.Boolean }) {}

it.effect("retries only retryable failures up to the configured bound", () =>
  Effect.gen(function* checkRetry() {
    const attempts = yield* Ref.make(0);

    const transient = Effect.gen(function* attempt() {
      const count = yield* Ref.updateAndGet(attempts, Num.increment);

      if (count < 3) {
        return yield* RequestFailed.make({ retryable: true });
      }

      return "ok";
    }).pipe(
      Effect.retry({
        while: (error) => error.retryable,
        schedule: Schedule.recurs(3),
      })
    );

    expect(yield* transient).toBe("ok");
    expect(yield* Ref.get(attempts)).toBe(3);

    const permanentAttempts = yield* Ref.make(0);

    const permanent = Ref.update(permanentAttempts, Num.increment).pipe(
      Effect.andThen(RequestFailed.make({ retryable: false })),
      Effect.retry({
        while: (error) => error.retryable,
        schedule: Schedule.recurs(3),
      }),
      Effect.flip
    );

    expect((yield* permanent).retryable).toBe(false);
    expect(yield* Ref.get(permanentAttempts)).toBe(1);
  })
);
```
