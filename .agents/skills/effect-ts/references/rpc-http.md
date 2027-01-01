# RPC over HTTP and WebSocket

Contents: [Contract and adapters](#contract-and-adapters) · [Disconnect cleanup](#readiness-and-disconnect-cleanup) · [Network proof](#ephemeral-port-proof)

## Contract and adapters

Keep schemas, `RpcGroup` and derived types in a browser-safe package. Keep the service's caller convention separate from the wire record. For one optional on/off flag on a no-argument list, `list(includeHidden = false)` can send `{ includeHidden }`. Check omitted, false and true across storage and transport. Handlers belong on the server. Build both HTTP effects once in the router scope. Apply [host, origin and auth checks](./http.md#websockets) before exposing either route beyond tests.

[Executable serialized RPC control](../../../../packages/testing/test/storage.test.ts): suppress a real SQLite write, assert a declared error through the client, inspect state from a new connection and retry. For a mounted UI also check the alert and re-enabled controls.

Declare a safe wire error for recoverable storage failures. Both `Effect.orDie` and `Effect.catchTag(..., Effect.die)` bypass typed recovery and can leave controls disabled. Preserve domain errors, defects and interruption separately. This example injects a read failure through the handler; only `Unavailable` reaches the caller.

```ts test
import { BunHttpServer } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, Layer, Redacted, Schema, Stream } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import {
  Rpc,
  RpcClient,
  RpcGroup,
  RpcSerialization,
  RpcServer,
  RpcTest,
} from "effect/rpc";
import { Socket } from "effect/socket";
import { expect } from "vitest";

class Missing extends Schema.TaggedError<
  Missing,
  { readonly brand: unique symbol }
>()("Missing", { id: Schema.String }) {}

class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()("Unavailable", {}) {}

export const Catalog = RpcGroup.make(
  Rpc.make("Lookup", {
    payload: { id: Schema.String },
    success: Schema.String,
    error: Schema.Union([Missing, Unavailable]),
  }),
  Rpc.make("Revisions", { success: Schema.Int, stream: true })
);

type Methods = RpcGroup.Rpcs<typeof Catalog>;

type Method = Rpc.Tag<Methods>;

export type Payload<K extends Method> = Rpc.PayloadConstructor<
  Rpc.ExtractTag<Methods, K>
>;

export type Success<K extends Method> = Rpc.Success<Rpc.ExtractTag<Methods, K>>;

class ReadFailed extends Schema.TaggedError<
  ReadFailed,
  { readonly brand: unique symbol }
>()("ReadFailed", { cause: Schema.Redacted(Schema.Unknown) }) {}

const handlers = (
  read: (id: string) => Effect.Effect<string, Missing | ReadFailed>
) =>
  Catalog.toLayer({
    Lookup: ({ id }) =>
      read(id).pipe(Effect.catchTag("ReadFailed", () => Unavailable.make({}))),
    Revisions: () => Stream.make(1, 2),
  });

const lookup = (id: string) =>
  Schema.is(Schema.Literal("a"))(id)
    ? Effect.succeed("Atlas")
    : Effect.fail(Missing.make({ id }));

const routes = HttpRouter.use((router) =>
  Effect.gen(function* registerCatalog() {
    const post = yield* RpcServer.toHttpEffect(Catalog);
    const upgrade = yield* RpcServer.toHttpEffectWebsocket(Catalog);
    yield* router.add("POST", "/rpc", post);
    yield* router.add("GET", "/rpc/ws", upgrade);
  })
).pipe(Layer.provide([handlers(lookup), RpcSerialization.layerNdjson]));

export const server = HttpRouter.serve(routes).pipe(
  Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))
);

export const http = (url: string) =>
  RpcClient.layerProtocolHttp({ url }).pipe(
    Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson])
  );

export const websocket = (url: string) =>
  RpcClient.layerProtocolSocket().pipe(
    Layer.provide([
      Socket.layerWebSocket(url).pipe(
        Layer.provide(Socket.layerWebSocketConstructorGlobal)
      ),
      RpcSerialization.layerNdjson,
    ])
  );

it.effect("round-trips unary calls, streams, and typed RPC errors", () =>
  Effect.gen(function* checkRpc() {
    const client = yield* RpcTest.makeClient(Catalog);
    expect(yield* client.Lookup({ id: "a" })).toBe("Atlas");
    expect(yield* Stream.runCollect(client.Revisions())).toEqual([1, 2]);
    const failure = yield* Effect.flip(client.Lookup({ id: "unknown" }));
    expect(failure).toBeInstanceOf(Missing);
    expect(failure).toMatchObject({ id: "unknown" });
  }).pipe(Effect.provide(handlers(lookup)))
);

it.effect("sends a safe declared failure for a storage error", () =>
  Effect.gen(function* checkUnavailable() {
    const client = yield* RpcTest.makeClient(Catalog);
    const error = yield* Effect.flip(client.Lookup({ id: "a" }));
    expect(error).toEqual(Unavailable.make({}));
    expect(error).not.toHaveProperty("cause");
  }).pipe(
    Effect.provide(
      handlers(() => ReadFailed.make({ cause: Redacted.make("private path") }))
    )
  )
);
```

## Readiness and disconnect cleanup

Complete startup replay inside `Layer.effect` before binding. For streaming, scope registration to the stream. Remove the exact subscriber on completion, failure or disconnect.

```ts
import { Effect, Queue, Ref, Stream } from "effect";

export const subscribeRevisions = (
  subscribers: Ref.Ref<ReadonlySet<Queue.Queue<number>>>
) =>
  Stream.unwrap(
    Effect.acquireRelease(
      Effect.gen(function* registerSubscriber() {
        const queue = yield* Queue.bounded<number>(16);
        yield* Ref.update(subscribers, (set) => new Set([...set, queue]));

        return queue;
      }),
      (queue) =>
        Ref.update(subscribers, (set) => {
          const next = new Set(set);
          next.delete(queue);

          return next;
        }).pipe(Effect.andThen(Queue.shutdown(queue)))
    ).pipe(Effect.map((queue) => Stream.fromQueue(queue)))
  ).pipe(Stream.withSpan("Revisions.subscribe"));
```

## Ephemeral-port proof

`RpcTest` exercises handlers in memory. For the transport:

1. Hold replay with a known stored item. Assert binding waits and never starts on failure. Release that gate and read the item through each real transport on the same running server. Bind `127.0.0.1` with `port: 0` (preserve `0` with `??`). Read `(yield* HttpServer.HttpServer).address` after binding.
2. Use `yield* RpcClient.make(Catalog)` with each protocol layer. Keep client scopes open for stream consumption. Check unary calls, stream order and typed failures. Fail a real write; verify the UI restores controls, preserves data and can retry.
3. Disconnect each of two subscribers first in separate tests. Assert one remains, publish, receive on the survivor and close it. Check zero subscribers before stopping the server.
