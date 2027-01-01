import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import {
  Effect,
  Exit,
  Fiber,
  Layer,
  Latch,
  Scope,
  PlatformError,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { Socket } from "effect/socket";
import { expect } from "vitest";

import { webSocketPeer } from "#peer";
import { checkpoints } from "#sync";

const services = Layer.merge(
  BunServices.layer,
  Socket.layerWebSocketConstructorGlobal
);

const emit = Effect.fnUntraced(function* emit(
  writer: Socket.Writer,
  early: boolean
) {
  const output = yield* Stdio.Stdio;
  const ack = writer.write("received");

  if (early) {
    yield* ack;
  }

  yield* Stream.run(
    Stream.make("dispatch\n"),
    output.stdout({ endOnDone: false })
  );

  if (!early) {
    yield* ack;
  }
});

const trace = Effect.fnUntraced(function* trace(
  mode: "success" | "failure" | "cancel" | "early"
) {
  const peer = yield* webSocketPeer({
    initial: ["dispatch"],
    replies: { probe: ["pong"] },
  });

  const stdio = yield* Stdio.Stdio;
  const gate = yield* (yield* checkpoints).gate("stdout");
  const lines: (string | Uint8Array)[] = [];

  const client = Effect.gen(function* client() {
    const socket = yield* Socket.makeWebSocket(peer.url);
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    const first = yield* reader.pull;

    const worker = yield* Effect.forkChild(
      emit(writer, mode === "early").pipe(
        Effect.provideService(Stdio.Stdio, {
          ...stdio,
          stdout: () =>
            Sink.forEachWhile((line: string | Uint8Array) =>
              Effect.gen(function* write() {
                lines.push(line);
                yield* gate.enter;

                if (mode === "failure" || mode === "early") {
                  return yield* PlatformError.badArgument({
                    module: "Stdio",
                    method: "stdout",
                  });
                }

                return true;
              })
            ),
        })
      )
    );

    const arrival = yield* gate.observe(worker);

    if (!arrival.entered) {
      return { first, pong: [], exit: arrival.exit, entered: false };
    }

    yield* writer.write("probe");
    const pong = yield* reader.pull;
    yield* mode === "cancel" ? Fiber.interrupt(worker) : gate.release;

    return { first, pong, exit: yield* Fiber.await(worker), entered: true };
  });

  const result = yield* Effect.scoped(client);
  const remote = yield* peer.finish;

  return { ...result, lines, remote };
}, Effect.scoped);

it.live(
  "the peer observes no acknowledgement during blocked, failed or cancelled stdout",
  () =>
    Effect.gen(function* delivery() {
      const cases = [
        ["success", ["probe", "received"]],
        ["failure", ["probe"]],
        ["cancel", ["probe"]],
        ["early", ["received", "probe"]],
      ] as const;

      for (const [mode, received] of cases) {
        const result = yield* trace(mode);
        expect(result.entered).toBe(true);
        expect(result.first).toEqual(["dispatch"]);
        expect(result.pong).toEqual(["pong"]);
        expect(result.lines).toEqual(["dispatch\n"]);
        expect(result.remote).toEqual({ code: 0, stderr: "", received });
        expect(Exit.isSuccess(result.exit)).toBe(mode === "success");
        expect(Exit.hasInterrupts(result.exit)).toBe(mode === "cancel");
        expect(Exit.hasDies(result.exit)).toBe(false);
      }
    }).pipe(Effect.provide(services))
);

it.live(
  "drains backlog and live data over the same socket after a middle reader leaves",
  () =>
    Effect.gen(function* backlog() {
      const peer = yield* webSocketPeer({
        initial: [],
        replies: { barrier: ["ack:1"], "item:2": ["ack:2"] },
      });

      const history = ["item:1", "item:2"];
      const watchers = new Set<Latch.Latch>();

      const subscribe = Effect.fnUntraced(function* subscribe(cursor: number) {
        const changed = yield* Latch.make();
        yield* Effect.acquireRelease(
          Effect.sync(() => watchers.add(changed)),
          () => Effect.sync(() => watchers.delete(changed))
        );
        let pending = false;
        let index = cursor;

        const poll = Effect.sync(() => {
          changed.closeUnsafe();
          const event = history[index];

          if (pending || event === undefined) {
            return;
          }

          pending = true;

          return event;
        });

        const ack = (frame: string | Uint8Array) =>
          Effect.sync(() => {
            if (pending && frame === `ack:${index + 1}`) {
              pending = false;
              index += 1;
            }
          });

        return { changed, poll, ack };
      });

      const slow = yield* subscribe(0);
      const middle = yield* Scope.fork(yield* Effect.scope);
      yield* subscribe(1).pipe(Effect.provideService(Scope.Scope, middle));
      const last = yield* subscribe(2);
      expect(yield* last.poll).toBeUndefined();
      yield* Scope.close(middle, Exit.void);

      yield* Effect.scoped(
        Effect.gen(function* transmit() {
          const socket = yield* Socket.makeWebSocket(peer.url);
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;

          const send = Effect.gen(function* send() {
            const line = yield* slow.poll;

            if (line !== undefined) {
              yield* writer.write(line);
            }
          });

          yield* send;
          history.push("item:3");

          for (const watcher of watchers) {
            yield* watcher.open;
          }

          expect(last.changed.isOpen()).toBe(true);
          expect(yield* last.poll).toBe("item:3");
          yield* send;
          yield* writer.write("barrier");

          for (const ack of ["ack:1", "ack:2"]) {
            const frames = yield* reader.pull;
            expect(frames).toEqual([ack]);
            yield* slow.ack(frames[0]);
            yield* send;
          }
        })
      );
      expect(yield* peer.finish).toEqual({
        code: 0,
        stderr: "",
        received: ["item:1", "barrier", "item:2", "item:3"],
      });
    }).pipe(Effect.provide(services))
);
