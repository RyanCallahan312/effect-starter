import { Effect, Fiber, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { resolveBun } from "#bun";
import { isolatedTestEnv, scopedTestDir } from "#env";
import { checkpoints } from "#sync";

const Frames = Schema.Array(Schema.String);

const Script = Schema.Struct({
  initial: Frames,
  replies: Schema.Record(Schema.String, Frames),
});

const Port = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 })
);

const driver = `
const script = await Bun.file("script.json").json();
const received = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request, server) {
    if (!server.upgrade(request)) return new Response(null, { status: 400 });
  },
  websocket: {
    open(socket) {
      for (const frame of script.initial) socket.send(frame);
    },
    message(socket, frame) {
      if (typeof frame !== "string") throw Error("Expected text frames");
      received.push(frame);
      if (Object.hasOwn(script.replies, frame)) {
        for (const reply of script.replies[frame]) socket.send(reply);
      }
    },
    close() {
      console.log(JSON.stringify(received));
      server.stop(true);
    },
  },
});
console.log(server.port);
`;

/** One loopback text connection. Close the client scope before collecting the trace. */
export const webSocketPeer = Effect.fn("Testing.webSocketPeer")(
  function* webSocketPeer(script: typeof Script.Type) {
    const cwd = yield* scopedTestDir();
    const env = yield* isolatedTestEnv(cwd);
    const bun = yield* resolveBun();
    const fs = yield* FileSystem.FileSystem;
    const sync = yield* checkpoints;

    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Script))(
      script
    );

    yield* fs.writeFileString(`${cwd}/script.json`, encoded);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const child = yield* spawner.spawn(
      ChildProcess.make(bun, ["-e", driver], { cwd, env })
    );

    const errors = yield* Effect.forkScoped(
      child.stderr.pipe(Stream.decodeText(), Stream.mkString)
    );

    const pull = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.toPull
    );

    const [line] = yield* sync.watchdog("peer listening", pull);
    const port = yield* Schema.decodeEffect(Schema.fromJsonString(Port))(line);

    const finish = Effect.gen(function* finish() {
      const [trace] = yield* pull;

      const received = yield* Schema.decodeEffect(
        Schema.fromJsonString(Frames)
      )(trace);

      const code = yield* child.exitCode;

      const stderr = yield* Fiber.join(errors);

      return { received, code, stderr };
    });

    return {
      url: `ws://127.0.0.1:${port}`,
      finish: sync.watchdog("peer closed", finish),
    };
  }
);
