#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { checkSuppressions } from "#commands/check-suppressions";
import { release } from "#commands/release";
import { checkSkillDocs } from "#commands/skill-docs";
import { runMainStderr } from "#runtime/runtime-stderr";

const check = Command.make(
  "check-suppressions",
  { targets: Argument.variadic(Argument.String("path")) },
  ({ targets }) => checkSuppressions(targets.length === 0 ? ["."] : targets)
).pipe(Command.withDescription("Reject diagnostic suppression comments."));

const publish = Command.make(
  "release",
  {
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
    recursive: Flag.Boolean("recursive").pipe(
      Flag.withAlias("r"),
      Flag.withDefault(true)
    ),
    access: Flag.Literals("access", ["public", "restricted"]).pipe(
      Flag.optional
    ),
    tag: Flag.String("tag").pipe(Flag.optional),
  },
  ({ dryRun, access, tag }) => {
    const args = dryRun ? ["--dry-run"] : [];

    if (Option.isSome(access)) {
      args.push("--access", access.value);
    }

    if (Option.isSome(tag)) {
      args.push("--tag", tag.value);
    }

    return release(args);
  }
).pipe(
  Command.withDescription("Publish public packages and tag their versions.")
);

const docs = Command.make("skill-docs", {}, () => checkSkillDocs()).pipe(
  Command.withDescription(
    "Check Markdown links and Effect APIs in both skills."
  )
);

const cli = Command.make("tooling").pipe(
  Command.withSubcommands([check, publish, docs])
);

runMainStderr(
  Command.run(cli, { version: "0.0.0" }).pipe(Effect.provide(BunServices.layer))
);
