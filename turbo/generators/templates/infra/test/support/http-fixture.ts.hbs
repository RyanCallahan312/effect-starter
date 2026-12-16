import { Effect, Layer, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

// Keep the real request builder, redirect policy and cancellation signal.
// Only the response comes from the test.
export const httpFixture = (send: (request: Request) => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url, signal) =>
      Effect.serviceOption(FetchHttpClient.RequestInit).pipe(
        Effect.map((init) => {
          const options = Option.getOrUndefined(init);
          const headers = new Headers(options?.headers);

          for (const [key, value] of Object.entries(request.headers)) {
            headers.set(key, value);
          }

          const response = send(
            new Request(url.href, {
              redirect: options?.redirect ?? "follow",
              method: request.method,
              headers,
              signal,
            })
          );

          return HttpClientResponse.fromWeb(request, response);
        })
      )
    )
  );
