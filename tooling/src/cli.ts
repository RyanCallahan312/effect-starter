#!/usr/bin/env bun
import { BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";

import { checkSuppressions } from "#commands/check-suppressions";
import { checkTemplates } from "#commands/check-templates";
import { cleanDist } from "#commands/clean-dist";
import { doctor } from "#commands/doctor";
import { fixTargets } from "#commands/fix";
import { lookupApi } from "#commands/lookup-api";
import { lookupRef } from "#commands/lookup-ref";
import { release } from "#commands/release";
import { checkSkillDocs } from "#commands/skill-docs";
import { toolchainSync } from "#commands/toolchain-sync";
import { typecheckReadme } from "#commands/typecheck-readme";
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

const doctorCommand = Command.make("doctor", {}, () => doctor()).pipe(
  Command.withDescription("Compare the running Bun with the workspace pins.")
);

const clean = Command.make(
  "clean-dist",
  { dir: Argument.String("dir").pipe(Argument.optional) },
  ({ dir }) =>
    cleanDist(Option.getOrUndefined(dir)).pipe(
      Effect.tapErrorTag("CleanDistError", (failure) =>
        Console.error(failure.message)
      )
    )
).pipe(
  Command.withDescription(
    "Clean a package or app dist/ directory with Windows retry recovery."
  )
);

const templates = Command.make(
  "check-templates",
  { groups: Argument.variadic(Argument.String("group")) },
  ({ groups }) => checkTemplates(groups)
).pipe(
  Command.withDescription(
    "Render generator templates to .cache/template-check/ and verify with oxlint and tsrs."
  )
);

const readme = Command.make(
  "typecheck-readme",
  { targets: Argument.variadic(Argument.String("path")) },
  ({ targets }) => typecheckReadme(targets)
).pipe(
  Command.withDescription(
    "Extract and typecheck TypeScript fences from README documents."
  )
);

const lookup = Command.make(
  "lookup-api",
  {
    list: Flag.Boolean("list").pipe(Flag.withDefault(false)),
    query: Argument.String("query"),
    more: Argument.variadic(Argument.String("symbol")),
    module: Flag.String("module").pipe(Flag.withAlias("m"), Flag.optional),
    limit: Flag.Int("limit").pipe(Flag.withAlias("n"), Flag.withDefault(3)),
  },
  ({ query, more, module, limit, list }) =>
    lookupApi([query, ...more], module, limit, list)
).pipe(
  Command.withDescription(
    "Look up installed Effect or @effect/package APIs. Use --list Module or --list Module.Receiver to browse names. Pass Module.symbol or Module.Type.member queries, or --module with names. Limit applies per query."
  )
);

const references = Command.make(
  "lookup-ref",
  {
    targets: Argument.variadic(Argument.String("document#section")),
    list: Flag.Boolean("list").pipe(Flag.withDefault(false)),
  },
  ({ targets, list }) => lookupRef(targets, list)
).pipe(
  Command.withDescription(
    "Read Effect and testing reference sections. Use --list for documents or --list sqlite for section IDs."
  )
);

const fix = Command.make(
  "fix",
  {
    targets: Argument.variadic(Argument.String("path")),
    diagnose: Flag.Boolean("diagnose").pipe(Flag.withDefault(false)),
    verify: Flag.Boolean("verify").pipe(Flag.withDefault(false)),
  },
  ({ targets, verify, diagnose }) => fixTargets(targets, verify, diagnose)
).pipe(
  Command.withDescription(
    "Format with oxfmt, apply safe oxlint fixes, and re-format targets. Add --verify to typecheck and test their workspaces. Use --diagnose alone to lint and typecheck without editing source."
  )
);

const cli = Command.make("tooling").pipe(
  Command.withSubcommands([
    check,
    publish,
    docs,
    sync,
    pins,
    doctorCommand,
    clean,
    templates,
    readme,
    lookup,
    references,
    fix,
  ])
);

runMainStderr(
  Command.run(cli, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(BunServices.layer, Digest.layerWebCrypto))
  )
);
