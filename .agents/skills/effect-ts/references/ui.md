# Effect UI in the browser

Contents: [Component and host](#component-and-host) · [Kit chooser](#kit-chooser) · [Overlays](#overlays-and-docking) · [Storage](#isolate-browser-storage) · [Session](#session-and-time) · [Bundle](#bundle-boundary) · [Layout](#responsive-layout-and-charts)

## Component and host

Give repeated child components stable, distinct `key` values (including sibling `Field` controls). Duplicate unkeyed children can fail only when mounted.

Experimental in 4.2.2: web apps enable `"allowedExperimentalApis": ["effect/ui"]` in their own `tsconfig.json` (`tsconfig.base.json` keeps `[]`). Use `effect/ui` for logic, `effect/ui/html` for renderer/host, and `effect/ui/kit` for controls. Keep `init`, `update`, and `view` pure; return commands as data; provide handler layers near the component; launch `BrowserHost.mount` via `Layer.launch`.

- **One writer per fact:** only `HtmlSubscription.onConnectivity` drives `online`; handle offline->online sync edge there (not in `Tick`).
- **Stale refreshes, command status & loopback offline:** increment a `generation` counter on local edits/clears and discard stale refresh responses (including while a dialog is open). Drive persistence success banners from command completion (never optimistically before write completes) and map every recoverable RPC/storage failure to a typed UI failure message that resets busy controls. Check whether the endpoint is loopback (`localhost`/`127.0.0.1`) before locking local edits on `online: false`.
- **Mounted testing (`effect/ui/html/testing` + `effect/ui/testing`):** `HtmlPlay.make(Comp, props)` + `TestHost.layer()`; locators `HtmlLocator.role`/`label`/`text`; actions `play.click`/`type`/`change`/`press`; assertions `play.expect(loc).toHaveAttribute`/`toHaveValue`/`toBeVisible`/`toBeFocused`/`toBeEnabled`/`toBeDisabled`; window events via `TestGlobalEvents.layer` + `TestGlobalEvents.fire("window", "offline")` + `TestHost.settle`. Verify persistence by remounting or decoding full stored payloads (not substrings), exercise production transport/command wiring on reload/error paths, and test generation guards from both sides: (a) edit first so `generation > 0` before running a fresh production refresh (a constant `0` must fail), and (b) confirm a destructive clear _before_ releasing a pending refresh so the post-dialog generation check—not the dialog-open guard—discards the stale reply.

## Kit chooser

Use these 4.2.2 controls before building custom ones; run `bun run lookup-api --module effect/ui/kit <Control>` for unlisted props: `Button` (`onPress`), `Dialog` / `AlertDialog`, `Drawer` (temporary side panel), `Field` + `Input` / `Fieldset`, `Checkbox` / `CheckboxGroup`, `Switch` / `Toggle`, `ToggleGroup` / `RadioGroup`, `Tabs`, `Collapsible` / `Accordion`, `Popover` / `Menu`, `Progress` / `Meter`, `Toolbar`, `NavigationLinks` / `NavigationMenu`.

Two 4.2.2 traps:

- `Button` throws at render if the element also has a raw `onClick` alongside `onPress`.
- Single-select `ToggleGroup` emits `value: []` when the active item is re-clicked; keep `$.model.mode` for required choices, or store `[]` for clearable ones.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { makeToggleGroup } from "effect/ui/kit";
import { TestHost } from "effect/ui/testing";

const Mode = Schema.Literals(["grid", "list"]);
const Layout = makeToggleGroup({ value: Mode });
const Message = UiSchema.TaggedEnum({ Chose: { value: Schema.Array(Mode) } });

export const Picker = Html.component({
  name: "Picker",
  model: Schema.Struct({ mode: Mode }),
  message: Message,
}).make({
  init: () => ({ mode: "grid" }),
  update: {
    Chose: ($, { value }) => $.evolve({ mode: value[0] ?? $.model.mode }),
  },
  view: (h, model) =>
    Layout(h, {
      props: {
        value: [model.mode],
        items: Mode.literals.map((value) => ({ value })),
      },
      onEmit: ({ value }) => Message.Chose({ value }),
      view: (parts) =>
        parts
          .root(h.div.attr("aria-label", "Layout"))
          .children(
            Mode.literals.map((value) =>
              parts.item({ element: h.button, value }).children(value)
            )
          ),
    }),
});

it.effect("keeps the required mode pressed when selected twice", () =>
  Effect.gen(function* checkPicker() {
    const play = yield* HtmlPlay.make(Picker, {});
    const list = HtmlLocator.role("button", { name: "list" });
    yield* play.click(list);
    yield* play.click(list);
    yield* play.expect(list).toHaveAttribute("aria-pressed", "true");
  }).pipe(Effect.provide(TestHost.layer()))
);
```

## Overlays and docking

Project `AlertDialog`/`Dialog` parts (`props: { open }`, `onEmit: { RequestedOpen, RequestedClose, Settled: Fn.constUndefined }`, `view: (parts) => ... parts.trigger / parts.portal?.children(parts.popup(... parts.title, parts.description, parts.initialFocus(parts.close(h.button)) on Cancel, Button onPress))`). Suspend global Escape shortcuts while a local overlay owns dismissal; retire modal drawers via `HtmlSubscription.onMediaQuery` when docking.

## Isolate browser storage

Read `localStorage` edits separately from `sessionStorage` selection, wrapping storage getters and reads in `Effect.try`. Missing key = empty default; thrown read or corrupt JSON = `writable: false` recovery state with a non-writing persistence layer that preserves raw bytes until explicit reset. Also revalidate before writes after mount: distinguish unreadable/corrupt storage from ordinary write errors, preserve the in-memory draft on rejected saves, and transition immediately into read-only recovery (`writable: false`) with actions disabled and raw bytes intact.

```ts test
import { it } from "@effect/vitest";
import { Context, Effect, Layer, Number as Num, Ref, Schema } from "effect";
import { expect } from "vitest";

class RecoveryRequired extends Schema.TaggedError<
  RecoveryRequired,
  { readonly brand: unique symbol }
>()("RecoveryRequired", {}) {}

const Edits = Schema.Array(Schema.String);

class Persistence extends Context.Service<
  Persistence,
  {
    readonly save: (
      values: typeof Edits.Type
    ) => Effect.Effect<void, RecoveryRequired>;
  }
>()("Browser/Persistence") {}

const locked = Layer.succeed(Persistence, {
  save: Effect.fn("Persistence.locked")(() => RecoveryRequired.make({})),
});

const pending = Schema.decodeUnknownEffect(Schema.fromJsonString(Edits));

const selection = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(Schema.String))
);

