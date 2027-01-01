# Caching and Memoization

Contents: [Policy](#policy) · [Shared work](#shared-work)

## Policy

If a conflict requires a fresh read, another caller replacing a cache entry says nothing about its freshness. [Delay the conflict](../../../../packages/testing/test/conflicts.test.ts) across a competing refresh and commit. Assert a new GET even if a concurrent PUT populated the cache. Check the retry uses the GET version.

Serialize the entire read/modify/publish operation per key or atomically guard every publication by revision. Invalidation alone cannot stop an older successful response. Also reject the refreshed retry, then deliver the older success for that rejected version. The next read must miss. For monotonic revisions, share the highest rejected version across overlapping writers (`RcMap` + scoped `Ref`); update it and check it under the same publication lock. For serialized writes check the second request waits.

Use `Effect.cached` or `Effect.cachedWithTTL` for one value. For keyed lookups choose `Cache.make({ lookup, capacity, timeToLive })` (fixed TTL) or `Cache.makeWith(lookup, { capacity, timeToLive(exit, key) })`. Keep capacity finite. Both cache failures by default. Set zero TTL for transient failures and degraded results; short negative TTL only for stable misses. See `Cache.invalidate`, `Cache.refresh`, `Cache.has`.

- Create the cache and acquire clients once in the owning Layer. Capture the provider in `make` and call its method directly. Even with construction-time requirements, the caller's context can override services on a miss. The cache owns values; the Layer closes clients.
- `Cache.get` shares work while an entry remains present. LRU pressure can evict pending work. For strict deduplication, give each caller a scoped lease on the same `RcMap` fiber. Leaving releases one lease; the last release interrupts the work. Bound distinct concurrent lookups separately with a shared semaphore.
- For real batch endpoints use `Effect.request` with `RequestResolver`. Otherwise prefer bounded `Effect.forEach`.

## Shared work

```ts test
import { it } from "@effect/vitest";
import {
  Cache,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  RcMap,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

class Directory extends Context.Service<
  Directory,
  { readonly find: (key: string) => Effect.Effect<string> }
>()("app/Directory") {}

const make = Effect.gen(function* makeResolver() {
  const directory = yield* Directory;

  const cache = yield* Cache.makeWith((key: string) => directory.find(key), {
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value !== "" ? "1 minute" : Duration.zero,
  });

  const active = yield* RcMap.make({
    lookup: (key: string) => Effect.forkScoped(Cache.get(cache, key)),
  });

  return {
    resolve: Effect.fn("Resolver.resolve")((key: string) =>
      RcMap.get(active, key).pipe(Effect.flatMap(Fiber.join), Effect.scoped)
    ),
  };
});

export class Resolver extends Context.Service<
  Resolver,
  Effect.Success<typeof make>
>()("app/Resolver") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}

it.effect("keeps the original provider and never caches a fallback", () =>
  Effect.gen(function* verifyOwner() {
    const calls: string[] = [];

    const resolver = yield* make.pipe(
      Effect.provideService(Directory, {
        find: (key) =>
          Effect.sync(() => {
            calls.push(key);

            return key;
          }),
      })
    );

    const first = yield* resolver.resolve("a").pipe(
      Effect.provideService(Directory, {
        find: () => Effect.succeed("other"),
      })
    );

    expect(first).toBe("a");
    yield* TestClock.adjust("59999 millis");
    expect(yield* resolver.resolve("a")).toBe("a");
    expect(calls).toEqual(["a"]);
    yield* TestClock.adjust("1 milli");
    expect(yield* resolver.resolve("a")).toBe("a");
    expect(yield* resolver.resolve("")).toBe("");
    expect(yield* resolver.resolve("")).toBe("");
    expect(calls).toEqual(["a", "a", "", ""]);
  })
);

it.effect("keeps the second waiter across eviction and cancellation", () =>
  Effect.gen(function* verifyWaiting() {
    const started = yield* Deferred.make<undefined>();
    const reply = yield* Deferred.make<string>();
    const calls: string[] = [];

    const resolver = yield* make.pipe(
      Effect.provideService(Directory, {
        find: Effect.fn("Directory.find")(function* find(key: string) {
          calls.push(key);

          if (key === "slow") {
            yield* Deferred.succeed(started, undefined);

            return yield* Deferred.await(reply);
          }

          return key;
        }),
      })
    );

    const first = yield* Effect.forkChild(resolver.resolve("slow"));
    yield* Deferred.await(started);
    expect(yield* resolver.resolve("other")).toBe("other");

    const second = yield* Effect.forkChild(resolver.resolve("slow"), {
      startImmediately: true,
    });

    yield* Fiber.interrupt(first);
    yield* Deferred.succeed(reply, "ok");
    expect(yield* Fiber.join(second)).toBe("ok");
    expect(calls).toEqual(["slow", "other"]);
  })
);

it.effect("interrupts the provider when the last caller leaves", () =>
  Effect.gen(function* lastCaller() {
    const started = yield* Deferred.make<undefined>();
    const stopped = yield* Deferred.make<undefined>();

    const resolver = yield* make.pipe(
      Effect.provideService(Directory, {
        find: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
          ),
      })
    );

    const caller = yield* Effect.forkChild(resolver.resolve("new"));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(caller);
    expect(yield* Deferred.isDone(stopped)).toBe(true);
  })
);
```
