import path from "node:path";

import { Array, Effect, Order } from "effect";

import { ArchitectureViolation, readModuleEdges } from "#compiler";
import type { Edge, ProjectOptions } from "#compiler";

const eagerCycles = (edges: readonly Edge[]): readonly string[] => {
  const adjacency = new Map<string, Set<string>>();

  for (const edge of edges) {
    if (edge.kind !== "eager") {
      continue;
    }

    const targets = adjacency.get(edge.from) ?? new Set<string>();
    targets.add(edge.to);
    adjacency.set(edge.from, targets);
  }

  const cycles: string[] = [];
  const visited = new Set<string>();

  for (const start of Array.sort(adjacency.keys(), Order.String)) {
    if (visited.has(start)) {
      continue;
    }

    const queue: (readonly string[])[] = [[start]];
    const seen = new Set<string>([start]);

    while (queue.length > 0) {
      const currentPath = queue.shift();

      if (!currentPath) {
        break;
      }

      const tail = currentPath.at(-1);

      if (tail === undefined) {
        continue;
      }

      const neighbors = adjacency.get(tail);
      const ordered = neighbors ? Array.sort(neighbors, Order.String) : [];

      for (const next of ordered) {
        if (next === start) {
          const cycle = [...currentPath, start];

          for (const member of currentPath) {
            visited.add(member);
          }

          cycles.push(`Eager module cycle: ${cycle.join(" -> ")}`);
          queue.length = 0;
          break;
        }

        if (!seen.has(next)) {
          seen.add(next);
          queue.push([...currentPath, next]);
        }
      }
    }
  }

  return cycles;
};

const check = (violations: readonly string[]) =>
  violations.length === 0
    ? Effect.void
    : Effect.fail(
        new ArchitectureViolation({ message: violations.join("\n") })
      );

/** Verify the emitted static module graph, not type-only or dynamic imports. */
export const assertAcyclicModules = Effect.fn("Testing.assertAcyclicModules")(
  function* assertAcyclic(options: ProjectOptions) {
    const edges = yield* Effect.scoped(readModuleEdges(options));
    yield* check(eagerCycles(edges));
  }
);

interface SliceOptions extends ProjectOptions {
  /** Root-relative primitive modules available to all slices. */
  readonly allowedDirectImports?: readonly string[];
  /** Exact root files allowed to consume slice entries, e.g. index.ts and main.ts. */
  readonly rootEntryFiles?: readonly string[];
  /** Root-relative consumers of slice entries. Nested directories also mark their siblings as slices. */
  readonly orchestratorDirs?: readonly string[];
}

const sliceViolations = (
  edges: readonly Edge[],
  allowedDirectImports: readonly string[],
  orchestratorDirs: readonly string[],
  rootEntryFiles: readonly string[]
) => {
  const violations: string[] = [];

  const groups = new Set(
    orchestratorDirs.map((dir) => path.posix.dirname(dir))
  );

  const owner = (file: string) => {
    let dir = path.posix.dirname(file);

    if (dir === ".") {
      return file;
    }

    while (
      path.posix.dirname(dir) !== "." &&
      !groups.has(path.posix.dirname(dir))
    ) {
      dir = path.posix.dirname(dir);
    }

    return dir;
  };

  for (const { from, to } of edges) {
    const dependency = owner(to);

    if (owner(from) === dependency || allowedDirectImports.includes(to)) {
      continue;
    }

    if (
      (rootEntryFiles.includes(from) ||
        orchestratorDirs.some((dir) => from.startsWith(`${dir}/`))) &&
      to === `${dependency}/${path.posix.basename(dependency)}.ts`
    ) {
      continue;
    }

    violations.push(`${from} imports ${to} across a slice boundary`);
  }

  return violations;
};

/** Check all resolved local references, including type-only and lazy imports. */
export const assertSliceBoundaries = Effect.fn("Testing.assertSliceBoundaries")(
  function* assertBoundaries({
    allowedDirectImports = [],
    orchestratorDirs = [],
    rootEntryFiles = [],
    ...options
  }: SliceOptions) {
    const edges = yield* Effect.scoped(readModuleEdges(options));

    const violations = sliceViolations(
      edges,
      allowedDirectImports,
      orchestratorDirs,
      rootEntryFiles
    );

    yield* check(Array.sort(violations, Order.String));
  }
);
