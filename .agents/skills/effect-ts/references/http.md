# HTTP clients and servers

Contents: [Server](#choose-a-server) · [Sockets](#websockets) · [Client](#choose-a-client) · [Rules](#rules)

## Choose a server

- Bun: `HttpRouter` (`effect/http`) or `HttpApi` (`effect/http-api`) with `HttpRouter.serve` and `BunHttpServer.layer({ hostname, port })` from `@effect/platform-bun`. Set `idleTimeout` on public servers. For tests, bind `127.0.0.1:0` and read `(yield* HttpServer.HttpServer).address` after acquisition.
- Workers: build once via `HttpRouter.toWebHandler(HttpRouter.addAll(routes), { disableLogger: true, routerConfig: FindMyWay.strictConfig, middleware })`. Export `fetch`. Reject unsupported methods before dispatch (`405` + `Allow`, including implicit HEAD); map `RouteNotFound` to `404`; set `Cache-Control: no-store`.
- Malformed path escapes can miss even a wildcard route. If the API promises a validation error, check the raw segment with `decodeURIComponent` in `Effect.try` inside the outer `middleware` option **before** routing. Keep unrelated 404s. Test invalid bytes, valid escapes and the response media type.
- Validate before mutating. For strict UTF-8, decode the raw bytes: `request.text` can silently insert U+FFFD. Apply the transport's size limit before buffering.

```ts test
import { it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { expect } from "vitest";

class InvalidText extends Schema.TaggedError<
  InvalidText,
  { readonly brand: unique symbol }
>()("InvalidText", { cause: Schema.Redacted(Schema.Unknown) }) {}

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.String));

const read = Effect.fn("Body.read")(function* read(
  request: HttpServerRequest.HttpServerRequest
) {
  const bytes = yield* request.arrayBuffer;

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: (cause) => InvalidText.make({ cause: Redacted.make(cause) }),
  });

  return yield* decode(text);
});

const post = (body: string | Uint8Array<ArrayBuffer>) =>
  read(
    HttpServerRequest.fromWeb(
      new Request("https://api.example.test", { method: "POST", body })
    )
  );

it.effect(
  "distinguishes invalid bytes from a literal replacement character",
  () =>
    Effect.gen(function* checkBody() {
      expect(yield* post('"�"')).toBe("�");
      const error = yield* Effect.flip(post(new Uint8Array([34, 128, 34])));
      expect(error).toBeInstanceOf(InvalidText);
    })
);
```

## WebSockets

[Loopback delivery controls](../../../../packages/testing/test/delivery.test.ts): prove the peer sees no acknowledgement during blocked, failed or cancelled output. Close an older reader, reset the survivor to idle before a commit and observe its own wake-up. Hold credit across a live append and drain the backlog on that same socket.

Validate Host (including port) and exact Origin **before** dispatch or upgrade. Ignore forwarded headers from untrusted peers. Reject violations with `403` and `Cache-Control: no-store`. On same-origin GETs check fetch metadata. CORS does not protect WebSockets. On Bun, `upgradeWith` cannot set custom `101` headers.

- `const socket = yield* request.upgrade` on the server. Client: `yield* Socket.makeWebSocket(url)` with `Socket.layerWebSocketConstructorGlobal` (`effect/socket`). Keep `yield* socket.reader` and `yield* socket.writer` in the same connection scope. `yield* reader.pull` returns a nonempty batch; `yield* writer.write(text)` sends one frame.
- For credit-based delivery, a batch of acknowledgements can release only frames already outstanding when it arrived. Bound each backlog and track cursors per connection. For invalid cursors assert the actual upgrade status or documented close code.
- Test invalid and coalesced acknowledgements. Disconnect during replay in both subscriber orders; publish to the survivor. Block the output write and use a protocol round trip to rule out an early acknowledgement. Close while the final write is blocked and reject success if the acknowledgement cannot be sent. Also deliver a live message after replay. Size limits include the encoded envelope: test a large legal frame with an outstanding event.

## Choose a client

Use `HttpClient.HttpClient` with immutable `HttpClientRequest` values. Allowlist outbound headers; never forward incoming cookies or authorization by default. `HttpClient.filterStatusOk` treats non-2xx as errors. Decode once via `HttpClientResponse.schemaBodyJson`, `schemaJson` or `schemaNoBody`.

- `HttpClient.retryTransient({ retryOn: "errors-and-responses", times: 3, schedule })` only for idempotent requests. Set `times`: unbounded by default. `Retry-After` sets a minimum delay; cap with `Schedule.while(HttpClient.retryAfterAtMost(max))`. For narrower policies specify allowed statuses. Test adjacent excluded statuses, a transport failure, and a malformed 200 body. Assert exact calls, delays and the typed error. After `409`/`412` use `Cache.invalidate` or `Cache.refresh` before re-evaluating. Guard all per-key publications against older replies, including successful writes. Delay a success until a competing retry succeeds **or conflicts again**. An empty cache still needs protection against a rejected version. See [cache controls](./caching.md#policy).
- `HttpClient.withRateLimiter({ limiter, window, limit, key, times })` uses `RateLimiter` from `effect/persistence`; set a finite retry count.

## Rules

- For exact positive integer fields, send raw fractions that round to integers and valid integral exponent forms. A parsed JS number has lost the token. Bound the body and check `context.source` before conversion in a supported JSON reviver; see [executable HTTP input checks](../../../../packages/testing/test/numbers.test.ts).

Own auth, decoding and retry policy in named adapter operations. Keep HTTP calls outside database transactions. Use [redacted boundary errors](../SKILL.md#boundary-rules), `Schema.RedactedFromValue` for secrets on decode. Never log or encode raw credentials.

```ts test
import { it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

const Health = Schema.Struct({ status: Schema.Literal("ok") });

const checkHealth = Effect.fn("Health.check")(function* checkHealth() {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

  const response = yield* client.execute(
    HttpClientRequest.get("https://api.example.test/health").pipe(
      HttpClientRequest.accept("application/json")
    )
  );

  return yield* HttpClientResponse.schemaBodyJson(Health)(response);
});

it.effect("sends explicit Accept headers and decodes ok JSON responses", () =>
  Effect.gen(function* verifyClient() {
    const seenAccept: string[] = [];

    const stubClient = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          seenAccept.push(request.headers["accept"] ?? "");

          return HttpClientResponse.fromWeb(
            request,
            new Response('{"status":"ok"}', {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          );
        })
      )
    );

    const body = yield* checkHealth().pipe(Effect.provide(stubClient));
    expect(body).toEqual({ status: "ok" });
    expect(seenAccept).toEqual(["application/json"]);
  })
);
```
