# AI and RPC design patterns

Use for `effect/ai` (`Chat`, `LanguageModel`, `Decision`, `DecisionModel`) and browser `MessagePort` RPC (`effect/rpc`). For HTTP/WS RPC contracts, see [rpc-http.md](./rpc-http.md) (`Payload`/`Success` aliases via `Rpc.ExtractTag`, `Rpc.PayloadConstructor`, `Rpc.Success`); expose only explicit subsets as [MCP tools](./mcp.md).

## Branch a chat from one snapshot

Snapshot `Ref.get(parent.history)` once before fanning out, and allocate a fresh `Chat.fromPrompt(snapshot)` per branch via `Effect.provideServiceEffect(Chat.Chat, Chat.fromPrompt(snapshot))` so parallel reviewers never share mutable history.

```ts test
import { it } from "@effect/vitest";
import { Context, Effect, Ref, Stream } from "effect";
import { Chat, LanguageModel } from "effect/ai";
import { expect } from "vitest";

const review = Effect.fn("Review.focus")(function* review(focus: string) {
  const chat = yield* Chat.Chat;
  const response = yield* chat.generateText({ prompt: focus });

  return response.text;
});

export const reviewBranches = Effect.fn("Review.branches")(
  function* reviewBranches() {
    const parent = yield* Chat.Chat;
    const snapshot = yield* Ref.get(parent.history);

    return yield* Effect.forEach(
      ["Check correctness", "Check readability"],
      (focus) =>
        review(focus).pipe(
          Effect.provideServiceEffect(Chat.Chat, Chat.fromPrompt(snapshot))
        ),
      { concurrency: 2 }
    );
  }
);

it.effect("each reviewer sees only the opening and its own turn", () =>
  Effect.gen(function* checkBranches() {
    const parent = yield* Chat.fromPrompt("Shared opening");
    const before = yield* Ref.get(parent.history);
    const prompts: string[] = [];

    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          prompts.push(JSON.stringify(prompt.content));

          return [{ type: "text", text: "Reviewed" }];
        }),
      streamText: () => Stream.empty,
    });

    const services = Context.make(Chat.Chat, parent).pipe(
      Context.add(LanguageModel.LanguageModel, model)
    );

    yield* reviewBranches().pipe(Effect.provideContext(services));
    expect(yield* Ref.get(parent.history)).toEqual(before);
    expect(prompts).toHaveLength(2);
    expect(
      prompts.some(
        (p) =>
          p.includes("Check correctness") && p.includes("Check readability")
      )
    ).toBe(false);
  })
);
```

## Other AI & browser RPC patterns

- **Compare model providers:** keep `LanguageModel.LanguageModel` in the effect's `R` and provide distinct model layers per branch (`Effect.all(..., { concurrency })`); wrap candidates in `Effect.result` when partial results are acceptable.
- **Typed decisions:** build `Decision.make({ input, decisions })` with `Decision.classify` / `rate` / `probability` / `locate`; call `DecisionModel.decide` (all required) or `DecisionModel.decideSettled` (per-decision `Result`), keeping action thresholds and provider failures in application code.
- **Two-stage dynamic schemas:** let stage 1 pick from a bounded `Schema.UniqueArray(FieldLiterals)` and construct stage 2's `Schema.Struct` strictly from an application-owned `fieldTypes` map (never let models invent arbitrary schemas).
- **Browser `MessagePort` RPC:** share an `RpcGroup` across host and iframe; wire `RpcServer.layer(Group)` + `RpcServer.layerProtocolWorkerRunner` in the frame and `RpcClient.layerProtocolWorker({ size: 1 })` in the host (with `@effect/platform-browser` `BrowserWorker` / `BrowserWorkerRunner`). Register teardown before mounting, validate exact origin + sending window on a single ready handshake, transfer one port with exact `targetOrigin`, and close owned ports/listeners on timeout or interruption.
