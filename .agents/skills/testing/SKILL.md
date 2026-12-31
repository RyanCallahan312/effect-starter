---
name: testing
description: Effect testing methodology for this workspace. Use whenever designing, writing, debugging, or reviewing tests, reproducing bugs, testing concurrency/timers/schemas/capabilities, or choosing verification gates before handoff. Do not use for copy-only edits or pure Effect refactors with no test changes (use effect-ts).
---

# Testing Methodology

Prove caller-visible behavior at the smallest layer capable of rejecting a plausible wrong implementation:

- **Independent expectations:** Derive expected outcomes from domain rules or an independent reference model, never production helpers or mirrored branches.
- **Reproduce before fixing:** Confirm a failing assertion on unchanged production first (a deterministic barrier or targeted boundary check).
- **Regression value:** Keep tests that guard realistic regressions missed by types, Schemas, and Oxlint. Test **two different settings** for each configurable bound and adjacent excluded values, test mixed `Cause.combine(Fail, Interrupt)` on cancellation-sensitive recovery paths, and pipe `checkpoints.gate.enter` through `Effect.asVoid` for `void` callbacks.
- **4.2.2 fast path:** `it.effect` provides `Scope`, `TestClock` and `TestConsole`; use `it.live` for real sockets/files. For a barrier use `const sync = yield* checkpoints; const gate = yield* sync.gate("step")` from `@starter/testing/sync`. A one-shot signal is `yield* Deferred.make<undefined>()` and `yield* Deferred.succeed(signal, undefined)` (Oxlint rejects `void` here). `yield* Effect.flip(op)` for typed errors; inspect `Effect.exit` for defects/interruption.
- **Observe the vulnerable interval:** block the real operation inside its critical section, observe what cannot happen yet, interrupt or fail it, then prove cleanup and subsequent progress. For timers use `const sleeps = yield* sleepWitness()`, fork `op.pipe(sleeps.provide)` then `yield* sleeps.awaitArmed(duration)` before `TestClock.adjust`.

## Proof-Layer Router

| Promise or risk | Start with | Reference |
| --- | --- | --- |
| Wire formats, schemas, domain invariants | `TestSchema.Asserts`, seeded properties | [Schemas and properties](./references/effect-native-and-concurrency.md#schemas-and-properties) |
| Races, retries, timers, cancellation | `Deferred`, `checkpoints.gate`, `sleepWitness`, `TestClock` | [Concurrency and timers](./references/effect-native-and-concurrency.md#deterministic-concurrency-and-timers) |
| Capability failures & real loopback servers | `Layer` doubles, `memoryFileSystemLayer`, `scopedTestDir`, `isolatedTestEnv`, `port: 0` | [Capability boundaries](./references/effect-native-and-concurrency.md#capability-boundaries) |
| Module cycles & slice isolation | `assertAcyclicModules`, `assertSliceBoundaries` (`@starter/testing/architecture`) | [Module graph](./references/effect-native-and-concurrency.md#module-graph-tests) |
| Cross-client parity, mutation controls, cassettes | Opt-in P2 harnesses (`compareClients`, `mutant-cafe`, truth-tables) | [High-rigor harnesses](./references/high-rigor-harnesses.md) |

See [shared harness](./references/effect-native-and-concurrency.md#shared-test-harness) for intentional warnings/log capture and [runner & enforcement](./references/effect-native-and-concurrency.md#runner-and-enforcement) for `oxlint.config.ts` (`@rc312/oxlint-rules/configs/effect-tests`) rules.

## Verification Boundaries

Start narrow (`bun run fix <path>` → package `typecheck` & `test`), keep Turbo cache warm, and run cached `bun run check` once at the end ([workspace commands](../../../AGENTS.md#verification--completion-criteria)). Reserve Turbo `--force` for build-graph/cache-invalidation changes; build before standalone tooling contracts that read `dist/`.
