# MCP over stdio

Contents: [Registration](#register-capabilities-explicitly) · [Wire proof](#wire-proof)

Run in a dedicated process: **stdout belongs exclusively to MCP protocol frames**. Route all logs/diagnostics to stderr (`Effect.provideService(Logger.LogToStderr, true)` + `{ disableErrorReporting: true }` on `BunRuntime.runMain` once your `Effect.tapCause` logs non-interrupt causes to stderr). Set `onStdinEnd: "interrupt"` on `McpServer.layerStdio({ name, version, protocols: [McpProtocol.v2025_11_25], onStdinEnd: "interrupt", registrations })` so EOF cancels in-flight requests cleanly and exits `0`.

## Register capabilities explicitly

- **Never enumerate an RPC group** to auto-register tools; expose an explicit allowlist of tools/resources. Capture a scoped, authorized [RPC client](./rpc-http.md) in the handler layer.
- Use `Tool.EmptyParams` for zero-argument tools (an empty `Schema.Struct({})` can fail MCP JSON Schema registration).
- Decide `allowWrites` from trusted startup policy/config—never from tool arguments or client annotations (`Tool.Readonly` / `Tool.Destructive` are hints, not authorization). Keep per-request identity in MCP middleware, never captured in a shared layer.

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

## Wire proof

Spawn the real stdio process with a single [stdout reader](./subprocess-protocols.md), negotiate `initialize` (`2025-11-25`) + `notifications/initialized`, assert the exact `tools/list` allowlist and hints, parse every stdout line as protocol JSON, verify write tools are rejected by default (even with caller-supplied permissions) and succeed only when explicitly enabled, and assert stdin EOF cancels a gated in-flight request and exits cleanly.
