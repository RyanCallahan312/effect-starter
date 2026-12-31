# Installed Effect 4 API Reference

Follow the [source priority](../SKILL.md#source-rule): use `bun run lookup-api Effect.forEach Stream.map --limit 1` for compact signatures. Qualified names stay in their module. `--module <subpath>` can search an entire directory, e.g. `--module effect/sql/SqlClient afterCommit withTransaction`. Use `FileSystem.File.Info.mode` for a nested member, `WorkflowEngine.WorkflowEngine.deferredResult` for a service method, or `BunHttpServer.layer` for `@effect/platform-bun`. Read the matched symbol: a prefix or substring may find a related name if the exact API is absent. Limits apply per name. Missing names fail the command. Matches remain on stdout; stderr can include `Try:` examples for common migrations.

## Effect 4.2.2 Export-Path Map

| Need | Public import |
| --- | --- |
| Core schemas & codecs | `import { Schema } from "effect"` |
| Variants, models, compilers | `VariantSchema`, `Model`, `SchemaCompiler`, `SchemaAOTCompiler`, `SchemaJITCompiler` from `effect/schema` |
| SQL statements & row codecs | `SqlClient`, `SqlSchema`, `Migrator`, `SqlError` from `effect/sql` |
| RPC contracts & transports | `Rpc`, `RpcGroup`, `RpcClient`, `RpcServer`, `RpcSerialization`, `RpcTest` from `effect/rpc` |
| HTTP client, router, server | `HttpClient`, `HttpRouter`, `HttpServer` from `effect/http` |
| CLI parsing & dispatch | `Command`, `Flag`, `Argument` from `effect/cli` |
| AI tools & MCP | `Tool`, `Toolkit`, `McpProtocol`, `McpServer`, `Chat`, `LanguageModel`, `Decision` from `effect/ai` |
| Workflows & cluster | `Workflow`, `Activity`, `WorkflowEngine`, `DurableClock`, `DurableDeferred` from `effect/workflow`; `Entity`, `TestRunner`, `ShardingConfig`, `ClusterWorkflowEngine` from `effect/cluster` |
| UI logic, HTML host, kit | `Component`, `Command`, `Subscription`, `UiSchema` from `effect/ui`; `Html`, `BrowserHost`, `HtmlSubscription` from `effect/ui/html`; `Button`, `Dialog`, `ToggleGroup` from `effect/ui/kit` |

## Locked Toolchain Pins

- Effect: `effect@4.2.2`, `@effect/vitest@4.2.2`, `@effect/platform-bun@4.2.2` (root `catalog:effect` pins `4.2.2`; keep pure libraries dependent only on `effect`).
- Runtime & tests: `bun@1.5.0`, `vitest@5.1.2`.
- Compiler: `tsrs@7.1.0` with `@effect/tsgo@0.79.0` (select via `bun run typecheck`).
- Lint & format: `oxlint@1.99.0` (type-aware via `tsrs-lint`), `@rc312/oxlint-rules@0.5.0`, `oxc-parser@0.164.0`, `ultracite@8.4.1`, `oxfmt@0.84.0`.
- Optional SQL-driver, Drizzle, AI-provider, and OTel packages are not installed by default; check the target `package.json` before importing.

## Replace Beta-Era Names

| Earlier API names | Installed 4.2.2 equivalents |
| --- | --- |
| Schema.TaggedErrorClass | `Schema.TaggedError<Self, { readonly brand: unique symbol }>()("Tag", fields)` |
| SchemaTransformation.transformOrFail | `SchemaTransformation.transformEffect` |
| Schedule.both / Schedule.either | `Schedule.max([...])` / `Schedule.min([...])` (takes an array; callbacks receive `{ input, output, duration }` metadata) |
| Schedule.take(n) | `Schedule.upTo({ times: n })` |
| Config.string / Config.boolean / Config.redacted | `Config.String` / `Config.Boolean` / `Config.Redacted` |
| Config.mapOrFail | `Config.mapEffect` (return a `ConfigError`) |
| effect/unstable/{http,httpapi,sql,rpc,workflow,cluster,ai} | `effect/http`, `effect/http-api`, `effect/sql`, `effect/rpc`, `effect/workflow`, `effect/cluster`, `effect/ai` |
