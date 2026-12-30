# MCP over stdio

Contents: [Registration](#register-capabilities-explicitly) · [Wire proof](#wire-proof)

Use a dedicated process. Stdout belongs exclusively to protocol frames. Route logs, diagnostics and startup notices to stderr; configure the runtime logger as well as application code. Pick protocol adapters supported by both ends. For a parent-owned worker, `onStdinEnd: "interrupt"` cancels outstanding requests on EOF instead of waiting for them to drain.

## Register capabilities explicitly

This local example has one read tool, a resource and a separately enabled mutation. In an RPC adapter capture a scoped, authorized [client](./rpc-http.md) in the handler layer instead of a local `Ref`. Never enumerate an RPC group to register all its methods. A new RPC must grant **no** new tool by default.

```ts
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Effect, Layer, Logger, Ref, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";

const reads = Toolkit.make(
  Tool.make("read_title", {
    parameters: Tool.EmptyParams,
    success: Schema.String,
  }).annotate(Tool.Readonly, true)
);

const writes = Toolkit.make(
  Tool.make("set_title", {
    parameters: Schema.Struct({ title: Schema.NonEmptyString }),
    success: Schema.String,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
);

const registrations = (allowWrites: boolean) =>
  Layer.unwrap(
    Effect.gen(function* registerTitle() {
      const current = yield* Ref.make("Welcome");

      const read = McpServer.toolkit(reads).pipe(
        Layer.provide(reads.toLayer({ read_title: () => Ref.get(current) }))
      );

      const resource = McpServer.resource({
        uri: "catalog://current/title",
        name: "Title",
        mimeType: "text/plain",
        content: Ref.get(current),
      });

      const base = Layer.merge(read, resource);

      if (!allowWrites) {
        return base;
      }

      const write = McpServer.toolkit(writes).pipe(
        Layer.provide(
          writes.toLayer({
            set_title: ({ title }) =>
              Ref.set(current, title).pipe(Effect.as(title)),
          })
        )
      );

      return Layer.merge(base, write);
    })
  );

export const server = (allowWrites = false) =>
  McpServer.layerStdio({
    name: "catalog",
    version: "1.0.0",
    protocols: [McpProtocol.v2025_11_25],
    onStdinEnd: "interrupt",
    registrations: registrations(allowWrites),
  }).pipe(Layer.provide(BunServices.layer));

export const main = (allowWrites: boolean) => {
  BunRuntime.runMain(
    Layer.launch(server(allowWrites)).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError("MCP server failed")
      ),
      Effect.provideService(Logger.LogToStderr, true)
    ),
    { disableErrorReporting: true }
  );
};
```

Use `Tool.EmptyParams` for a no-argument tool. An empty `Schema.Struct({})` can typecheck but fail MCP registration because its JSON Schema lacks an explicit object root.

Call `main` once from the executable. The runtime respects the transport's intentional EOF interruption (exit 0); keep its default reporter off only when the replacement reports failures to stderr. Decide `allowWrites` from trusted startup policy, never tool arguments. Annotations describe behavior to clients; they do not authorize anything. Check caller, object and current permission again at the mutation boundary. Keep per-request identity in MCP middleware rather than capturing a first caller in a shared layer.

## Wire proof

Verify explicit tool registration and `Tool.EmptyParams` schema shape before spawning the stdio transport:

```ts test
import { it } from "@effect/vitest";
import { Effect, Layer, Ref, Schema } from "effect";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { expect } from "vitest";

const reads = Toolkit.make(
  Tool.make("read_title", {
    parameters: Tool.EmptyParams,
    success: Schema.String,
  }).annotate(Tool.Readonly, true)
);

const writes = Toolkit.make(
  Tool.make("set_title", {
    parameters: Schema.Struct({ title: Schema.NonEmptyString }),
    success: Schema.String,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
);

const makeRegistry = (allowWrites: boolean) =>
  Layer.unwrap(
    Effect.gen(function* registerTools() {
      const current = yield* Ref.make("Welcome");

      const readLayer = McpServer.toolkit(reads).pipe(
        Layer.provide(reads.toLayer({ read_title: () => Ref.get(current) }))
      );

      if (!allowWrites) {
        return readLayer;
      }

      const writeLayer = McpServer.toolkit(writes).pipe(
        Layer.provide(
          writes.toLayer({
            set_title: ({ title }) =>
              Ref.set(current, title).pipe(Effect.as(title)),
          })
        )
      );

      return Layer.merge(readLayer, writeLayer);
    })
  ).pipe(Layer.provideMerge(McpServer.McpServer.layer));

it.effect(
  "registers only explicit read tools by default and exposes object params for Tool.EmptyParams",
  () =>
    Effect.gen(function* checkMcpTools() {
      const readOnly = yield* McpServer.McpServer.pipe(
        Effect.provide(makeRegistry(false))
      );

      expect(readOnly.tools.map((entry) => entry.tool.name)).toEqual([
        "read_title",
      ]);

      expect(readOnly.tools[0]?.tool.inputSchema).toMatchObject({
        type: "object",
      });

      const readWrite = yield* McpServer.McpServer.pipe(
        Effect.provide(makeRegistry(true))
      );

      expect(readWrite.tools.map((entry) => entry.tool.name)).toEqual([
        "read_title",
        "set_title",
      ]);
    })
);
```

Spawn the real process, negotiate `initialize` with `2025-11-25`, then send `notifications/initialized`. Assert the exact `tools/list` allowlist and hints, read the resource and call `read_title`. Reject `set_title` by default; in a second opted-in process verify the change through a subsequent read. Parse every stdout line as protocol data. Close stdin with a request blocked on a gate and assert cancellation, finalization and prompt exit. Keep a single [stdout reader](./subprocess-protocols.md) throughout.
