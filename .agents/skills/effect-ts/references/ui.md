# Effect UI in the browser

Contents: [Component and host](#component-and-host) · [Kit](#kit-chooser) · [Overlays](#overlays-and-docking) · [Storage](#isolate-browser-storage) · [Session](#session-and-time) · [Bundle](#bundle-boundary) · [Layout](#responsive-layout-and-charts)

## Component and host

Enable `"allowedExperimentalApis": ["effect/ui"]` in the web app only. Use `effect/ui` for logic, `effect/ui/html` for the host and `effect/ui/kit` for controls. Keep `init`, `update` and `view` pure. Return commands as data; provide handlers nearby. Launch `BrowserHost.mount` via `Layer.launch`. Assign stable distinct keys to repeated components, including sibling `Field` controls.

- Let `HtmlSubscription.onConnectivity` own `online` and trigger reconnect work. Where loopback is allowed offline, save **while offline** on each supported hostname. Contrast a remote endpoint. Reconnect with unsaved edits and check the mounted controls.
- Increment `generation` on edits and clears. Reject stale refreshes and replies during a dialog. Refresh a nonempty restored draft **before typing**. Check draft text, stored bytes and newly fetched rows. Release an old response after confirming Clear. Keep saved rows separate from refreshed display rows. For draft-only Clear, refresh with different rows, clear and reopen. Only the draft may change. For an edit during refresh assert stale rows are rejected too; a separate draft guard can hide broken generation checks.
- Success follows persistence. Map [RPC](./rpc-http.md) and storage errors to failure messages. Fail an actual command, verify unchanged data and enabled controls, then retry.
- Assert membership, amounts and order **per rendered group**. Distinguish empty and failed results. Record two distinct changes. Edit each field to a different value before undo; assert all restored strings, preview and actions. A stale reply must stay stale even after the original text is retyped.

### Mounted tests

Use `bun run lookup-api HtmlPlay.make HtmlLocator.label ui/Command.make --limit 1` for installed declarations. `ui/Command` disambiguates the CLI and UI APIs.

`HtmlPlay.make(Comp, props)` needs `TestHost.layer()`. Use `yield* play.type(HtmlLocator.label("Name"), "Ada")`, `play.change`, `play.click`, `play.press`. `play.expect(loc)` supports `toHaveText`, `toHaveCount`, `toExist`/`toBeAbsent`, `toHaveAttribute`, `toHaveValue`, `toBeFocused`, `toBeEnabled`/`toBeDisabled`. These come from `Scene.Expect`, `HtmlScene.Expect` and `HtmlPlay.Expect`. For window events: `TestGlobalEvents.layer`, `TestGlobalEvents.fire("window", "offline")`, `TestHost.settle`. Verify persistence after remount.

- `Input(h, { props: { value }, onUpdate: ({ value }) => Msg.Edit({ value }) })`. `UiSchema.TaggedEnum` messages with empty payloads take **no argument**: `Msg.Clear()`.
- `Command.make("Editor.load", { args: { id: Id }, mode: "switch" }, run)` from `effect/ui`: `run({ id })` returns an Effect of messages, with failures mapped to messages. In `update`: `$.evolve(changes).run(load.make({ id }))`.

## Kit chooser

Use `Button`, `Field` + `Input`, `Fieldset`, `Checkbox`/`CheckboxGroup`, `Switch`, `Toggle`, `ToggleGroup`/`RadioGroup`, `Tabs`, `Collapsible`/`Accordion`, `Popover`/`Menu`, `Dialog`/`AlertDialog`, `Drawer`, `Progress`/`Meter`, `Toolbar`, `NavigationLinks`/`NavigationMenu`. Check props with `bun run lookup-api --module effect/ui/kit <Control>`.

- On `Button`, use `onPress` alone. A simultaneous raw `onClick` throws at render.
- Re-clicking a single-select `ToggleGroup` emits `value: []`. Preserve the current mode for required choices; store `[]` for clearable ones.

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

Read `localStorage` edits separately from `sessionStorage` selection. Wrap getters and reads in `Effect.try`. A missing key permits defaults. An unreadable or corrupt edit store requires `writable: false`, disabled writes and intact bytes until explicit reset. Revalidate before later writes. Keep drafts on a rejected save and distinguish a write error from corruption.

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

Use CSS Grid (`minmax(0, 1fr)` / bounded `auto-fill`) and container queries for compact charts. In Playwright at **375 / 1440 / 2560 / 3440px**, require **0px document overflow** (`scrollWidth - clientWidth`) and **≥12px rendered SVG text** (`parseFloat(getComputedStyle(node).fontSize) * Math.hypot(m.c, m.d)` from `getScreenCTM()`).
