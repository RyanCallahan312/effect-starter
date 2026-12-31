# Thin CLI adapters

Contents: [Command and parser](#command-and-parser) · [Real CLI proof](#real-cli-proof)

## Command and parser

Use `Command.run` for argv and `Command.runWith` for tests. For machine output, route `InvalidInvocation` to stderr via `CliOutput.Presenter` on both paths. Keep explicit help/version intact. Map failures to public codes with `Effect.catchTags` or `Match.tagsExhaustive`. `formatErrors` can echo inputs; use a fixed diagnostic for sensitive arguments.

Import the group and literal schema from [shared contracts](./rpc-http.md). Here they are local. Provide `live(url)` and Bun services at the entry point. Keep policy in the service.

```ts test
import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import {
  Console,
  Context,
  Effect,
  flow,
  Layer,
  Predicate,
  Schema,
} from "effect";
import { CliError, CliOutput, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import {
  Rpc,
  RpcClient,
  RpcGroup,
  RpcSerialization,
  RpcTest,
} from "effect/rpc";
import { TestConsole } from "effect/testing";
import { expect } from "vitest";

const Region = Schema.Literals(["north", "south"]);
const Report = Schema.Struct({ count: Schema.Natural });

const Api = RpcGroup.make(
  Rpc.make("Summary", {
    payload: { region: Region },
    success: Report,
    error: Schema.Literal("Unavailable"),
  })
);

const makeClient = RpcClient.make(Api);

class Client extends Context.Service<
  Client,
  Effect.Success<typeof makeClient>
>()("reports/Client") {
  static readonly make = makeClient;
  static readonly layer = Layer.effect(this, this.make);
}

export const live = (url: string) =>
  Client.layer.pipe(
    Layer.provide(RpcClient.layerProtocolHttp({ url })),
    Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson])
  );

const encode = Schema.encodeEffect(Schema.fromJsonString(Report));

const summary = Command.make(
  "summary",
  {
    region: Flag.Literals("region", Region.literals),
  },
  ({ region }) =>
    Client.use((client) => client.Summary({ region })).pipe(
      Effect.flatMap(encode),
      Effect.flatMap((line) => Console.log(line))
    )
);

const diagnostics = Effect.provideService(CliOutput.Presenter, {
  present: (event) =>
    Predicate.isTagged(event, "InvalidInvocation")
      ? CliOutput.Formatter.use((formatter) =>
          Console.error(formatter.formatErrors(event.errors))
        )
      : CliOutput.defaultPresenter.present(event),
});

export const runWith = flow(
  Command.runWith(summary, { version: "1.0.0" }),
  diagnostics
);

export const program = Command.run(summary, { version: "1.0.0" }).pipe(
  diagnostics
);

const fixture = (calls: string[]) =>
  Api.toLayer({
    Summary: ({ region }) =>
      Effect.sync(() => {
        calls.push(region);

        return { count: { north: 3, south: 8 }[region] };
      }),
  });

it.effect(
  "routes parsed flags through the RPC and prints only a JSON record",
  () =>
    Effect.gen(function* checkSummary() {
      const calls: string[] = [];

      const client = yield* RpcTest.makeClient(Api).pipe(
        Effect.provide(fixture(calls))
      );

      yield* runWith(["--region", "south"]).pipe(
        Effect.provideService(Client, client)
      );
      expect(calls).toEqual(["south"]);
      expect(yield* TestConsole.logLines).toEqual(['{"count":8}']);
      expect(yield* TestConsole.errorLines).toEqual([]);
    }).pipe(Effect.provide([TestConsole.layer, BunServices.layer]))
);

it.effect(
  "rejects invalid flags without calling the service or writing stdout",
  () =>
    Effect.gen(function* invalidRegion() {
      const calls: string[] = [];

      const client = yield* RpcTest.makeClient(Api).pipe(
        Effect.provide(fixture(calls))
      );

      const failure = yield* runWith(["--region", "unknown"]).pipe(
        Effect.provideService(Client, client),
        Effect.flip
      );

      expect(failure).toBeInstanceOf(CliError.ShowHelp);
      expect(calls).toEqual([]);
      expect(yield* TestConsole.logLines).toEqual([]);
      expect((yield* TestConsole.errorLines).join("")).toContain("--region");
    }).pipe(Effect.provide([TestConsole.layer, BunServices.layer]))
);
```

## Real CLI proof

Spawn the documented entry with a scoped [child process](./platform.md). Use a real file or port-0 fixture via production config. Drain both pipes concurrently.

- Assert exit, exact stdout and stderr separately. Decode each JSON line. Check `--help` works offline. Distinguish usage, typed service failure and disconnection; keep credentials out of diagnostics.
- For stored jobs, run two different IDs, reopen in a new process, replay the first and verify both. Inject a [write failure](./sqlite.md#transactions-and-units-of-work) after partial progress, prove absence and reuse the ID.
- For a finite [socket](./http.md#websockets) reader, witness the final acknowledgement at the peer before exit. Cover premature close.
