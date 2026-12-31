import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, Stream } from "effect";

import {
  encodeJson,
  repoRoot,
  runCommand,
  writeFile,
  writeManifest,
} from "./helpers.ts";
import { scopedTransientDir } from "./transient-dir.ts";

const crowded = `export const example = "return; if (name)";
// Why: Keep this comment with the function.
export const width = (value: string) => {
  const text = value.trim();
  return text.length;
};
`;

const spaced = crowded
  .replace(";\n//", ";\n\n//")
  .replace(";\n  return", ";\n\n  return");

const semantic = `import { Effect } from "effect";

export const isOpen = (state: string) => state === "Open";

export const run = Effect.gen(function* run() {
  yield* Effect.context<unknown>();

  return yield* Effect.fail<unknown>("boom");
});

export const count: number = "wrong";
`;

const workspace = Effect.fnUntraced(function* workspace() {
  const cwd = yield* scopedTransientDir(yield* repoRoot());
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  yield* writeManifest(cwd, {
    private: true,
    type: "module",
    workspaces: ["packages/*"],
  });
  yield* writeFile(
    cwd,
    "oxlint.config.ts",
    'export { default } from "../oxlint.config.ts";'
  );
  yield* writeFile(
    cwd,
    "oxfmt.config.ts",
    'export { default } from "../oxfmt.config.ts";'
  );
  yield* writeFile(
    cwd,
    "run.ts",
    `
    import { BunServices } from "@effect/platform-bun";
    import { Effect } from "effect";
    import { fixTargets } from "../tooling/src/commands/fix.ts";
    import { runMainStderr } from "../tooling/src/runtime/runtime-stderr.ts";
    const [verify, diagnose, ...targets] = process.argv.slice(2);
    runMainStderr(fixTargets(targets, verify === "yes", diagnose === "yes").pipe(Effect.provide(BunServices.layer)));
  `
  );

  for (const name of ["one", "two"]) {
    const dir = path.join(cwd, "packages", name);
    yield* writeManifest(dir, {
      name: `@fixture/${name}`,
      type: "module",
      scripts:
        name === "one"
          ? {
              typecheck: "tsrs --noEmit -p tsconfig.json",
              test: `bun -e "throw Error('test sentinel')"`,
            }
          : { typecheck: "tsrs --noEmit -p tsconfig.json" },
    });
    yield* writeFile(
      dir,
      "tsconfig.json",
      yield* encodeJson({
        extends: "../../../tsconfig.base.json",
        compilerOptions: { composite: false, incremental: false },
        include: ["src/**/*.ts"],
      })
    );
    yield* writeFile(dir, "src/entry.ts", spaced);
  }

  const entry = "packages/one/src/entry.ts";

  return {
    entry,
    write: (text: string) => writeFile(cwd, entry, text),
    read: () =>
      fs
        .stream(path.join(cwd, entry))
        .pipe(Stream.decodeText(), Stream.mkString),
    run: (verify: boolean, diagnose: boolean, ...targets: string[]) =>
      runCommand(
        process.execPath,
        ["run.ts", verify ? "yes" : "no", diagnose ? "yes" : "no", ...targets],
        { cwd }
      ),
  };
});

