import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import nodePath from "node:path";

import { Effect, FileSystem, Path } from "effect";
import { onTestFinished } from "vitest";

const preservedAmbientKeys = [
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "PATH",
  "PATHEXT",
  "SHELL",
  "SYSTEMROOT",
  "TERM",
  "TZ",
  "WINDIR",
] as const;

/** Builds an allowlisted subprocess environment with private HOME, TMP and XDG directories. */
export const isolatedTestEnv = Effect.fn("Testing.isolatedTestEnv")(
  function* isolatedTestEnv(
    directory: string,
    extra: Readonly<Record<string, string>> = {},
    ambientEnv: Readonly<Record<string, string | undefined>> = process.env
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(directory);
    const env: Record<string, string> = {};

    const ambientKeys = new Map(
      Object.keys(ambientEnv).map((name) => [name.toUpperCase(), name])
    );

    for (const key of preservedAmbientKeys) {
      const source = ambientKeys.get(key);

      const value =
        ambientEnv[key] ??
        (source === undefined ? undefined : ambientEnv[source]);

      if (value !== undefined) {
        env[key] = value;
      }
    }

    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const xdgCache = path.join(root, "xdg", "cache");
    const xdgConfig = path.join(root, "xdg", "config");
    const xdgData = path.join(root, "xdg", "data");
    const xdgState = path.join(root, "xdg", "state");

    for (const dir of [home, tmp, xdgCache, xdgConfig, xdgData, xdgState]) {
      yield* fs.makeDirectory(dir, { recursive: true });
    }

    return {
      ...env,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      HOME: home,
      NO_COLOR: "1",
      TEMP: tmp,
      TMP: tmp,
      TMPDIR: tmp,
      USERPROFILE: home,
      XDG_CACHE_HOME: xdgCache,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_STATE_HOME: xdgState,
      ...extra,
    };
  }
);

/** The caller's Scope removes the directory on success, failure or interruption. */
export const scopedTestDir = Effect.fn("Testing.scopedTestDir")(
  function* scopedDirectory(prefix?: string) {
    const fs = yield* FileSystem.FileSystem;

    const dir = yield* fs.makeTempDirectoryScoped({
      prefix: prefix ?? "effect-starter-test-",
    });

    return yield* fs.realPath(dir);
  }
);

const ambientCloudCredentialKeys = [
  "ALCHEMY_PASSWORD",
  "ALCHEMY_PROFILE",
  "ALCHEMY_SECRET_KEY",
  "ALCHEMY_STAGE",
  "ALCHEMY_STATE_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_DEFAULT_PROFILE",
  "AWS_PROFILE",
  "AWS_ROLE_ARN",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SECURITY_TOKEN",
  "AWS_SESSION_TOKEN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_EMAIL",
] as const;

const localCloudKeys = [
  "DATABASE_URL",
  "S3_ACCESS_KEY_ID",
  "S3_BUCKET",
  "S3_ENDPOINT",
  "S3_SECRET_ACCESS_KEY",
  "S3_SESSION_TOKEN",
] as const;

/** Strips ambient cloud credentials and redirects `~/.aws` and `~/.alchemy` lookups to `devNull`. */
export const sanitizeAmbientCloudEnv = (
  env: Record<string, string | undefined> = process.env
): void => {
  const keysByUpper = new Map<string, string[]>();

  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    const bucket = keysByUpper.get(upper) ?? [];
    bucket.push(key);
    keysByUpper.set(upper, bucket);
  }

  const removeKeys = (names: readonly string[]) => {
    for (const name of names) {
      for (const existing of keysByUpper.get(name) ?? []) {
        Reflect.deleteProperty(env, existing);
      }
    }
  };

  removeKeys(ambientCloudCredentialKeys);

  if (env["LOCAL_CLOUD"] !== "1") {
    removeKeys(localCloudKeys);
  }

  // Why: Redirecting SDK config/profile files to devNull stops tests from
  // silently reading developer credentials from ~/.aws or ~/.alchemy without
  // breaking HOME/USERPROFILE for Bun, Vitest, or TypeScript tooling.
  env["ALCHEMY_HOME"] = devNull;
  env["AWS_CONFIG_FILE"] = devNull;
  env["AWS_EC2_METADATA_DISABLED"] = "true";
  env["AWS_SDK_LOAD_CONFIG"] = "0";
  env["AWS_SHARED_CREDENTIALS_FILE"] = devNull;
};

/** Creates a temporary directory cleaned up automatically when the current Vitest test finishes. */
export const makeTestDir = (prefix = "effect-starter-test-"): string => {
  const dir = realpathSync(mkdtempSync(nodePath.join(tmpdir(), prefix)));
  onTestFinished(() => {
    rmSync(dir, { force: true, recursive: true });
  });

  return dir;
};
