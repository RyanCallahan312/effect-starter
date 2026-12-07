import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";

import { afterAll, onTestFinished } from "vitest";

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

const assertInside = (root: string, candidate: string, name: string) => {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);

  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `isolatedTestEnv: ${name} (${resolvedCandidate}) must stay inside ${resolvedRoot}`
    );
  }

  return resolvedCandidate;
};

/**
 * Builds a strict allowlisted environment redirecting HOME, TMPDIR, and XDG directories
 * inside `root` while neutralizing ambient Git config and color flags.
 */
export const isolatedTestEnv = (
  root: string,
  extra: Readonly<Record<string, string>> = {}
) => {
  const env: Record<string, string> = {};

  for (const key of preservedAmbientKeys) {
    const value = process.env[key];

    if (value !== undefined) {
      env[key] = value;
    }
  }

  const home = assertInside(root, path.join(root, "home"), "HOME");
  const tmp = assertInside(root, path.join(root, "tmp"), "TMPDIR");

  const xdgCache = assertInside(
    root,
    path.join(root, "xdg/cache"),
    "XDG_CACHE_HOME"
  );

  const xdgConfig = assertInside(
    root,
    path.join(root, "xdg/config"),
    "XDG_CONFIG_HOME"
  );

  const xdgData = assertInside(
    root,
    path.join(root, "xdg/data"),
    "XDG_DATA_HOME"
  );

  const xdgState = assertInside(
    root,
    path.join(root, "xdg/state"),
    "XDG_STATE_HOME"
  );

  for (const dir of [home, tmp, xdgCache, xdgConfig, xdgData, xdgState]) {
    mkdirSync(dir, { recursive: true });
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
};

/** Creates a temporary directory cleaned up automatically when the current Vitest test finishes. */
export const makeTestDir = (prefix = "effect-starter-test-"): string => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  onTestFinished(() => {
    rmSync(dir, { force: true, recursive: true });
  });

  return dir;
};

/** Creates a temporary directory cleaned up automatically when the current Vitest suite finishes. */
export const makeSuiteDir = (prefix = "effect-starter-suite-"): string => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  afterAll(() => {
    rmSync(dir, { force: true, recursive: true });
  });

  return dir;
};
