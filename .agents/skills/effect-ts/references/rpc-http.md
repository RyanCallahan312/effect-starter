# RPC over HTTP and WebSocket

Contents: [Contract and adapters](#contract-and-adapters) · [Readiness and disconnect cleanup](#readiness-and-disconnect-cleanup) · [Ephemeral-port proof](#ephemeral-port-proof)

## 4.2.2 RPC/HTTP Quick Signatures

- Contracts: `Rpc.make(tag, { payload?, success?, error?, stream? })`, `RpcGroup.make(...rpcs)` -> `.toLayer(handlers)`, `RpcTest.makeClient(group)`.
- Server: `RpcServer.toHttpEffect(group)`, `RpcServer.toHttpEffectWebsocket(group)`, `HttpRouter.use`, `HttpRouter.serve`, `BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })`, `HttpServer.HttpServer` (read bound port from `server.address`, never hardcode a port).
- Client: `RpcClient.make(group)`, `RpcClient.layerProtocolHttp({ url })`, `RpcClient.layerProtocolSocket()`, `Socket.layerWebSocket(url)` + `Socket.layerWebSocketConstructorGlobal`, `RpcSerialization.layerNdjson` / `RpcSerialization.layerJson`.

## Contract and adapters

Own schemas, `RpcGroup`, and `Payload`/`Success` helpers in a browser-safe contracts package; only the server supplies handlers. Build `RpcServer.toHttpEffect` and `RpcServer.toHttpEffectWebsocket` **once** in the router layer scope. Keep the client scope open through stream consumption; apply [host/origin/auth checks](./http.md) to both paths before exposing beyond tests.

```ts
import { BunHttpServer } from "@effect/platform-bun";
import { Effect, Layer, Schema, Stream } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import {
  Rpc,
  RpcClient,
  RpcGroup,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";
import { Socket } from "effect/socket";

class Missing extends Schema.TaggedError<
  Missing,
  { readonly brand: unique symbol }
>()("Missing", { id: Schema.String }) {}

export const Catalog = RpcGroup.make(
  Rpc.make("Lookup", {
    payload: { id: Schema.String },
    success: Schema.String,
    error: Missing,
  }),
  Rpc.make("Revisions", { success: Schema.Int, stream: true })
);

type Methods = RpcGroup.Rpcs<typeof Catalog>;

type Method = Rpc.Tag<Methods>;

export type Payload<K extends Method> = Rpc.PayloadConstructor<
  Rpc.ExtractTag<Methods, K>
>;

export type Success<K extends Method> = Rpc.Success<Rpc.ExtractTag<Methods, K>>;

const handlers = Catalog.toLayer({
  Lookup: ({ id }) =>
    Schema.is(Schema.Literal("a"))(id)
      ? Effect.succeed("Atlas")
      : Effect.fail(Missing.make({ id })),
  Revisions: () => Stream.make(1, 2),
});

const routes = HttpRouter.use((router) =>
  Effect.gen(function* registerCatalog() {
    const post = yield* RpcServer.toHttpEffect(Catalog);
    const upgrade = yield* RpcServer.toHttpEffectWebsocket(Catalog);
    yield* router.add("POST", "/rpc", post);
    yield* router.add("GET", "/rpc/ws", upgrade);
  })
).pipe(Layer.provide([handlers, RpcSerialization.layerNdjson]));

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
```

## Readiness and disconnect cleanup

- **Acquire -> replay -> ready -> bind:** Complete storage init and startup replay inside the dependency layer's `Layer.effect` acquisition before `HttpRouter.serve` binds the socket (never fork replay fire-and-forget).
- **Sanitized typed boundary errors:** Never `Effect.orDie` recoverable storage/backend failures in RPC handlers; declare a sanitized, client-safe error variant in the RPC union (preserving domain errors and interruption) so clients/UI reset busy state and allow retries. Force storage failure through the RPC call; assert the wire error, unchanged UI state and successful retry. `Effect.catchTag(..., Effect.die)` has the same failure mode as `orDie`.
- **Scoped stream subscriber cleanup:** Register stream queues/callbacks via `Stream.unwrap` + `Effect.acquireRelease` (or `Stream.ensuring`) so client disconnect/cancellation unregisters and shuts down the queue deterministically:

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

1. Bind on `port: 0` (preserve `0` with `??`) and read the actual `HttpServer.HttpServer` address after binding. Gate startup replay at the server layer and assert listener acquisition does not start while replay is held (and never starts on replay failure).
2. Exercise both HTTP and WebSocket clients on that port, asserting unary results, stream order, and declared typed errors (`Missing`).
3. With two live stream subscribers, cancel the _earlier_ (non-LIFO) subscriber while the second stays open, publish a new event, assert the second receives it, then cancel it down to zero subscribers. Close clients before the server.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { Rpc, RpcGroup, RpcTest } from "effect/rpc";
import { expect } from "vitest";

class Missing extends Schema.TaggedError<
  Missing,
  { readonly brand: unique symbol }
>()("Missing", { id: Schema.String }) {}

const Catalog = RpcGroup.make(
  Rpc.make("Lookup", {
    payload: { id: Schema.String },
    success: Schema.String,
    error: Missing,
  }),
  Rpc.make("Revisions", { success: Schema.Int, stream: true })
);

const handlers = Catalog.toLayer({
  Lookup: ({ id }) =>
    id === "a" ? Effect.succeed("Atlas") : Effect.fail(Missing.make({ id })),
  Revisions: () => Stream.make(1, 2),
});

it.effect("round-trips unary calls, streams, and typed RPC errors", () =>
  Effect.gen(function* checkRpc() {
    const client = yield* RpcTest.makeClient(Catalog);
    expect(yield* client.Lookup({ id: "a" })).toBe("Atlas");
    expect(yield* Stream.runCollect(client.Revisions())).toEqual([1, 2]);
    const failure = yield* Effect.flip(client.Lookup({ id: "unknown" }));
    expect(failure).toBeInstanceOf(Missing);
    expect(failure.id).toBe("unknown");
  }).pipe(Effect.provide(handlers))
);
```
