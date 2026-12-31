# Subprocess protocols

Use for long-lived child processes exchanging multiplexed NDJSON over pipes. Keep one stdout reader, one stdin writer, and one dispatcher settling pending `Deferred` waiters.

## 4.2.2 Subprocess Quick Signatures

- `ChildProcess.make(cmd, args, { stdin: "pipe", stdout: "pipe", stderr: "inherit" | "pipe" })`, `ChildProcessSpawner.ChildProcessSpawner` (`spawner.spawn(cmd)` returns scoped handle with `stdin: Sink`, `stdout: Stream`, `stderr: Stream`, `exitCode`, `kill`).
- Test doubles: `ChildProcessSpawner.make(() => Effect.succeed(ChildProcessSpawner.makeHandle({ pid: ChildProcessSpawner.ProcessId(1), exitCode, exitStatus, isRunning, kill, stdin: Sink.drain, stdout, stderr, all: Stream.empty, getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void) })))`, `ChildProcessSpawner.ExitCode(n)`, `Data.taggedEnum<ChildProcessSpawner.ExitStatus>()`.
- Framing & queues: `Queue.bounded<T, E | Cause.Done>(cap)`, `Queue.end(q)` (drain), `Queue.shutdown(q)` (close), `Stream.fromQueue(q)`, `Stream.runIntoQueue(q)`, `Semaphore.make(n)`.

## Protocol example

```ts
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  HashMap,
  Layer,
  Number as Num,
  Option,
  Queue,
  Redacted,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { Cause } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const Id = Schema.Int.pipe(Schema.brand("RequestId"));

const encode = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Id, query: Schema.String }))
);

const Reply = Schema.Struct({ id: Id, value: Schema.String });
const decode = Schema.decodeEffect(Schema.fromJsonString(Reply));

class ProtocolError extends Schema.TaggedError<
  ProtocolError,
  { readonly brand: unique symbol }
>()("ProtocolError", { cause: Schema.Redacted(Schema.Unknown) }) {}

const failed = (cause: unknown) =>
  ProtocolError.make({ cause: Redacted.make(cause) });

const make = Effect.gen(function* makeClient() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const handle = yield* spawner.spawn(
    ChildProcess.make("worker", [], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    })
  );

  const empty = HashMap.empty<
    typeof Id.Type,
    Deferred.Deferred<string, ProtocolError>
  >();

  const pending = yield* Ref.make(empty);
  const next = yield* Ref.make(0);
  const permits = yield* Semaphore.make(8);

  const inbound = yield* Queue.bounded<
    typeof Reply.Type,
    ProtocolError | Cause.Done
  >(64);

  const outbound = yield* Queue.bounded<string, Cause.Done>(64);

  const close = Effect.fn("Protocol.close")(function* close(
    reason: ProtocolError
  ) {
    yield* Queue.shutdown(outbound);
    const waiters = yield* Ref.getAndSet(pending, empty);
    yield* Effect.forEach(
      HashMap.values(waiters),
      (waiter) => Deferred.fail(waiter, reason),
      { concurrency: 1, discard: true }
    );
  });

  const reader = handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((line) => decode(line), { concurrency: 1 }),
    Stream.mapError(failed),
    Stream.runIntoQueue(inbound)
  );

  const writer = Stream.fromQueue(outbound).pipe(
    Stream.encodeText,
    Stream.run(handle.stdin),
    Effect.matchEffect({
      onFailure: (cause) => Queue.fail(inbound, failed(cause)),
      onSuccess: () => Effect.void,
    })
  );

  const dispatch = Effect.fn("Protocol.dispatch")(function* dispatch(
    reply: typeof Reply.Type
  ) {
    const waiter = HashMap.get(yield* Ref.get(pending), reply.id);

    if (Option.isSome(waiter)) {
      yield* Deferred.succeed(waiter.value, reply.value);
    }
  });

  const dispatcher = Stream.fromQueue(inbound).pipe(
    Stream.runForEach(dispatch),
    Effect.matchEffect({
      onFailure: close,
      onSuccess: () => close(failed("Premature EOF")),
    })
  );

  const writerFiber = yield* Effect.forkDetach(writer);
  const readerFiber = yield* Effect.forkDetach(reader);
  const dispatcherFiber = yield* Effect.forkDetach(dispatcher);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* shutdown() {
      yield* Queue.shutdown(outbound);
      // Why: bounded drain lets reader/dispatcher flush buffered complete frames before teardown.
      yield* Fiber.await(readerFiber).pipe(Effect.timeoutOption("50 millis"));
      yield* Queue.end(inbound);
      yield* Fiber.await(dispatcherFiber).pipe(
        Effect.timeoutOption("50 millis")
      );
      // Why: run child termination concurrently with writer interruption so backpressured Bun stdin cannot deadlock close.
      yield* Effect.all(
        [
          handle.kill().pipe(Effect.ignore),
          Fiber.interrupt(writerFiber),
          Fiber.interrupt(readerFiber),
          Fiber.interrupt(dispatcherFiber),
        ],
        { concurrency: "unbounded", discard: true }
      );
      yield* close(failed("Scope closed"));
    })
  );

  const send = Effect.fn("Protocol.send")(function* send(query: string) {
    const id = Id.make(yield* Ref.updateAndGet(next, Num.increment));
    const line = yield* encode({ id, query });
    const reply = yield* Deferred.make<string, ProtocolError>();

    return yield* Effect.acquireUseRelease(
      Ref.update(pending, (map) => HashMap.set(map, id, reply)),
      () =>
        Effect.gen(function* wait() {
          const accepted = yield* Queue.offer(outbound, `${line}\n`);

          if (!accepted) {
            return yield* failed("Worker closed");
          }

          return yield* Deferred.await(reply);
        }),
      () => Ref.update(pending, (map) => HashMap.remove(map, id))
    );
  });

  return {
    request: Effect.fn("Protocol.request")((query: string) =>
      permits.withPermit(send(query))
    ),
  };
});

export class ProtocolClient extends Context.Service<
  ProtocolClient,
  Effect.Success<typeof make>
>()("app/ProtocolClient") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
```

