import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import * as Schema from "effect/Schema";

const repoRoot = path.resolve(import.meta.dirname, "..");
const coreRoot = path.join(repoRoot, "packages/core");

const CoreManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    exports: Schema.Record(Schema.String, Schema.String),
    name: Schema.String,
    optionalDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    peerDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
  })
);

interface CommandOutput {
  readonly stderr: string;
  readonly stdout: string;
}

const runChecked = (
  command: string,
  args: readonly string[],
  cwd: string
): CommandOutput => {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    throw result.error;
  }

  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} exited ${String(result.status)}:\n${result.stdout}${result.stderr}`
  );

  return { stderr: result.stderr, stdout: result.stdout };
};

describe("package artifact and runtime contract", () => {
  test("packed tarball includes every export target and leaks no protocol ranges", () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "effect-starter-pack-"));

    try {
      const tarball = path.join(scratch, "core.tgz");
      runChecked(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--filename", tarball],
        coreRoot
      );
      assert.ok(existsSync(tarball), "bun pm pack must produce tarball");

      const listing = runChecked("tar", ["-tzf", tarball], scratch).stdout;

      const entries = new Set(
        listing
          .split(/\r?\n/u)
          .map((entry) => entry.trim())
          .filter(Boolean)
      );

      const packedManifestText = runChecked(
        "tar",
        ["-xOf", tarball, "package/package.json"],
        scratch
      ).stdout;

      const manifest =
        Schema.decodeSync(CoreManifestSchema)(packedManifestText);

      for (const [subpath, target] of Object.entries(manifest.exports)) {
        assert.match(
          target,
          /^\.\//u,
          `export ${subpath} target must be relative: ${target}`
        );
        const archiveEntry = `package/${target.slice(2)}`;
        assert.ok(
          entries.has(archiveEntry),
          `packed tarball is missing export target ${archiveEntry} for ${subpath}`
        );
      }

      for (const group of [
        manifest.dependencies,
        manifest.peerDependencies,
        manifest.optionalDependencies,
      ]) {
        for (const [dep, range] of Object.entries(group ?? {})) {
          assert.ok(
            !range.startsWith("catalog:") && !range.startsWith("workspace:"),
            `packed manifest leaked protocol version for ${dep}: ${range}`
          );
        }
      }
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  test("built entrypoint loads cleanly in fresh isolated Node with zero noise", () => {
    const distEntry = path.join(coreRoot, "dist/index.js");
    assert.ok(
      existsSync(distEntry),
      "packages/core/dist/index.js must exist before running package contract"
    );

    const url = pathToFileURL(distEntry).href;

    const script = [
      `const mod = await import(${JSON.stringify(url)});`,
      'const { Effect } = await import("effect");',
      'const greeting = await Effect.runPromise(mod.greet("Ada"));',
      'if (greeting !== "Hello, Ada!") throw new Error("unexpected: " + greeting);',
    ].join(" ");

    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        cwd: repoRoot,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    if (result.error) {
      throw result.error;
    }

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, "", "isolated import must emit no stdout");
    assert.equal(result.stderr, "", "isolated import must emit no stderr");
  });

  test("workspace packages and adapters resolve the same single Effect installation", () => {
    const fromRoot = createRequire(path.join(repoRoot, "package.json"));
    const fromCore = createRequire(path.join(coreRoot, "package.json"));

    const fromPlatformNode = createRequire(
      fromRoot.resolve("@effect/platform-node/package.json")
    );

    const rootEffect = realpathSync(fromRoot.resolve("effect/package.json"));
    const coreEffect = realpathSync(fromCore.resolve("effect/package.json"));

    const platformEffect = realpathSync(
      fromPlatformNode.resolve("effect/package.json")
    );

    assert.equal(coreEffect, rootEffect);
    assert.equal(platformEffect, rootEffect);

    const rootVersion = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
    )(readFileSync(rootEffect, "utf-8")).version;

    assert.ok(rootVersion.length > 0);
  });
});
