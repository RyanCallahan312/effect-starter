import { BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Schema, Stdio, Stream } from "effect";

import { runMainStderr } from "../../tooling/src/runtime/runtime-stderr.ts";
import { env, infra, mutation, oracles } from "./addons.ts";
import { artifactStore, cli, mcp, rpcApp, sqlite } from "./backend.ts";
import { createPackage, init, slice } from "./projects.ts";
import { web } from "./web.ts";
import { generatorError, Workspace } from "./workspace.ts";

const actions = {
  init,
  package: createPackage,
  slice,
  sqlite,
  "artifact-store": artifactStore,
  "rpc-app": rpcApp,
  cli,
  mcp,
  web,
  infra,
  env,
  mutation,
  oracles,
};

const main = Effect.fn("Generator.main")(function* main(
  action: string | undefined
) {
  const name = yield* Schema.decodeUnknownEffect(
    Schema.Literals([
      "init",
      "package",
      "slice",
      "sqlite",
      "artifact-store",
      "rpc-app",
      "cli",
      "mcp",
      "web",
      "infra",
      "env",
      "mutation",
      "oracles",
    ])
  )(action);

  const stdio = yield* Stdio.Stdio;
  const input = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString);

  const workspace = yield* Workspace;
  yield* Console.log(yield* workspace.runPlan(actions[name](input)));
});

runMainStderr(
  main(Bun.argv[2]).pipe(
    Effect.provide(Workspace.layer.pipe(Layer.provideMerge(BunServices.layer))),
    Effect.mapError(generatorError),
    Effect.tapError((issue) => Console.error(issue.message))
  )
);