## Rules

- Consume `handle.stdout` once; inherit/ignore/drain `handle.stderr` so pipes never stall.
- **Strict UTF-8 & newline framing:** split raw `Uint8Array` stdout bytes on `0x0a` (`\n`, stripping optional `\r`) **before** decoding each complete frame with `new TextDecoder("utf-8", { fatal: true })` (retaining incomplete trailing bytes across chunks; never decode a whole multi-line chunk first, or invalid UTF-8 in line 2 will erase a complete valid line 1 in the same read). Fail any nonempty unterminated trailing buffer at EOF as malformed/truncated, and test valid line + invalid UTF-8 inside one combined chunk.
- Register the one-shot `Deferred` before writing and remove it via `Effect.acquireUseRelease`. Guard in-flight capacity with `Semaphore.withPermit` around `send`, never inside reply dispatch; ignore unknown/duplicate IDs without releasing permits (verify under cap `1`).
- End/fail `inbound` after producer exit and drain buffered replies via `Stream.fromQueue` before failing remaining waiters. On scope close or early exit, stop outbound admission first, then give the reader/dispatcher a **bounded drain** (never a single `Effect.yieldNow`!) so multiple buffered stdout pulls finish settling before failing remaining unsettled waiters—test separate stdout pulls where the last pull is buffered before close/exit alongside an unanswered sibling even if stdout stays open.
- **Bun backpressured stdin teardown:** interrupting a blocked `Stream.run(handle.stdin)` waits for the child to exit, which deadlocks a sequential `Layer.effect` scope if `writer` tears down before `spawner.spawn`'s finalizer kills the child. After the bounded reply drain, run `handle.kill()` **concurrently** with interrupting the stdin writer (e.g., `Effect.all([handle.kill().pipe(Effect.ignore), Fiber.interrupt(writerFiber), ...], { concurrency: "unbounded" })`) before joining, and test with a fake stdin sink whose interruption finalizer awaits child termination. Own handle/queues/fibers in the `Layer.effect` scope (no inner `Effect.scoped`).
- Use `Deferred.poll` after drain to check settlement without parallel boolean flags:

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
