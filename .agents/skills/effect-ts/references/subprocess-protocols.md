# Subprocess protocols

Contents: [Process](#process-and-admission) · [Frames](#strict-frames) · [Shutdown](#shutdown-and-tests)

## Process and admission

- `ChildProcess.make(cmd, args, { stdin: "pipe", stdout: "pipe", stderr: "inherit", forceKillAfter: "1 second" })` from `effect/process`. `yield* spawner.spawn(cmd)` returns a scoped handle. Consume stdout once; drain stderr when piped.
- Use one stdin writer. Queue `{ id, frame }` with a bounded queue; include `\n` in each frame. Treat `false` from `Queue.offer` as closed. Immediately before transmission, claim the ID in the pending map and skip cancelled entries. Once claimed, cancellation cannot recall bytes.
- Share `yield* Semaphore.make(limit)`. `sem.withPermit(send(request))` covers admission through reply. With `Effect.acquireUseRelease`, register a fresh ID and `Deferred` in a pending map before enqueueing, await the reply, then remove the entry even on cancellation.
- Dispatch replies independently of permits. Settle the matching waiter with `Deferred.succeed`. Unknown and repeated IDs change no counts. At capacity one, cancel a queued request, [drain the executor](../../testing/references/effect-native-and-concurrency.md#behavior-probes) and assert nothing was sent. Send another request and check its reply.

## Strict frames

`Stream.decodeText` may substitute U+FFFD. For strict newline framing, split bytes before decoding. A complete earlier value must reach the dispatcher even if a later frame in that pull fails. The example handles JSON strings, bounds each frame and accepts CRLF via JSON whitespace. Map decoder, schema and pipe errors at the protocol boundary.

```ts test
import { it } from "@effect/vitest";
import { Effect, Redacted, Schema, Stream } from "effect";
import { expect } from "vitest";

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.String));

const capacity = 4096;

class InvalidFrame extends Schema.TaggedError<
  InvalidFrame,
  { readonly brand: unique symbol }
>()("InvalidFrame", {
  reason: Schema.Literals(["overflow", "truncated", "utf-8"]),
  cause: Schema.optional(Schema.Redacted(Schema.Unknown)),
}) {}

const readFrames = Effect.fn("Protocol.readFrames")(function* readFrames<E, R>(
  input: Stream.Stream<Uint8Array, E, R>,
  deliver: (value: string) => Effect.Effect<void>
) {
  const frame = new Uint8Array(capacity);

  const decoder = new TextDecoder("utf-8", { fatal: true });

  let size = 0;

  yield* Stream.runForEach(
    input,
    Effect.fnUntraced(function* consume(chunk) {
      for (const byte of chunk) {
        if (byte === 10) {
          const bytes = frame.subarray(0, size);

          const line = yield* Effect.try({
            try: () => decoder.decode(bytes),
            catch: (cause) =>
              InvalidFrame.make({
                reason: "utf-8",
                cause: Redacted.make(cause),
              }),
          });

          yield* deliver(yield* decode(line));

          size = 0;
        } else if (size === capacity) {
          return yield* InvalidFrame.make({ reason: "overflow" });
        } else {
          frame[size] = byte;
          size += 1;
        }
      }
    })
  );

  if (size > 0) {
    return yield* InvalidFrame.make({ reason: "truncated" });
  }
});

it.effect(
  "delivers split UTF-8 before a malformed frame in the same pull",
  () =>
    Effect.gen(function* checkFrames() {
      const received: string[] = [];

      const input = Stream.make(
        new Uint8Array([34, 195]),
        new Uint8Array([169, 34, 13, 10, 34, 128, 34, 10])
      );

      const error = yield* Effect.flip(
        readFrames(input, (s) =>
          Effect.sync(() => {
            received.push(s);
          })
        )
      );

      expect(error).toMatchObject({ reason: "utf-8" });
      expect(received).toEqual(["é"]);
    })
);

const read = (n: number) =>
  readFrames(Stream.make(new Uint8Array(n)), () => Effect.void);

it.effect("rejects oversize and unterminated frames", () =>
  Effect.gen(function* checkLimits() {
    expect(yield* Effect.flip(read(capacity))).toMatchObject({
      reason: "truncated",
    });
    expect(yield* Effect.flip(read(capacity + 1))).toMatchObject({
      reason: "overflow",
    });
  })
);
```

## Shutdown and tests

Register the terminal signal directly on the owner scope before starting the supervisor. A fork into a closing scope may never run its body. Race admission and outstanding requests against that signal. Observe reader, writer and `handle.exitStatus` even if stdout stays open.

Test closure **during startup**: block the injected spawn, close its owner, release spawn. Opening must fail or the returned client's next request must settle as closed. Check handle release as well.

1. On failure, exit or scope close, stop admission (`Queue.shutdown(outbound)`). Allow a bounded drain via `Fiber.await(reader).pipe(Effect.timeoutOption(deadline))`. For queued replies, `Queue.end(inbound)` drains; `Queue.shutdown` discards. Wait for dispatch before failing unresolved callers.
2. Terminate the child **concurrently** with interrupting the writer: Bun stdin teardown can require child exit. Set `forceKillAfter` on spawn and `handle.kill`. Await all owned fibers.
3. Fake with `ChildProcessSpawner.make`, `makeHandle`, `ProcessId`, `ExitCode` and `Data.taggedEnum<ChildProcessSpawner.ExitStatus>()` ([complete handle](./platform.md#rules)). Test a blocked sink and a child ignoring graceful termination. Queue separate stdout pulls before close or exit, including an unanswered sibling. Assert all complete replies, failure of the sibling and no late writes.

```ts test
import { it } from "@effect/vitest";
import { Deferred, Effect, Option } from "effect";
import { expect } from "vitest";

export const finishTurn = Effect.fn("Protocol.finishTurn")(function* finishTurn(
  turn: Deferred.Deferred<string, "PrematureEOF">
) {
  if (Option.isNone(yield* Deferred.poll(turn))) {
    yield* Deferred.fail(turn, "PrematureEOF");
  }

  return yield* Deferred.await(turn);
});

it.effect("preserves a settled turn and fails an unsettled turn on EOF", () =>
  Effect.gen(function* checkTurnSettlement() {
    const settled = yield* Deferred.make<string, "PrematureEOF">();
    expect(yield* Deferred.succeed(settled, "done")).toBe(true);
    expect(yield* Deferred.succeed(settled, "duplicate")).toBe(false);
    expect(yield* finishTurn(settled)).toBe("done");

    const pending = yield* Deferred.make<string, "PrematureEOF">();
    expect(yield* Effect.flip(finishTurn(pending))).toBe("PrematureEOF");
  })
);
```
