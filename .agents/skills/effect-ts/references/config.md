# Config

Contents: [Secrets](#secret-injection-and-error-masking) · [Recipes](#define-typed-recipes) · [Providers](#install-providers-at-the-boundary)

Read settings through `Config` and `ConfigProvider`, not `process.env`.

## Secret injection and error masking

See [secrets and deployment](../../../../README.md#secrets-and-deployment) for the optional Varlock generators (`bun run gen env` and `bun run gen infra`) and script delegation. Incompatible existing commands stop generation before any writes. After `bun install`, validate with `bun run env:check` and inject settings with `bun run env:run <command>`. The base workspace runs offline; `env = false` in `bunfig.toml` disables automatic `.env` loading.

Read credentials with `Config.Redacted` and keep them wrapped in `Schema.Redacted(Schema.String)` until the consuming adapter. Parse errors can contain input even when the **success** value is redacted. As in the [generated config](../../../../turbo/generators/templates/env/src/config.ts.hbs), apply a final per-key mask after defaults or optional handling. Fail with the key alone; never interpolate input or the provider error. If a separate typed boundary error must retain a cause, use `Schema.Redacted(Schema.Unknown)` and `Redacted.make(cause)`.

## Define Typed Recipes

During migration trace which exports actually read configuration. An unused validator or a name like `configuredLayer` does not establish a startup dependency. Preserve independent constructors, defaults and error channels. Test absent, empty, malformed and failing providers. Pass `{ preserveEmptyStrings: true }` to `ConfigProvider.fromUnknown` to exercise an actual empty value.

Parse configuration at startup using Effect 4's typed constructors—prefer `Config.String`, `Config.Int`, `Config.Finite`, `Config.Boolean`, `Config.Duration`, and `Config.Redacted` over `Config.schema` for standard settings, then refine into domain schemas if needed. Use `Config.option` when absence has domain meaning and `Config.withDefault` for fallbacks (relevant but invalid values like `"bad"` still fail).

```ts
import { Config, ConfigProvider, Effect } from "effect";

const invalidSetting = (key: string) =>
  Config.orElse(() =>
    Config.fail(
      new ConfigProvider.SourceError({
        message: `Invalid configuration: ${key}`,
      })
    )
  );

export const loadSettings = Effect.fn("Configuration.loadSettings")(
  function* loadSettings() {
    const apiKey = yield* Config.Redacted("API_KEY").pipe(
      invalidSetting("API_KEY")
    );

    const endpoint = yield* Config.String("ENDPOINT").pipe(
      Config.withDefault("https://api.internal"),
      invalidSetting("ENDPOINT")
    );

    const enabled = yield* Config.Boolean("FEATURE_ENABLED").pipe(
      Config.withDefault(false),
      invalidSetting("FEATURE_ENABLED")
    );

    return { apiKey, endpoint, enabled };
  }
);
```

## Install Providers at the Boundary

Install or compose providers at an application or test boundary:

- `ConfigProvider.fromEnv` (env vars), `ConfigProvider.fromUnknown` (tests/parsed data), `ConfigProvider.constantCase` (camelCase -> `SCREAMING_SNAKE_CASE`), `ConfigProvider.nested` (prefix).
- `ConfigProvider.layer(p)` replaces the active provider; `ConfigProvider.layerAdd(p)` adds a fallback (`{ asPrimary: true }` overrides the current source).
- Test provider precedence explicitly; prefer a domain config service or concrete layer over `Config.Wrap<T>`/`Config.unwrap` unless writing a library helper.

```ts test
import { it } from "@effect/vitest";
import { Config, ConfigProvider, Effect, Layer } from "effect";
import { expect } from "vitest";

const port = Config.Int("PORT");

it.effect("distinguishes empty text from an absent setting", () =>
  Effect.gen(function* checkEmpty() {
    const name = Config.String("TEAM").pipe(Config.withDefault("local"));

    const empty = ConfigProvider.layer(
      ConfigProvider.fromUnknown({ TEAM: "" }, { preserveEmptyStrings: true })
    );

    const missing = ConfigProvider.layer(ConfigProvider.fromUnknown({}));

    expect(yield* name.pipe(Effect.provide(empty))).toBe("");
    expect(yield* name.pipe(Effect.provide(missing))).toBe("local");
  })
);

it.effect("resolves primary overrides ahead of fallback defaults", () =>
  Effect.gen(function* checkPrecedence() {
    const defaults = ConfigProvider.layer(
      ConfigProvider.fromUnknown({ PORT: "3000" })
    );

    const primary = ConfigProvider.layerAdd(
      ConfigProvider.fromUnknown({ PORT: "5000" }),
      { asPrimary: true }
    );

    const fallback = ConfigProvider.layerAdd(
      ConfigProvider.fromUnknown({ PORT: "4000" })
    );

    expect(yield* port.pipe(Effect.provide(defaults))).toBe(3000);
    expect(
      yield* port.pipe(Effect.provide(primary.pipe(Layer.provide(defaults))))
    ).toBe(5000);
    expect(
      yield* port.pipe(Effect.provide(fallback.pipe(Layer.provide(defaults))))
    ).toBe(3000);
  })
);
```
