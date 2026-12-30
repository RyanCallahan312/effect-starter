import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Redacted, Schema } from "effect";
import { describe, expect, test } from "vitest";

import {
  ADVERSARIAL_BIGINTS,
  ADVERSARIAL_KEYS,
  ADVERSARIAL_NUMBERS,
  ADVERSARIAL_STRINGS,
  assertNoSecretLeak,
  assertPrototypeKeySafe,
  assertPrototypeKeySafeEffect,
  nullPrototypeObject,
  throwingGetterObject,
  withNonEnumerableSecret,
} from "#adversarial";
import { BunBinaryNotFound, resolveBun } from "#bun";
import { browserChildEnvironment } from "#child-environment";
import { scopedTestDir } from "#env";
import { checkPackedLinks, checkSourceMaps, PackedCheckError } from "#packed";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

describe("adversarial fixtures and prototype-key guards", () => {
  test("provides adversarial keys, bigints, strings, numbers, and null-prototype dicts", () => {
    expect(ADVERSARIAL_KEYS).toContain("__proto__");
    expect(ADVERSARIAL_KEYS).toContain("constructor");
    expect(ADVERSARIAL_KEYS).toContain("toString");

    for (const value of ADVERSARIAL_BIGINTS) {
      const magnitude = value < 0n ? -value : value;
      expect(magnitude > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    }

    expect(ADVERSARIAL_STRINGS).toContain("日本語");
    expect(ADVERSARIAL_STRINGS).toContain("\0");
    expect(ADVERSARIAL_NUMBERS.some((n) => Number.isNaN(n))).toBe(true);
    expect(ADVERSARIAL_NUMBERS).toContain(Number.POSITIVE_INFINITY);
    expect(ADVERSARIAL_NUMBERS).toContain(Number.NEGATIVE_INFINITY);

    const dict = nullPrototypeObject<number>([
      ["__proto__", 1],
      ["toString", 2],
    ]);

    expect(Object.getPrototypeOf(dict)).toBeNull();
    expect(Object.hasOwn(dict, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(dict, "__proto__")?.value).toBe(1);
    expect(Object.getOwnPropertyDescriptor(dict, "toString")?.value).toBe(2);

    const exploding = throwingGetterObject("boom");

    expect(() => Object.entries(exploding)).toThrow(
      /Exploding getter for boom/u
    );
  });

  test("assertNoSecretLeak detects hidden non-enumerable secrets while allowing Redacted values", () => {
    const secret = "top-secret-credential";
    const hidden = withNonEnumerableSecret({ ok: true }, secret, "token");
    expect(Object.keys(hidden)).toEqual(["ok"]);

    expect(() => {
      assertNoSecretLeak(hidden, [secret]);
    }).toThrow(/Secret at index 0/u);

    const safe = { token: Redacted.make(secret) };

    expect(() => {
      assertNoSecretLeak(safe, [secret]);
    }).not.toThrow();
  });

  it.effect(
    "assertPrototypeKeySafe accepts safe Map lookups and rejects leaky plain-object lookups",
    () =>
      Effect.gen(function* verifyPrototypeKeySafety() {
        const map = new Map<string, number>([["allowed", 42]]);

        const safeResults = assertPrototypeKeySafe((key) => map.get(key));
        expect(safeResults.every((value) => value === undefined)).toBe(true);

        const effectResults = yield* assertPrototypeKeySafeEffect((key) =>
          Effect.sync(() => map.get(key))
        );

        expect(effectResults.every((value) => value === undefined)).toBe(true);

        const plain: Record<string, number> = Object.fromEntries([]);

        expect(() => {
          assertPrototypeKeySafe((key) => plain[key]);
        }).toThrow(/leaked/u);
      })
  );
});

describe("browserChildEnvironment loopback firewall", () => {
  test("forwards only base process paths when LOCAL_CLOUD is disabled", () => {
    const result = browserChildEnvironment("scope-1", {
      AWS_SECRET_ACCESS_KEY: "must-not-leak",
      DATABASE_URL: "postgres://remote.example.com/prod",
      PATH: "/usr/bin",
      PATHEXT: ".EXE",
      SystemRoot: "C:\\Windows",
    });

    expect(result).toEqual({
      PATH: "/usr/bin",
      PATHEXT: ".EXE",
      SystemRoot: "C:\\Windows",
    });
  });

  test("accepts loopback DB/S3 endpoints when LOCAL_CLOUD=1 and rejects non-loopback hosts", () => {
    const valid = browserChildEnvironment("test-scope", {
      DATABASE_URL: "postgres://127.0.0.1:5432/app",
      LOCAL_CLOUD: "1",
      PATH: "/usr/bin",
      S3_ACCESS_KEY_ID: "minio",
      S3_BUCKET: "local-bucket",
      S3_ENDPOINT: "http://localhost:9000",
      S3_SECRET_ACCESS_KEY: "minio-secret",
    });

    expect(valid).toMatchObject({
      DATABASE_URL: "postgres://127.0.0.1:5432/app",
      S3_BUCKET: "local-bucket",
      S3_ENDPOINT: "http://localhost:9000",
      S3_REGION: "auto",
      STORAGE_SCOPE: "test-scope",
    });

    expect(() =>
      browserChildEnvironment("test-scope", {
        DATABASE_URL: "postgres://db.prod.example.com:5432/app",
        LOCAL_CLOUD: "1",
        S3_ACCESS_KEY_ID: "key",
        S3_BUCKET: "bucket",
        S3_ENDPOINT: "http://127.0.0.1:9000",
        S3_SECRET_ACCESS_KEY: "secret",
      })
    ).toThrow(/loopback/u);

    expect(() =>
      browserChildEnvironment("test-scope", {
        DATABASE_URL: "postgres://127.0.0.1:5432/app",
        LOCAL_CLOUD: "1",
        S3_ENDPOINT: "http://127.0.0.1:9000",
      })
    ).toThrow(/Supply complete local cloud fixture settings/u);
  });
});

describe("resolveBun", () => {
  it.live(
    "resolves an executable Bun binary from PATH and rejects empty PATH",
    () =>
      Effect.gen(function* verifyResolveBun() {
        const paths = yield* Path.Path;
        const bunDir = paths.dirname(process.execPath);
        const found = yield* resolveBun({ PATH: bunDir });
        expect(paths.dirname(found)).toBe(bunDir);

        const failure = yield* Effect.flip(resolveBun({ PATH: "" }));
        expect(Schema.is(BunBinaryNotFound)(failure)).toBe(true);
        expect(failure.message).toMatch(
          /No executable Bun installation found/u
        );
      }).pipe(Effect.provide(BunServices.layer))
  );
});

describe("packed artifact checks", () => {
  it.live("checkPackedLinks validates relative links and heading anchors", () =>
    Effect.gen(function* verifyPackedLinks() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const dir = yield* scopedTestDir("packed-links-");
      yield* fs.makeDirectory(paths.join(dir, "docs"), { recursive: true });
      yield* fs.writeFileString(
        paths.join(dir, "README.md"),
        "# Intro\n\nSee [Guide](docs/guide.md#getting-started) and [Web](https://example.com).\n"
      );
      yield* fs.writeFileString(
        paths.join(dir, "docs", "guide.md"),
        "# Getting Started\n\nBack to [Intro](../README.md#intro).\n"
      );

      const files = ["package/README.md", "package/docs/guide.md"];
      yield* checkPackedLinks(dir, files);

      yield* fs.writeFileString(
        paths.join(dir, "README.md"),
        "# Intro\n\nBroken [Anchor](docs/guide.md#does-not-exist).\n"
      );

      const badAnchor = yield* Effect.flip(checkPackedLinks(dir, files));
      expect(Schema.is(PackedCheckError)(badAnchor)).toBe(true);
      expect(badAnchor.message).toMatch(/docs\/guide\.md#does-not-exist/u);

      yield* fs.writeFileString(
        paths.join(dir, "README.md"),
        "# Intro\n\nMissing [File](docs/missing.md).\n"
      );

      const missingFile = yield* Effect.flip(checkPackedLinks(dir, files));
      expect(Schema.is(PackedCheckError)(missingFile)).toBe(true);
      expect(missingFile.message).toMatch(/docs\/missing\.md/u);
    }).pipe(Effect.provide(BunServices.layer))
  );

  it.live(
    "checkSourceMaps verifies emitted sourcemap targets and rejects broken sources",
    () =>
      Effect.gen(function* verifySourceMaps() {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const dir = yield* scopedTestDir("packed-maps-");
        yield* fs.makeDirectory(paths.join(dir, "dist"), { recursive: true });
        yield* fs.writeFileString(
          paths.join(dir, "dist", "index.js.map"),
          yield* encodeJson({
            file: "index.js",
            sources: ["../src/index.ts"],
          })
        );

        const files = ["package/dist/index.js", "package/dist/index.js.map"];
        yield* checkSourceMaps(dir, files);

        yield* fs.writeFileString(
          paths.join(dir, "dist", "index.js.map"),
          yield* encodeJson({
            file: "index.js",
            sources: ["../wrong/index.ts"],
          })
        );

        const broken = yield* Effect.flip(checkSourceMaps(dir, files));
        expect(Schema.is(PackedCheckError)(broken)).toBe(true);
      }).pipe(Effect.provide(BunServices.layer))
  );
});
