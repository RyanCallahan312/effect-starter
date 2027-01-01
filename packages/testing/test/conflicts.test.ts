import { it } from "@effect/vitest";
import { Cache, RcMap, Ref, Semaphore, Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { whilePaused } from "#behavior";

it.effect(
  "refreshes after a delayed conflict even if another writer replaced the entry",
  () =>
    Effect.gen(function* conflicts() {
      const url = "https://version.test/document";

      for (const refresh of [true, false]) {
        const traffic: string[] = [];
        let committed = 4;
        let cached = { version: 1 };

        const client = HttpClient.make((request) =>
          Effect.sync(() => {
            const version = request.headers["if-match"];

            if (request.method === "GET") {
              traffic.push("GET");
            } else {
              traffic.push(`PUT ${version}`);

              if (version !== String(committed)) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(null, { status: 409 })
                );
              }

              committed += 1;
            }

            return HttpClientResponse.fromWeb(
              request,
              Response.json(committed)
            );
          })
        );

        const put = (version: number) =>
          client.execute(
            HttpClientRequest.put(url).pipe(
              HttpClientRequest.setHeader("if-match", String(version))
            )
          );

        const read = client
          .execute(HttpClientRequest.get(url))
          .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Int)));

        const publish = (version: number) => {
          if (version > cached.version) {
            cached = { version };
          }
        };

        const initial = cached;
        const conflict = yield* put(initial.version);
        const competing = yield* put(initial.version);
        expect(competing.status).toBe(409);
        expect(conflict.status).toBe(409);

        const race = yield* whilePaused(
          (hold) =>
            Effect.gen(function* first() {
              cached = { version: yield* read };
              const success = yield* put(cached.version);
              yield* hold;
              publish(
                yield* HttpClientResponse.schemaBodyJson(Schema.Int)(success)
              );
            }),
          Effect.gen(function* delayedConflict() {
            if (refresh || cached === initial) {
              publish(yield* read);
            }

            const retry = yield* put(cached.version);

            if (retry.status === 200) {
              publish(
                yield* HttpClientResponse.schemaBodyJson(Schema.Int)(retry)
              );
            }

            return retry.status;
          })
        );

        expect(race.paused).toBe(true);
        yield* race.exit;
        expect(traffic).toEqual(
          refresh
            ? ["PUT 1", "PUT 1", "GET", "PUT 4", "GET", "PUT 5"]
            : ["PUT 1", "PUT 1", "GET", "PUT 4", "PUT 4"]
        );
        expect(race.observation).toBe(refresh ? 200 : 409);
        expect(cached.version).toBe(refresh ? 6 : 5);
      }
    })
);

it.effect(
  "a second conflict fences the late success even when the cache is empty",
  () =>
    Effect.gen(function* staleReply() {
      const id = "article";

      for (const guard of [true, false]) {
        let version = 1;
        let gets = 0;

        const fetch = Effect.sync(() => {
          gets += 1;

          return version;
        });

        const cache = yield* Cache.make({
          capacity: 1,
          lookup: (_key: string) => fetch,
        });

        const writers = yield* RcMap.make({
          lookup: (_key: string) => Ref.make(0),
        });

        const lock = yield* Semaphore.make(1);
        const initial = yield* Cache.get(cache, id);

        const race = yield* whilePaused(
          (pause) =>
            Effect.gen(function* delayed() {
              const rejected = yield* RcMap.get(writers, id);
              version += 1;
              const reply = version;
              yield* pause;
              yield* lock.withPermits(1)(
                Effect.gen(function* publish() {
                  if (!guard || reply > (yield* Ref.get(rejected))) {
                    yield* Cache.set(cache, id, reply);
                  }
                })
              );

              return reply;
            }),
          Effect.scoped(
            Effect.gen(function* recovery() {
              const rejected = yield* RcMap.get(writers, id);

              const reject = (revision: number) =>
                lock.withPermits(1)(
                  Ref.update(rejected, (prev) => Math.max(prev, revision)).pipe(
                    Effect.andThen(
                      Cache.invalidateWhen(
                        cache,
                        id,
                        (entry) => entry <= revision
                      )
                    )
                  )
                );

              yield* reject(initial);
              const retry = yield* fetch;
              version += 1;
              yield* reject(retry);

              return retry;
            })
          )
        );

        expect(race.paused).toBe(true);
        expect(race.observation).toBe(2);
        expect(yield* race.exit).toBe(2);
        expect(yield* Cache.get(cache, id)).toBe(guard ? 3 : 2);
        expect(gets).toBe(guard ? 3 : 2);
      }
    })
);