const restore = Effect.fn("Browser.restore")(function* restore(
  local: Effect.Effect<string, Error>,
  session: Effect.Effect<string, Error>
) {
  const edits = yield* local.pipe(
    Effect.flatMap(pending),
    Effect.match({
      onSuccess: (values) => ({ values, writable: true }),
      onFailure: () => ({ values: [], writable: false }),
    })
  );

  const selected = yield* session.pipe(
    Effect.flatMap(selection),
    Effect.orElseSucceed(() => null)
  );

  return { edits, selected };
});

it.effect("isolates stale selection and locks corrupt storage", () =>
  Effect.gen(function* checkStorage() {
    const broken = yield* restore(Effect.succeed("{"), Effect.succeed('"a"'));
    expect(broken.edits.writable).toBe(false);
    expect(broken.selected).toBe("a");

    const writes = yield* Ref.make(0);

    const live = Layer.succeed(Persistence, {
      save: Effect.fn("Persistence.save")(() =>
        Ref.update(writes, Num.increment)
      ),
    });

    const failure = yield* Persistence.use((store) => store.save([])).pipe(
      Effect.provide(broken.edits.writable ? live : locked),
      Effect.flip
    );

    expect(failure).toBeInstanceOf(RecoveryRequired);
    expect(yield* Ref.get(writes)).toBe(0);
  })
);
```

## Session and time

Bootstrap via non-cacheable `GET /api/identity` verifying `Sec-Fetch-Site: same-origin`, exact Host/Origin, and HttpOnly session cookie (same [HTTP policy](./http.md) before WS upgrade). Stamp `completedAt` from `DateTime.now` on response completion; for `[approvedAt, expiresAt)` include `approvedAt` and exclude `expiresAt`.

## Bundle boundary

Build via `Bun.build` with `target: "browser"`, `env: "disable"`, `metafile: true`; canonicalize and verify every key in `result.metafile.inputs` stays within approved client/contract/dependency roots before publishing. Keep [E2E fixtures app-owned](./architecture.md#workspaces-and-dependency-direction).

## Responsive layout and charts

Use CSS Grid (`minmax(0, 1fr)` / bounded `auto-fill`) and container queries for compact charts. In Playwright at **375 / 1440 / 2560px**, require **0px document overflow** (`scrollWidth - clientWidth`) and **≥12px rendered SVG text** (`parseFloat(getComputedStyle(node).fontSize) * Math.hypot(m.c, m.d)` from `getScreenCTM()`).
