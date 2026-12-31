# Config

Contents: [Secrets](#secret-injection-and-error-masking) · [Recipes](#define-typed-recipes) · [Providers](#install-providers-at-the-boundary)

## Secret injection and error masking

`bunfig.toml` disables automatic `.env` loading. Optional [Varlock](../../../../README.md#secrets-and-deployment): `bun run gen env`, `bun install`, `bun run env:check`, `bun run env:run <command>`.

`yield* Config.Redacted(key)`; keep `Schema.Redacted(Schema.String)` wrapped until use. Errors can include even redacted input. Mask failures **after** defaults or optional handling, reporting just the key ([template](../../../../turbo/generators/templates/env/src/config.ts.hbs)). Wrap retained causes in `Redacted.make`.

## Define Typed Recipes

Preserve which constructors read settings and when. An unused validator does not create a startup dependency. Test missing, empty, invalid and failing providers. Use `ConfigProvider.fromUnknown(data, { preserveEmptyStrings: true })` for empty strings.

`Config.String`, `Config.Int`, `Config.Finite`, `Config.Boolean` and `Config.Duration` are yieldable when applied to a key. `Config.schema(codec, key)` handles other formats. `Config.option` preserves absence; `Config.withDefault` covers missing values, while malformed values still fail.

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
