import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

const collectFiles = (
  directory: string,
  predicate: (relative: string) => boolean
): string[] => {
  const results: string[] = [];

  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === ".cache"
      ) {
        continue;
      }

      const full = path.join(current, entry.name);
      const relative = path.relative(repoRoot, full).replaceAll(path.sep, "/");

      if (entry.isDirectory()) {
        visit(full);
      } else if (predicate(relative)) {
        results.push(relative);
      }
    }
  };

  visit(directory);

  return results.toSorted();
};

const tapResultPattern =
  /^# (?<key>tests|suites|pass|fail|cancelled|skipped|todo) (?<count>\d+)$/u;

const tapLinePattern =
  /^(?:TAP version 13|\s*1\.\.\d+|\s*(?:ok|not ok) \d+.*|\s*# Subtest: .*|\s*---\s*|\s*\.\.\.\s*|\s+duration_ms: .*|\s+type: .*|\s*# duration_ms .*)$/u;

const parseTapLines = (stdout: string) => {
  const counts = new Map<string, number>();
  const unexpected: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();

    if (line === "") {
      continue;
    }

    const summary = tapResultPattern.exec(line);

    if (summary?.groups) {
      const { count, key } = summary.groups;

      if (key !== undefined && count !== undefined) {
        counts.set(key, Number(count));
      }

      continue;
    }

    if (!tapLinePattern.test(line)) {
      unexpected.push(`unexpected TAP output line: ${line}`);
    }
  }

  return { counts, unexpected };
};

export const validateNodeTap = (
  status: number | null,
  stdout: string,
  stderr: string
): readonly string[] => {
  const { counts, unexpected } = parseTapLines(stdout);
  const errors: string[] = [...unexpected];

  if (status !== 0) {
    errors.push(`node --test exited with status ${String(status)}`);
  }

  if (stderr.trim() !== "") {
    errors.push(`node --test emitted unexpected stderr:\n${stderr}`);
  }

  const tests = counts.get("tests") ?? 0;
  const pass = counts.get("pass") ?? 0;
  const fail = counts.get("fail") ?? 0;
  const cancelled = counts.get("cancelled") ?? 0;
  const skipped = counts.get("skipped") ?? 0;
  const todo = counts.get("todo") ?? 0;

  if (tests === 0 || pass === 0) {
    errors.push(`expected at least one passing test (got ${tests})`);
  }

  if (fail !== 0 || cancelled !== 0 || skipped !== 0 || todo !== 0) {
    errors.push(
      `unexpected non-pass test counts: fail=${fail}, cancelled=${cancelled}, skipped=${skipped}, todo=${todo}`
    );
  }

  return errors;
};

const run = () => {
  const toolTests = collectFiles(path.join(repoRoot, "tools"), (relative) =>
    relative.endsWith(".test.ts")
  );

  if (toolTests.length === 0) {
    process.stderr.write("No tool test files found under tools/\n");
    process.exit(1);
  }

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-isolation=none",
      "--test-reporter=tap",
      "--test-timeout=60000",
      ...toolTests,
    ],
    {
      cwd: repoRoot,
      encoding: "utf-8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  if (result.error) {
    throw result.error;
  }

  const errors = validateNodeTap(result.status, result.stdout, result.stderr);

  if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n\n${result.stdout}`);
    process.exit(1);
  }

  process.stdout.write(
    `tools tests: ${toolTests.length} suite file(s) passed cleanly\n`
  );
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === import.meta.filename
) {
  run();
}
