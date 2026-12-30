import { Effect, FileSystem, Path, Schema } from "effect";
import { Toml } from "effect/encoding";
import { ChildProcess } from "effect/process";

import { childOutput } from "../src/runtime/child-output.ts";

export const repoRoot = Effect.fn("Contracts.repoRoot")(function* repoRoot() {
  const path = yield* Path.Path;

  return path.resolve(import.meta.dirname, "../..");
});

const fields = Schema.optional(Schema.Record(Schema.String, Schema.String));

const ManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    scripts: fields,
    exports: fields,
    dependencies: fields,
    devDependencies: fields,
    peerDependencies: fields,
    optionalDependencies: fields,
  })
);

export type Manifest = typeof ManifestSchema.Type;

export const decodeManifest = Schema.decodeEffect(ManifestSchema);

export const encodeJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Json)
);

class CommandFailed extends Schema.TaggedError<
  CommandFailed,
  { readonly brand: unique symbol }
>()("CommandFailed", { message: Schema.String }) {}

export const parseToml = Effect.fn("Contracts.parseToml")(function* parseToml(
  text: string
) {
  return yield* Effect.fromResult(Toml.parse(text));
});

type CommandOptions = Pick<
  ChildProcess.CommandOptions,
  "cwd" | "env" | "extendEnv"
>;

export const runCommand = Effect.fn("Contracts.runCommand")(
  function* runCommand(
    command: string,
    args: readonly string[],
    { cwd, env, extendEnv = false }: CommandOptions = {}
  ) {
    const { code, stdout, stderr } = yield* childOutput(
      ChildProcess.make(command, args, {
        cwd: cwd ?? (yield* repoRoot()),
        env,
        extendEnv,
        stdin: "ignore",
      })
    );

    return { status: code, stdout, stderr };
  }
);

export const runChecked = Effect.fn("Contracts.runChecked")(
  function* runChecked(...args: Parameters<typeof runCommand>) {
    const result = yield* runCommand(...args);

    if (result.status !== 0) {
      const [command, flags] = args;

      return yield* CommandFailed.make({
        message: `${command} ${flags.join(" ")} exited ${result.status}:\n${result.stdout}${result.stderr}`,
      });
    }

    return result;
  }
);

export const writeFile = Effect.fn("Contracts.writeFile")(function* writeFile(
  dir: string,
  relativePath: string,
  text: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, relativePath);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, text);

  return file;
});

export const writeManifest = Effect.fn("Contracts.writeManifest")(
  function* writeManifest(dir: string, value: Record<string, Schema.Json>) {
    yield* writeFile(dir, "package.json", yield* encodeJson(value));
  }
);
