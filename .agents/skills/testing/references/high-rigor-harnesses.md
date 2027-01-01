# Opt-In High-Rigor Verification Harnesses

Adopt these harnesses selectively when a slice carries cross-client parity, wire-protocol stability, mutation sensitivity, dual-surface lifecycle, or ambiguous-commit risk. Each pattern proves a failure mode that unit tests and typechecks routinely miss.

Contents: [Web+CLI+MCP parity (`compareClients`)](#webclimcp-parity-oracle-compareclients) · [Contract mutation (`mutant-cafe`)](#contract-mutation-and-negative-controls-mutant-cafe) · [Dual-API conformance](#dual-api-effect-vs-promise-lifecycle-conformance) · [Ambiguous-commit truth-table](#non-retryable-unknownoutcomereason-and-dispatchphase-x-fault-truth-table) · [Scrubbed golden cassettes](#scrubbed-golden-wire-cassettes) · [Idle-timeout & checkpoint batching](#activity-resetting-idle-timeout-and-incremental-checkpoint-batching)

## Web+CLI+MCP parity oracle (`compareClients`)

When an application exposes the same domain operation across a browser UI, a CLI (`--json`), and an MCP stdio server backed by one API server, verify cross-client parity against the exact same live server state and isolated environment:

1. Start the real API oracle on an ephemeral loopback port (`127.0.0.1:0`) with a scoped temporary data directory and `process.execPath` (never bare `"bun"`).
2. Execute the user action in Playwright and decode the structured domain response (for example, `BatchPreview` with `Schema.decodeUnknownSync`).
3. Pass that decoded result and the exact server `env` into a `compareClients` helper that:
   - Spawns the built CLI with `--json`, asserts `status === 0` and empty `stderr`, and decodes `stdout` through the shared contract schema.
   - Spawns the MCP stdio server over JSON-RPC (`initialize` -> `notifications/initialized` -> `tools/call`), asserts `isError !== true`, and decodes `structuredContent` (falling back to the text payload codec).
   - Asserts deep equality across web, CLI, and MCP payloads modulo freshly issued per-request identifiers (`{ id: expect.any(String), ...decisions }`).
4. Close child processes in `finally` blocks and keep the browser route firewall locked to the loopback API origin so no stray network traffic leaks.

## Contract mutation and negative controls (`mutant-cafe`)

A green oracle suite only proves value when plausible broken implementations fail it. Pair contract oracles with curated negative mutation controls (the `mutant-cafe` pattern):

- Maintain an explicit table of named single-defect mutants against the contract under test (for example: dropping a required filter, returning an unredacted secret, skipping a permission check, truncating pagination, or accepting a stale version).
- Run the exact same verification oracle against each mutant and assert that the targeted invariant fails with the expected diagnostic class—not merely an unrelated crash.
- Keep Stryker mutation targets and oracle suites cleanly disjoint so slow process-spawning oracles do not run inside per-mutant Stryker loops, and stage temporary oracle directories under `.cache/`.

## Dual-API Effect-vs-Promise lifecycle conformance

When a library publishes both an Effect-native API and a Promise/async facade over the same core engine, run a shared lifecycle conformance matrix against both surfaces using identical fixtures:

- **Result and error parity:** Assert matching decoded outputs on success and matching typed/normalized error tags and redacted causes on failure.
- **Cancellation parity:** Gate an in-flight call on a `Deferred`, cancel via `Fiber.interrupt` on the Effect surface and `AbortController.abort()` on the Promise surface, and prove both unwind cleanly without hanging or leaking permits, listeners, or handles.
- **Scope and disposal parity:** Verify resource acquisition and teardown counts (`open === close`) across normal completion, typed failure, and cancellation, and prove post-disposal calls fail explicitly instead of reviving closed state.

## Non-retryable `UnknownOutcomeReason` and `(dispatchPhase x fault)` truth-table

After a request leaves the client, a timeout or reset can hide a successful commit. For a non-idempotent write without deduplication or reconciliation, surface an explicit non-retryable outcome such as `UnknownOutcomeReason`. For idempotent operations or stable request keys, check the documented replay guarantees. Test the policy by dispatch phase and fault:

- Enumerate every `dispatchPhase` (for example: `beforeConnect`, `beforeSend`, `afterSendBeforeReply`, `afterCommitBeforeAck`) and every `fault` (for example: `connectRefused`, `transient503`, `timeout`, `socketClosed`, `decodeError`).
- Drive every `(dispatchPhase, fault)` cell through the real retry/classification logic and assert the exact expected `(outcomeKind, retryable, attempts)` tuple.
- Check bounded retries for eligible transient failures. For an ambiguous non-idempotent write without a safe retry path, assert one attempt and an unknown outcome. Where reconciliation is required, look up the authoritative receipt before retrying. For safe replay, verify key reuse and count actual remote effects.

## Scrubbed golden wire cassettes

For external HTTP, RPC, or subprocess wire protocols where framing and header details matter, record deterministic golden wire cassettes and scrub volatile or sensitive fields before committing or diffing:

- Capture the exact request method, path, allowlisted headers, and framed body alongside status and response frames.
- Run a single deterministic scrubber that replaces secrets/tokens, timestamps, ephemeral ports, and generated IDs with stable placeholders (`REDACTED`, `<ISO-UTC>`, `<PORT>`, `<UUID>`), and assert no raw secret fixture string survives anywhere in the serialized cassette.
- Replay cassettes through a stubbed `HttpClient` or transport layer in `it.effect` tests so protocol drift, accidental header forwarding, or framing regressions fail immediately offline.

## Activity-resetting idle-timeout and incremental-checkpoint batching

Long-running streams and batch jobs should neither time out while actively making progress nor discard hours of completed work when interrupted:

- **Activity-resetting idle timeout:** Model the timeout around observed progress events (chunk received, page committed, heartbeat) rather than total wall duration. Test deterministically with `TestClock` and `sleepWitness`: advance just under the idle threshold, emit progress, advance past the original wall deadline to prove the timer reset, then stop emitting progress and advance past the idle deadline to prove clean timeout termination.
- **Incremental-checkpoint batching:** Persist a monotonic cursor/watermark after each bounded batch (never only at job end). Inject a deterministic failure or `Fiber.interrupt` after batch `k`, restart from the durable checkpoint, and assert that batches `0..k-1` are not re-executed while batches `k..n` complete in order with identical final state.
