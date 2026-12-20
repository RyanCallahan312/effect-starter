#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { checkSuppressions } from "#commands/check-suppressions";
import { doctor } from "#commands/doctor";
import { release } from "#commands/release";
import { checkSkillDocs } from "#commands/skill-docs";
import { toolchainSync } from "#commands/toolchain-sync";
import { workspaceSync } from "#commands/workspace-sync";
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
    // Compat: Accept --recursive and -r. Live releases always delegate recursion
    // to Bun for dependency ordering. Dry runs preview each public package offline.
    recursive: Flag.Boolean("recursive").pipe(
      Flag.withAlias("r"),
      Flag.withDefault(true)
    ),
    access: Flag.Literals("access", ["public", "restricted"]).pipe(
      Flag.optional
    ),
    tag: Flag.String("tag").pipe(Flag.optional),
  },
  ({ dryRun, access, tag }) => release({ dryRun, access, tag })
).pipe(
  Command.withDescription("Publish public packages and tag their versions.")
);

const docs = Command.make("skill-docs", {}, () => checkSkillDocs()).pipe(
  Command.withDescription(
    "Check Markdown links and Effect APIs in both skills."
  )
);

const verifyOnly = {
  check: Flag.Boolean("check").pipe(Flag.withDefault(false)),
};

const sync = Command.make("workspace-sync", verifyOnly, ({ check: verify }) =>
  workspaceSync(verify)
).pipe(
  Command.withDescription("Sync project references and Turbo dependencies.")
);

const pins = Command.make("toolchain-sync", verifyOnly, ({ check: verify }) =>
  toolchainSync(verify)
).pipe(
  Command.withDescription("Sync toolchain versions from the root manifest.")
);

const diagnose = Command.make("doctor", {}, () => doctor()).pipe(
  Command.withDescription("Compare the running Bun with the workspace pins.")
);

const cli = Command.make("tooling").pipe(
  Command.withSubcommands([check, publish, docs, sync, pins, diagnose])
);

runMainStderr(
  Command.run(cli, { version: "0.0.0" }).pipe(Effect.provide(BunServices.layer))
);