layer(BunServices.layer, { excludeTestServices: true })(
  "Fix diagnostics",
  (it) => {
    it.effect(
      "preflight preserves source and reports lint and compiler failures without tests",
      () =>
        Effect.gen(function* preflight() {
          const fixture = yield* workspace();
          const original = `${semantic}\n${crowded}`;
          yield* fixture.write(original);

          const result = yield* fixture.run(false, true, fixture.entry);
          const output = result.stdout + result.stderr;

          expect(yield* fixture.read()).toBe(original);
          expect(result.status).toBe(1);
          expect(output).toContain("strict(no-name-comparison)");
          expect(output).toContain("anti-slop(require-readable-spacing)");
          expect(output).toContain("TS377030");
          expect(output).toContain("TS2322");
          expect(output).toContain("bun run fix <paths>");
          expect(output).toContain("owner predicate");
          expect(output).toContain("Trace the first");
          expect(output).not.toContain("test sentinel");
        })
    );

    it.effect(
      "keeps lint-only and typecheck-only preflight failures fatal",
      () =>
        Effect.gen(function* singleFailure() {
          const fixture = yield* workspace();
          yield* fixture.write(crowded);

          const lint = yield* fixture.run(false, true, fixture.entry);
          expect(lint.status).toBe(1);
          expect(lint.stdout).toContain("packages/one typecheck: passed");
          expect(lint.stderr).toContain("oxlint exited with code 1");

          yield* fixture.write('export const count: number = "wrong";\n');

          const types = yield* fixture.run(false, true, fixture.entry);
          expect(types.status).toBe(1);
          expect(types.stderr).toContain("TS2322");
          expect(types.stderr).not.toContain("oxlint exited");
        })
    );

    it.effect(
      "checks overlapping owners once, including a workspace with only typecheck",
      () =>
        Effect.gen(function* owners() {
          const fixture = yield* workspace();

          const result = yield* fixture.run(
            false,
            true,
            fixture.entry,
            "./packages/one",
            "packages/two/src"
          );

          expect(result.status, result.stderr + result.stdout).toBe(0);
          expect(
            result.stdout.match(/packages\/one typecheck: passed/gu)
          ).toHaveLength(1);
          expect(
            result.stdout.match(/packages\/two typecheck: passed/gu)
          ).toHaveLength(1);
        })
    );

    it.effect(
      "rejects conflicting modes and invalid paths before formatting",
      () =>
        Effect.gen(function* reject() {
          const fixture = yield* workspace();
          yield* fixture.write(crowded);

          for (const args of [
            [fixture.entry, "package.json"],
            [fixture.entry, "packages/missing"],
            [],
          ]) {
            const result = yield* fixture.run(false, true, ...args);
            expect(result.status).toBe(1);
            expect(result.stderr).toContain("fix --diagnose");
          }

          const missingTest = yield* fixture.run(
            true,
            false,
            fixture.entry,
            "packages/two"
          );

          expect(missingTest.status).toBe(1);
          expect(missingTest.stderr).toContain("typecheck and test");
          expect(yield* fixture.read()).toBe(crowded);

          const conflict = yield* fixture.run(true, true, fixture.entry);
          expect(conflict.status).toBe(1);
          expect(conflict.stderr).toContain("--verify and --diagnose");
          expect(yield* fixture.read()).toBe(crowded);
        })
    );

    it.effect(
      "native whitespace fixes preserve comments and strings and settle in one run",
      () =>
        Effect.gen(function* spacing() {
          const fixture = yield* workspace();
          yield* fixture.write(crowded);

          for (const pass of [1, 2]) {
            const result = yield* fixture.run(false, false, fixture.entry);
            expect(
              result.status,
              `pass ${pass}: ${result.stderr}${result.stdout}`
            ).toBe(0);
            expect(yield* fixture.read()).toBe(spaced);
          }
        })
    );

    it.effect(
      "settles spacing when the last format wraps an expanded native fix",
      () =>
        Effect.gen(function* expansion() {
          const fixture = yield* workspace();
          yield* fixture.write(`export const input = "42";
export const numericValueForTheCurrentTransactionRecord = parseInt(input, 16);
export const next = 1;
`);
          const result = yield* fixture.run(false, false, fixture.entry);
          const after = yield* fixture.read();

          expect(result.status, result.stdout + result.stderr).toBe(0);
          expect(after).toContain('"42";\n\nexport const numeric');
          expect(after).toContain("Number.parseInt(\n");
          expect(after).toContain(";\n\nexport const next");

          const clean = yield* fixture.run(false, true, fixture.entry);
          expect(clean.status, clean.stdout + clean.stderr).toBe(0);

          const again = yield* fixture.run(false, false, fixture.entry);
          expect(again.status).toBe(0);
          expect(yield* fixture.read()).toBe(after);
        })
    );

    it.effect(
      "verification preserves semantic failures and runs all checks after lint fails",
      () =>
        Effect.gen(function* verification() {
          const fixture = yield* workspace();
          yield* fixture.write(semantic);

          const result = yield* fixture.run(true, false, fixture.entry);
          const output = result.stdout + result.stderr;

          expect(result.status).toBe(1);
          expect(output).toContain("strict(no-name-comparison)");
          expect(output).toContain("owner predicate");
          expect(output).toContain("TS377030");
          expect(output).toContain("Trace the first");
          expect(output).toContain("TS2322");
          expect(output).toContain("test sentinel");
          expect(yield* fixture.read()).toBe(semantic);
        })
    );
  }
);
