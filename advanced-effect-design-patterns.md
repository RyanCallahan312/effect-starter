# Advanced Effect Design Patterns

**Harry Solovay · Effect Miami #3 · 54:44 · Published November 26, 2026**

[Watch the recording](https://www.youtube.com/watch?v=_tSGby_q890) · [Read the slides](https://github.com/harrysolovay/effect-miami/blob/main/slides.md)

Solovay’s argument is that a plugin system, a branching conversation and an embedded wallet can all be built by composing a few Effect primitives. A *service* names something a program needs, a *layer* supplies its implementation, and a *scope* determines when resources are released. His examples turn on who supplies a dependency, who shares it and how long it should live. [Opening example](https://www.youtube.com/watch?v=_tSGby_q890) · [Carrying context](https://github.com/harrysolovay/effect-miami/blob/main/slides.md#carrying-context)

## How do you extend a program?

| Pattern | What it buys you |
| --- | --- |
| Service factories | An order event and a shipment event each need their own message channel. One factory builds a typed channel service, its schema and its layer. Each event still has a distinct identity, and subscribers use it like any other service. [0:00](https://www.youtube.com/watch?v=_tSGby_q890) |
| A layer as a plugin | An application supplies its chosen language model as a layer in a TypeScript config file. A library that asks for `LanguageModel` can then use a private gateway as easily as a public provider. [3:57](https://www.youtube.com/watch?v=_tSGby_q890&t=237s) |
| Capabilities in metadata | An asset’s metadata lists payment schemes in order. The payment code uses `Effect.serviceOption` to find the first scheme for which the wallet supplied an adapter. If none match, it returns a typed `NoSupportedScheme` error. [8:20](https://www.youtube.com/watch?v=_tSGby_q890&t=500s) |
| Layers that register handlers | Several plugins can contribute to one dispatcher. Building each layer adds a named handler to a shared map, and dispatch looks it up when called. The slide notes recommend a fresh map per app or test and removing entries when a short-lived plugin closes. [50:24](https://www.youtube.com/watch?v=_tSGby_q890&t=3024s) · [Slide notes](https://github.com/harrysolovay/effect-miami/blob/main/slides.md#layers-that-register) |

These solve different design problems. Use a provider layer when the caller has already chosen an implementation. Put tags in metadata when selection depends on both the request and the installed capabilities. Registration earns its extra mutable state when several independent contributors need to be discoverable by name. [Provider config](https://github.com/harrysolovay/effect-miami/blob/main/slides.md#the-layer-is-the-plugin) · [Handler registration](https://github.com/harrysolovay/effect-miami/blob/main/slides.md#layers-that-register)

## What should a running effect inherit?

**A conversation branch needs its own history.** Three reviewers examine the same code for security, performance and design. Even if the shared chat serializes every request, the performance reviewer can still see what the security reviewer asked. Solovay takes a snapshot of the opening exchange and supplies a fresh chat to each reviewer. The parent can collect three independent answers while keeping its own history intact. [11:43](https://www.youtube.com/watch?v=_tSGby_q890&t=703s) · [Why serialization is insufficient, 13:57](https://www.youtube.com/watch?v=_tSGby_q890&t=837s)

**A stored callback needs a deliberate lifetime.** Imagine an order hook that writes to a database and opens an audit file. The code that registers it has the database service. The dispatcher that calls it later may lack that service. Capturing the registration context solves that problem, but even `Effect.context<Database>()` captures the whole runtime context, including any scope. If that scope owns the audit file, it can stay open until shutdown. Capture just the database, or give each invocation a fresh scope that takes precedence. The difference is when the file closes. [15:50](https://www.youtube.com/watch?v=_tSGby_q890&t=950s) · [Scope example](https://github.com/harrysolovay/effect-miami/blob/main/slides.md#the-scope-trap)

## Where should a rule live?

| Rule | Worked example |
| --- | --- |
| Give an expected failure its HTTP meaning once. | `UserNotFound` can describe its own 404 response. Reporting is a separate decision. With `HttpApi`, putting the status on the error schema also carries it into OpenAPI and typed clients. [20:10](https://www.youtube.com/watch?v=_tSGby_q890&t=1210s) |
| Publish completed file contents in one operation. | An existence check followed by a write races with other writers. Stage the file beside its destination, then use a hard link for create-only semantics or a rename for replacement. Readers see complete contents, and the scope cleans up staging. [22:47](https://www.youtube.com/watch?v=_tSGby_q890&t=1367s) |
| Put field visibility beside the field. | A user’s password hash belongs in database reads and inserts but must stay out of public JSON. `VariantSchema` derives all three schemas from one declaration, so a validation change follows the field. The slides flag the API as unstable. [26:00](https://www.youtube.com/watch?v=_tSGby_q890&t=1560s) |
| Share the environment contract across deployment and runtime. | Define stage and telemetry settings once. A payments service extends them with a redacted Stripe key. Deployment code and the running service consume the same definition, reducing the chance that a missing setting first surfaces in production. [29:32](https://www.youtube.com/watch?v=_tSGby_q890&t=1772s) |

## How can a program use a model’s judgment?

1. **Run the same question under different models.** Four models suggest a venue for the next Miami meetup. Each run resolves its own `LanguageModel` inside the effect. A separate judge returns a candidate label and probabilities. In an audience exchange, Solovay points out that a narrow lead over the runner-up can justify another pass. [34:22](https://www.youtube.com/watch?v=_tSGby_q890&t=2062s) · [Audience exchange, 36:31](https://www.youtube.com/watch?v=_tSGby_q890&t=2191s)
2. **Choose an answer type that fits the decision.** Classify a support ticket into one team, rate its severity, or estimate whether it needs an immediate response. Application code owns the threshold for paging someone. For images, `locate` always returns a box, so also ask whether the object is present before blurring that area. `decideSettled` preserves other answers if one question goes unanswered. [37:50](https://www.youtube.com/watch?v=_tSGby_q890&t=2270s)
3. **Let one answer define the shape of the next.** Asked to invent a fictional world, the model first proposes relevant fields using a small allowed vocabulary. The application turns that description into an Effect schema. A second call generates a world checked against that schema at runtime. TypeScript still cannot know the particular field names the model will invent. [40:58](https://www.youtube.com/watch?v=_tSGby_q890&t=2458s) · [Static typing limit, 42:29](https://www.youtube.com/watch?v=_tSGby_q890&t=2549s)
4. **Turn recurring review comments into traits.** A developer asks a coding agent to use `as const` for a tuple whose values should stay literal. The agent proposes a rule, the developer approves its wording and scope, and the repository keeps it for later edits. A decision model can mark an edit compliant, in violation, outside the rule’s scope, or inconclusive. [51:20](https://www.youtube.com/watch?v=_tSGby_q890&t=3080s) · [Review example, 52:38](https://www.youtube.com/watch?v=_tSGby_q890&t=3158s) · [Traits project](https://traits.sh/)

## How can a merchant request a signature while the key stays private?

Crosshatch puts the signing code and keys in an iframe served from the wallet’s own origin. The browser isolates its storage from the merchant page. The merchant can still propose a payment and receive the signed result because both sides share one typed remote procedure call (RPC) contract, including errors and streamed state. [43:30](https://www.youtube.com/watch?v=_tSGby_q890&t=2610s) · [Iframe architecture](https://github.com/harrysolovay/effect-miami/blob/main/slides.md#an-iframe-as-an-rpc-server)

One ordering detail makes the demo work. The merchant page starts listening *before* it mounts the iframe, since the frame can announce that it is ready within milliseconds. The host then transfers one end of a `MessageChannel` to the frame and uses Effect’s worker RPC protocol over the two ports. Closing the layer removes the iframe. [Handshake, 45:56](https://www.youtube.com/watch?v=_tSGby_q890&t=2756s)

**My takeaway.** The most revealing question in the talk is *what should travel with this operation?* The payment request carries acceptable schemes, the reviewer inherits a snapshot of the conversation, and the delayed hook needs a database while its file needs a fresh lifetime. Deciding those boundaries explicitly lets the code that pays, reviews or writes stay small.
