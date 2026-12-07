import { it } from "@effect/vitest";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Predicate,
  Ref,
  Schema,
  SchemaAST,
} from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestClock } from "effect/testing";
import { describe, expect, test } from "vitest";

import { isolatedTestEnv, makeTestDir } from "./env.ts";
import { createLogCapture, runChecks } from "./logs.ts";
import { memoryFileSystemLayer } from "./memory-fs.ts";
import { checkProperty, missingPaths } from "./schema-coverage.ts";
import { checkpoints, sleepWitness } from "./sync.ts";

describe("test support harness", () => {
  it.effect(
    "captures Effect logs and fails on unexpected or missing warnings",
    () =>
      Effect.gen(function* verifyLogCapture() {
        const logs = createLogCapture();
        logs.expectWarnings(/degraded mode/u);

        yield* Effect.logWarning("running in degraded mode").pipe(logs.provide);
        expect(() => logs.verify()).not.toThrow();

        yield* Effect.logWarning("surprise warning").pipe(logs.provide);
        expect(() => logs.verify()).toThrow(/surprise warning/u);

        logs.expectWarnings(/never emitted/u);
        expect(() => logs.verify()).toThrow(/never emitted/u);
      })
  );

  test("runChecks executes every check and aggregates multiple failures", () => {
    const ran: string[] = [];

    expect(() =>
      runChecks(
        () => {
          ran.push("first");
          throw new Error("first failure");
        },
        () => {
          ran.push("second");
          throw new Error("second failure");
        }
      )
    ).toThrow(AggregateError);

    expect(ran).toEqual(["first", "second"]);
  });

  it.effect(
    "auto-releases scoped gates on scope exit and witnesses TestClock sleeps",
    () =>
      Effect.gen(function* verifySyncPrimitives() {
        const sync = yield* checkpoints;
        const gate = yield* sync.gate("work");

        const worker = yield* Effect.forkChild(gate.enter);
        yield* gate.entered;
        expect(yield* gate.isOpen).toBe(true);

        yield* gate.release;
        expect(yield* Fiber.join(worker)).toBe("released");
        expect(yield* gate.isOpen).toBe(false);

        const sleeps = yield* sleepWitness(sync.diagnostics);

        const sleeper = yield* Effect.forkChild(
          Effect.sleep("30 seconds").pipe(
            Effect.as("done" as const),
            sleeps.provide
          )
        );

        yield* sleeps.awaitArmed("30 seconds");
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(sleeper)).toBe("done");
      })
  );

  it.effect(
    "memoryFileSystemLayer enforces exclusive creation and NotFound errors",
    () =>
      Effect.gen(function* verifyMemoryFs() {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "mem-" });
        const file = `${dir}/record.json`;

        yield* fs.writeFileString(file, '{"ok":true}', { flag: "wx" });
        expect(yield* fs.readFileString(file)).toBe('{"ok":true}');

        const duplicate = yield* Effect.exit(
          fs.writeFileString(file, '{"ok":false}', { flag: "wx" })
        );

        expect(Exit.isFailure(duplicate)).toBe(true);

        const missing = yield* Effect.exit(
          fs.readFileString(`${dir}/missing.json`)
        );

        expect(Exit.isFailure(missing)).toBe(true);
      }).pipe(Effect.provide(memoryFileSystemLayer))
  );

  test("isolatedTestEnv redirects HOME, TMPDIR, and XDG directories inside scratch", () => {
    const root = makeTestDir("starter-env-");
    const env = isolatedTestEnv(root);

    expect(env["HOME"]?.startsWith(root)).toBe(true);
    expect(env["TMPDIR"]?.startsWith(root)).toBe(true);
    expect(env["XDG_CONFIG_HOME"]?.startsWith(root)).toBe(true);
    expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
  });

  it.effect(
    "missingPaths detects uncovered fields and checkProperty validates schemas",
    () =>
      Effect.gen(function* verifySchemaCoverage() {
        const RecordSchema = Schema.Struct({
          id: Schema.String,
          note: Schema.optionalKey(Schema.String),
        });

        const encoded = SchemaAST.toEncoded(RecordSchema.ast);
        expect(missingPaths(encoded, [{ id: "1" }])).toEqual([".note"]);
        expect(
          missingPaths(encoded, [{ id: "1" }, { id: "2", note: "covered" }])
        ).toEqual([]);

        const arb = Arbitrary.schema(RecordSchema);
        yield* checkProperty(
          arb,
          (value) =>
            Effect.sync(() => {
              expect(Predicate.isString(value.id)).toBe(true);
            }),
          { runs: 25 }
        );
      })
  );

  it.effect(
    "ingress contract rejects invalid presence without mutating state",
    () =>
      Effect.gen(function* verifyIngressContract() {
        const CommandInput = Schema.Struct({
          cursor: Schema.optionalKey(Schema.NonEmptyString),
          name: Schema.NonEmptyString,
        });

        const writes = yield* Ref.make<readonly string[]>([]);

        const handleIngress = (raw: Schema.Json) =>
          Schema.decodeUnknownEffect(CommandInput)(raw).pipe(
            Effect.tap((decoded) =>
              Ref.update(writes, (current) => [...current, decoded.name])
            )
          );

        const omitted = yield* handleIngress({ name: "ada" });
        expect(omitted).toEqual({ name: "ada" });

        const valid = yield* handleIngress({ cursor: "c1", name: "grace" });
        expect(valid).toEqual({ cursor: "c1", name: "grace" });

        for (const invalid of [
          { cursor: null, name: "bad-null" },
          { cursor: "", name: "bad-empty" },
        ]) {
          const outcome = yield* Effect.exit(handleIngress(invalid));
          expect(Exit.isFailure(outcome)).toBe(true);
        }

        expect(yield* Ref.get(writes)).toEqual(["ada", "grace"]);
      })
  );

  it.effect(
    "least-authority recipe proves read operations cannot require write services",
    () =>
      Effect.gen(function* verifyLeastAuthority() {
        class RecordReads extends Context.Service<
          RecordReads,
          { readonly get: (id: string) => Effect.Effect<string> }
        >()("app/RecordReads") {}

        class RecordWrites extends Context.Service<
          RecordWrites,
          {
            readonly put: (id: string, value: string) => Effect.Effect<void>;
          }
        >()("app/RecordWrites") {}

        const readOnly = Effect.gen(function* readRecord() {
          const reads = yield* RecordReads;

          return yield* reads.get("a");
        });

        type AssertNoWriteAuthority<Services, Forbidden> =
          Extract<Services, Forbidden> extends never ? true : never;

        const proof: AssertNoWriteAuthority<
          Effect.Services<typeof readOnly>,
          RecordWrites
        > = true;

        expect(proof).toBe(true);

        const value = yield* readOnly.pipe(
          Effect.provide(
            Layer.succeed(
              RecordReads,
              RecordReads.of({ get: (id) => Effect.succeed(`value:${id}`) })
            )
          )
        );

        expect(value).toBe("value:a");
      })
  );
});
