import { Effect, Equal, FileSystem, Schema } from "effect";

import { formatJson } from "#format";
import { discoverWorkspaces } from "#workspace-discovery";

const Project = Schema.Struct({
  name: Schema.NonEmptyString,
  dir: Schema.NonEmptyString,
  hasBuild: Schema.Boolean,
  hasProject: Schema.Boolean,
});

const Task = Schema.Struct({
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
});

const Turbo = Schema.Struct({ tasks: Schema.Record(Schema.String, Task) });

const Solution = Schema.Struct({
  references: Schema.Array(Schema.Struct({ path: Schema.String })),
});

class WorkspaceSyncError extends Schema.TaggedError<
  WorkspaceSyncError,
  { readonly brand: unique symbol }
>()("WorkspaceSyncError", { message: Schema.String }) {}

const config = Effect.fn("WorkspaceSync.config")(function* config<A>(
  file: string,
  schema: Schema.Schema<A>
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);

  const value: unknown = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Json)
  )(text);

  if (!Schema.is(schema)(value)) {
    return yield* WorkspaceSyncError.make({
      message: `Invalid configuration: ${file}`,
    });
  }

  return value;
});

const updateTasks = Effect.fn("WorkspaceSync.updateTasks")(
  function* updateTasks(
    file: string,
    targets: Readonly<Record<string, readonly string[]>>
  ) {
    const current = yield* config(file, Turbo);
    const tasks = { ...current.tasks };

    for (const [name, dependencies] of Object.entries(targets)) {
      const task = tasks[name];

      if (task === undefined) {
        return yield* WorkspaceSyncError.make({
          message: `Missing ${name} in ${file}`,
        });
      }

      const suffix = name === "//#test:clean" ? "#clean" : "#build";

      const retained = (task.dependsOn ?? []).filter(
        (dep) => dep.startsWith("//#") || !dep.endsWith(suffix)
      );

      tasks[name] = { ...task, dependsOn: [...retained, ...dependencies] };
    }

    return { file, current, next: { ...current, tasks } };
  }
);

// Invariant: generators stage the pending package alongside existing manifests before any file is written.
export const workspacePlan = Effect.fn("WorkspaceSync.plan")(
  function* workspacePlan(
    pending?: typeof Project.Type,
    patterns?: readonly string[]
  ) {
    const entries = yield* Effect.try({
      try: () => discoverWorkspaces(".", patterns),
      catch: (cause) =>
        WorkspaceSyncError.make({
          message: `Workspace discovery failed: ${String(cause)}`,
        }),
    });

    const projects: (typeof Project.Type)[] = entries.filter(
      ({ kind }) => kind !== "tooling"
    );

    if (pending) {
      projects.push(pending);
    }

    const names = new Set<string>();
    const references = [];
    const builds = [];
    const cleans = [];

    for (const project of projects) {
      if (names.has(project.name)) {
        return yield* WorkspaceSyncError.make({
          message: `Duplicate workspace: ${project.name}`,
        });
      }

      names.add(project.name);

      if (project.hasProject) {
        references.push({ path: `./${project.dir}` });
      }

      if (project.hasBuild) {
        builds.push(`${project.name}#build`);
        cleans.push(`${project.name}#clean`);
      }
    }

    references.sort((a, b) => a.path.localeCompare(b.path, "en"));
    builds.sort();
    cleans.sort();
    const current = yield* config("tsconfig.json", Solution);

    const changes = [
      { file: "tsconfig.json", current, next: { ...current, references } },
      yield* updateTasks("turbo.json", {
        "//#lint": builds,
        "//#test:clean": cleans,
        "//#test:build": builds,
      }),
      yield* updateTasks("tooling/turbo.json", {
        test: builds,
        "test:workspace": builds,
      }),
    ];

    return yield* Effect.forEach(
      changes.filter((change) => !Equal.equals(change.current, change.next)),
      ({ file, next }) =>
        Effect.gen(function* encode() {
          const text = yield* formatJson(file, next);

          return { file, text };
        }),
      { concurrency: 3 }
    );
  }
);

export const workspaceSync = Effect.fn("WorkspaceSync.run")(
  function* workspaceSync(check: boolean) {
    const fs = yield* FileSystem.FileSystem;
    const changes = yield* workspacePlan();

    if (check && changes.length > 0) {
      return yield* WorkspaceSyncError.make({
        message: `Run bun run workspace:sync to update ${changes.map(({ file }) => file).join(", ")}`,
      });
    }

    return yield* Effect.forEach(
      changes,
      ({ file, text }) => fs.writeFileString(file, text),
      { concurrency: 1, discard: true }
    );
  }
);
