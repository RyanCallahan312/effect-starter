# Service composition and lifetimes

Contents: [Topic factories & plugins](#topic-factories-plugins-and-optional-capabilities) · [Stored callbacks](#dependencies-of-a-stored-callback) · [Handler registration](#layers-that-register-handlers)

## Topic factories, plugins, and optional capabilities

- **Topic factories:** parameterize `Effect.acquireRelease(PubSub.bounded<T>(64), PubSub.shutdown)` per schema with a unique package-qualified `Context.Service` key. Provide the topic layer **once** around both publishers and subscribers (separate provisions allocate separate channels), and decode unknown inputs before `PubSub.publish`.
- **Layer plugins:** keep operations dependent on the service interface and choose concrete implementations at the app boundary via `Layer.unwrap(Config.Boolean(...).pipe(Effect.map(...)))`. Provision stateful providers outside request loops so acquisition and release each run once per runtime.
- **Ordered optional capabilities:** probe negotiated routes with `Effect.serviceOption(route)` in preference order and fail with a typed `NoRoute` error when none match. Never fall back to a second route after an ambiguous/unconfirmed delivery attempt unless both providers share deduplication.

## Dependencies of a stored callback

`Effect.context<R>()` captures the entire runtime context (including the registration `Scope`). Always narrow captured services with `Context.pick(...)` and wrap each invocation in a fresh `Effect.scoped` so per-call resources close on completion or interruption instead of leaking until registration shutdown.

```ts test
import { it } from "@effect/vitest";
import { Context, Deferred, Effect, Fiber, Number as Num, Ref } from "effect";
import type { Scope } from "effect";
import { expect } from "vitest";

type Write = (event: string) => Effect.Effect<void>;

type Open = () => Effect.Effect<Write, never, Scope.Scope>;

class AuditFiles extends Context.Service<AuditFiles, Open>()(
  "hooks/AuditFiles"
) {}

const record = Effect.fn("Audit.record")(function* record(event: string) {
  const open = yield* AuditFiles;
  const write = yield* open();
  yield* write(event);
});

export const bindAudit = Effect.fn("Audit.bind")(function* bindAudit() {
  const context = yield* Effect.context<AuditFiles>();
  const files = Context.pick(AuditFiles)(context);

  return (event: string) =>
    record(event).pipe(Effect.provideContext(files), Effect.scoped);
});

it.effect("each completed or interrupted hook closes its writer", () =>
  Effect.gen(function* checkRelease() {
    const releases = yield* Ref.make(0);
    const started = yield* Deferred.make<string>();

    const write: Write = (event) =>
      event === "blocked"
        ? Deferred.succeed(started, event).pipe(Effect.andThen(Effect.never))
        : Effect.void;

    const open = Effect.fn("AuditFiles.open")(function* open() {
      return yield* Effect.acquireRelease(Effect.succeed(write), () =>
        Ref.update(releases, Num.increment)
      );
    });

    const hook = yield* bindAudit().pipe(
      Effect.provideService(AuditFiles, open)
    );

    yield* hook("created");
    expect(yield* Ref.get(releases)).toBe(1);
    const running = yield* Effect.forkChild(hook("blocked"));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(running);
    expect(yield* Ref.get(releases)).toBe(2);
  })
);
```

## Layers that register handlers

Give each runtime/test its own `Registry` service (`Layer.effect` allocating a fresh `Map` inside `make`—never a module-level map). Register plugin handlers with `Layer.effectDiscard` + `Effect.acquireRelease` that atomically checks duplicates (failing with a typed `DuplicateHandler` error) and unregisters on scope close (using an ownership token if hot replacement is supported).
