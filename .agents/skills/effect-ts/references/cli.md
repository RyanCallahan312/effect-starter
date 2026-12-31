# Thin CLI adapters

Contents: [Command and parser](#command-and-parser) · [Real CLI proof](#real-cli-proof)

## Command and parser

For machine output, keep stdout empty on errors, including parser failures. In 4.2.2 route `InvalidInvocation` via `CliOutput.Presenter` for both entry points; leave explicit help/version intact.

Import the group and literal schema from [shared contracts](./rpc-http.md). The first declarations stand in for those imports. Only the entry point chooses a transport. The command receives a scoped client and formats a single response; it owns no retry, validation or persistence policy.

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
import { CliOutput, Command, Flag } from "effect/cli";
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

const fixture = Api.toLayer({
  Summary: ({ region }) =>
    Effect.succeed({ count: { north: 3, south: 8 }[region] }),
});

it.effect(
  "routes parsed flags through the RPC and prints only a JSON record",
  () =>
    Effect.gen(function* checkSummary() {
      const client = yield* RpcTest.makeClient(Api);
      yield* runWith(["--region", "south"]).pipe(
        Effect.provideService(Client, client)
      );
      expect(yield* TestConsole.logLines).toEqual(['{"count":8}']);
      expect(yield* TestConsole.errorLines).toEqual([]);
    }).pipe(Effect.provide([fixture, TestConsole.layer, BunServices.layer]))
);

it.effect("rejects invalid flags without writing usage to stdout", () =>
  Effect.gen(function* invalidRegion() {
    const client = yield* RpcTest.makeClient(Api);

    const failure = yield* runWith(["--region", "unknown"]).pipe(
      Effect.provideService(Client, client),
      Effect.flip
    );

    expect(failure).toBeDefined();
    expect(yield* TestConsole.logLines).toEqual([]);
    expect((yield* TestConsole.errorLines).length).toBeGreaterThan(0);
  }).pipe(Effect.provide([fixture, TestConsole.layer, BunServices.layer]))
);
```

Provide `live(url)` and the Bun platform services at `src/main.ts`. Use `Command.run` for process argv; call `runWith(["--region", "north"])` with a test layer for parser/handler tests. Keep failures typed through the command: at the process edge translate usage, `Unavailable` and transport errors to distinct safe diagnostics on stderr and nonzero exit statuses. Don't print a successful JSON envelope on failure. For stdin mode, bound input size, decode once using the contract codec and reject conflicting flags.

## Real CLI proof

Run the built entry with Bun via a scoped [child process](./platform.md) against an isolated port-0 RPC fixture. Pass its bound URL through the same config path as production. Drain stdout and stderr concurrently, then inspect exit:

- Valid `--region north`: assert the received request, exit `0`, one schema-decodable JSON record with the fixture count, and empty stderr.
- Unknown region: nonzero usage exit, no RPC invocation. Also check `--help` lists exactly the contract choices and does not need a live server.
- Typed service failure and disconnected server: check the distinct exit policies, no success record and no credentials in either output.
