import nodePath from "node:path";

import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "../src/runtime/child-output.ts";

export const repoRoot = nodePath.resolve(import.meta.dirname, "../..");

const fields = Schema.optional(Schema.Record(Schema.String, Schema.String));

export const readManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      scripts: fields,
      exports: fields,
      dependencies: fields,
      devDependencies: fields,
      peerDependencies: fields,
      optionalDependencies: fields,
    })
  )
);

class CommandFailed extends Schema.TaggedError<
  CommandFailed,
  { readonly brand: unique symbol }
>()("CommandFailed", { message: Schema.String }) {}

export const runCommand = Effect.fn("Contracts.runCommand")(
  function* runCommand(
    command: string,
    args: readonly string[],
    cwd: string = repoRoot,
    env?: Readonly<Record<string, string | undefined>>
  ) {
    const { code, stdout, stderr } = yield* childOutput(
      ChildProcess.make(command, args, { cwd, env, stdin: "ignore" })
    );

    return { status: code, stdout, stderr };
  }
);

export const runChecked = Effect.fn("Contracts.runChecked")(
  function* runChecked(...args: Parameters<typeof runCommand>) {
    const result = yield* runCommand(...args);

    if (result.status !== 0) {
      const [command, flags] = args;

      return yield* new CommandFailed({
        message: `${command} ${flags.join(" ")} exited ${result.status}:\n${result.stdout}${result.stderr}`,
      });
    }

    return result;
  }
);

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

export const writeManifest = Effect.fn("Contracts.writeManifest")(
  function* writeManifest(dir: string, value: Record<string, Schema.Json>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(
      path.join(dir, "package.json"),
      yield* encodeManifest(value)
    );
  }
);
