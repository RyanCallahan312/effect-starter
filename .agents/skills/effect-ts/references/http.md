# HTTP Clients and Servers

Contents: [Server](#choose-a-server) · [Client](#choose-a-client) · [Rules](#rules)

## Choose a server

- **Bun apps (`apps/*`):** use `HttpRouter` (`effect/http`) or `HttpApi` (`effect/http-api`), compose with `HttpRouter.serve`, provide `BunHttpServer.layer({ hostname, port })` from `@effect/platform-bun` (defaults to `idleTimeout: 0`; set explicit `idleTimeout` for public servers).
- **Cloudflare Workers:** build once via `HttpRouter.toWebHandler(HttpRouter.addAll(routes), { disableLogger: true, routerConfig: FindMyWay.strictConfig, middleware })`, export `handler` as `fetch`, reject unsupported methods with `405` + `Allow` before dispatch (so `HEAD` does not fall back to `GET`), map `RouteNotFound` to `404`, set `Cache-Control: no-store`.

## Choose a client

- Use `HttpClient.HttpClient` (never global `fetch`): build immutable `HttpClientRequest` with explicit header allowlist + `HttpClientRequest.accept(...)` (never copy inbound `host`/`cookie`/`authorization`/forwarding headers), execute, filter/classify status (`HttpClient.filterStatusOk` when non-2xx fails), then decode once via `HttpClientResponse.schemaBodyJson` / `schemaJson` / `schemaNoBody`.
- **Retries & rate limiting:** `HttpClient.retryTransient({ retryOn: "errors-and-responses", times: 3, schedule })` (always bound `times`/schedule—unbounded by default!) only for idempotent requests; `Retry-After` headers on transient responses or status errors automatically set the minimum delay before the next attempt (cap long server delays with `Schedule.while(HttpClient.retryAfterAtMost(max))`). For narrower policies use an explicit status allowlist and prove neighboring 5xx codes get one attempt. For `409`/`412` conflicts, `Cache.invalidate(cache, key)` or `Cache.refresh(cache, key)` uncached before re-evaluating. For client pacing, `HttpClient.withRateLimiter({ limiter, window, limit, key, times })` with `RateLimiter` from `effect/persistence` (`times` finite non-negative integer).
- **4.2.2 Quick Signatures:** `HttpClient.make((req) => Effect.succeed(HttpClientResponse.fromWeb(req, new Response(body, { status, headers }))))` for stubbed test layers; `HttpClientRequest.get(url).pipe(HttpClientRequest.accept("application/json"), HttpClientRequest.setHeader("x-...", value))`.

## Rules

- Keep request construction, auth, decoding, error mapping, and retries inside named `Effect.fn` adapter operations; never hold a DB transaction across a network call.
- Wrap all secrets/tokens/credentials in `Redacted.make` / `Schema.Redacted` (`Schema.RedactedFromValue` on decode, `Schema.Redacted(Schema.Unknown)` for error causes); never log or JSON-encode raw secrets.
- **Host/Origin & WebSockets:** require exact Host (including port) and exact Origin scheme/host/port allowlist before dispatch and **before** WebSocket upgrade (`403` + `Cache-Control: no-store` on violation; check fetch metadata on same-origin GETs; ignore untrusted forwarding headers; CORS does not protect WS). On Bun, custom `101` headers via `upgradeWith` fail—finish handshake checks before upgrading and keep upgraded sockets in the request scope.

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
