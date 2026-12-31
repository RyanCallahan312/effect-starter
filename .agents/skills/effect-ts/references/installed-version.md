# Installed Effect 4 API Reference

Use `bun run lookup-api Effect.forEach FileSystem.File.Info.mode --limit 1` for installed declarations. `--list FileSystem.File` lists members. `--module @effect/platform-bun/BunServices layer` selects an installed adapter. `ui/Command.make` picks the UI module. `--module effect/ui/html/testing HtmlPlay.make HtmlLocator.role` searches a directory, including direct child exports. Check the exact symbol: prefix and substring matches are allowed. Limits apply per name. Missing names fail the command and leave successful declarations on stdout. Treat scoped `Related to` names as suggestions; query them for declarations. See [source rule](../SKILL.md#source-rule).

For directly installed adapters, `bun run lookup-api SqliteClient.make --limit 2` shows up to two matching drivers. Select one with `@effect/sql-sqlite-bun/SqliteClient.make`. Packages with conflicting physical installs are omitted.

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
