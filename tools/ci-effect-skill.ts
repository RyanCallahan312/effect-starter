import { spawnSync } from "node:child_process";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

interface CheckStep {
  readonly args: readonly string[];
  readonly command: string;
  readonly quietStderr: boolean;
  readonly title: string;
}

const steps: readonly CheckStep[] = [
  {
    args: [".agents/skills/effect-ts/scripts/check-links.ts"],
    command: "bun",
    quietStderr: true,
    title: "effect-ts skill links",
  },
  {
    args: [".agents/skills/effect-ts/scripts/verify-apis.ts"],
    command: "bun",
    quietStderr: true,
    title: "effect-ts skill APIs",
  },
  {
    args: [".agents/skills/effect-ts/scripts/typecheck-examples.ts", "--test"],
    command: "bun",
    quietStderr: true,
    title: "effect-ts skill examples and tests",
  },
  {
    args: ["test", "./.agents/skills/effect-ts/scripts/scripts.test.ts"],
    command: "bun",
    quietStderr: false,
    title: "effect-ts skill validator tests",
  },
];

for (const step of steps) {
  const result = spawnSync(step.command, [...step.args], {
    cwd: repoRoot,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    process.stderr.write(
      `${step.title} failed with exit code ${String(result.status)}\n${result.stdout}${result.stderr}`
    );
    process.exit(result.status ?? 1);
  }

  if (step.quietStderr && result.stderr.trim() !== "") {
    process.stderr.write(
      `${step.title} exited 0 but emitted unexpected stderr:\n${result.stderr}`
    );
    process.exit(1);
  }
}
