import {
  Array as EffectArray,
  Effect,
  Equal,
  FileSystem,
  Option,
  pipe,
  Record as EffectRecord,
  Schema,
  String as EffectString,
} from "effect";
import { SyntaxKind } from "tsrs/ast";

import {
  ensure,
  failure,
  insertFirst,
  installTestingReference,
  json,
  PackageDependencies,
  packageTarget,
  Workspace,
} from "./workspace.ts";

const envScripts = {
  "env:check": "varlock load",
  "env:run": "varlock run --",
};

const infraEnvScripts = {
  "env:check": "bun run --cwd packages/infra env:check",
  "env:run": "bun run --cwd packages/infra env:run",
};

type Entries = Readonly<Record<string, string>>;

const isVarlockScript = (name: string): name is keyof typeof envScripts =>
  name === "env:check" || name === "env:run";

const mergeEntries = Effect.fn("Generator.mergeEntries")(function* mergeEntries(
  section: string,
  existing: Entries | undefined,
  additions: Entries,
  file = "package.json"
) {
  const initial: Entries = existing ?? EffectRecord.empty();

  return yield* Effect.reduce(
    EffectRecord.toEntries(additions),
    () => initial,
    (merged, [name, value]) => {
      const current = Option.getOrUndefined(EffectRecord.get(initial, name));

      if (current === undefined || current === value) {
        return Effect.succeed(EffectRecord.set(merged, name, value));
      }

      if (
        section === "scripts" &&
        isVarlockScript(name) &&
        ((current === infraEnvScripts[name] && value === envScripts[name]) ||
          (current === envScripts[name] && value === infraEnvScripts[name]))
      ) {
        // Invariant: root Varlock scripts take precedence in either installation order.
        return Effect.succeed(EffectRecord.set(merged, name, envScripts[name]));
      }

      return Effect.fail(failure(`Conflicting ${file} ${section}.${name}`));
    }
  );
});

const mergeDevDependencies = Effect.fn("Generator.mergeDevDependencies")(
  function* mergeDevDependencies(
    pkg: typeof PackageDependencies.Type,
    additions: Entries,
    file = "package.json"
  ) {
    // Why: a dev pin must not shadow a runtime or peer requirement.
    yield* Effect.forEach(
      ["dependencies", "peerDependencies"] as const,
      (section) => mergeEntries(section, pkg[section], additions, file),
      { concurrency: 1, discard: true }
    );

    return yield* mergeEntries(
      "devDependencies",
      pkg.devDependencies,
      additions,
      file
    );
  }
);

const install = Effect.fn("Generator.install")(function* install(
  groups: Readonly<Record<string, Entries>>,
  dependencies: Entries,
  scripts: Entries,
  patches?: Entries
) {
  const workspace = yield* Workspace;
  const pkg = yield* workspace.rootPackage;

  const catalogs = yield* Effect.reduce(
    EffectRecord.toEntries(groups),
    () => pkg.catalogs,
    (current, [group, entries]) =>
      mergeEntries(`catalogs.${group}`, current[group], entries).pipe(
        Effect.map((merged) => EffectRecord.set(current, group, merged))
      )
  );

  const patchedDependencies = yield* Option.match(
    Option.fromUndefinedOr(patches),
    {
      onNone: () => Effect.succeed(pkg.patchedDependencies),
      onSome: (additions) =>
        mergeEntries("patchedDependencies", pkg.patchedDependencies, additions),
    }
  );

  yield* workspace.update(
    "package.json",
    json({
      ...pkg,
      catalogs,
      devDependencies: yield* mergeDevDependencies(pkg, dependencies),
      scripts: yield* mergeEntries("scripts", pkg.scripts, scripts),
      patchedDependencies,
    })
  );
});

const installTooling = Effect.fn("Generator.installTooling")(
  function* installTooling(catalog: Entries) {
    const workspace = yield* Workspace;
    const file = "tooling/package.json";
    const pkg = yield* workspace.fromFile(file, PackageDependencies);

    const devDependencies = yield* mergeDevDependencies(
      pkg,
      catalogDeps(catalog, "testing"),
      file
    );

    yield* workspace.update(file, json({ ...pkg, devDependencies }));
  }
);

const appendGuidance = Effect.fn("Generator.appendGuidance")(
  function* appendGuidance(sections: Readonly<Record<string, string>>) {
    const fs = yield* FileSystem.FileSystem;
    const workspace = yield* Workspace;
    const file = "AGENTS.md";

    if (yield* fs.exists(file)) {
      const agents = yield* workspace.readText(file);

      const updated = EffectArray.reduce(
        EffectRecord.toEntries(sections),
        agents,
        (current, [section, content]) => {
          const begin = `<!-- BEGIN ${section} -->`;

          return current.includes(begin)
            ? current
            : `${EffectString.trimEnd(current)}\n\n${begin}\n\n${content}\n\n<!-- END ${section} -->\n`;
        }
      );

      if (updated !== agents) {
        yield* workspace.update(file, updated);
      }
    }
  }
);

const varlock = `## Environment & Secrets (Varlock)

Load \`bun run intent load varlock#varlock\` before editing Varlock configuration. Validate with \`bun run env:check\` and use \`bun run env:run <command>\` to inject settings. Commit schemas only, never secrets.`;

const infraGuidance = `## Infrastructure & Deployment

Run \`bun run verify\` and \`bun run infra:env\` before releasing from \`packages/infra\`. Use \`bun run plan:staging\`, \`bun run deploy:staging\`, then \`bun run smoke:staging\`. Replace \`staging\` with \`production\` or \`preview\` as needed. Remove previews with \`bun run destroy:preview <branch>\`. Preserve local \`.alchemy\` state between runs.`;

const Provider = Schema.Literals(["proton-pass", "env"]);
const proton = "@varlock/proton-pass-plugin";

const header = (provider: typeof Provider.Type) => {
  const lines =
    provider === "proton-pass"
      ? [
          "# @defaultSensitive=false @defaultRequired=infer",
          `# @plugin(${proton})`,
          "# @initProtonPass()",
          "# ---",
          "",
        ]
      : ["# @defaultSensitive=false @defaultRequired=infer", "# ---", ""];

  return EffectArray.join(lines, "\n");
};

const catalogDeps = (versions: Entries, group: string): Entries =>
  pipe(
    versions,
    EffectRecord.map(() => `catalog:${group}`)
  );

const varlockPackages = (provider: typeof Provider.Type) => {
  const versions =
    provider === "proton-pass"
      ? { varlock: "1.26.0", [proton]: "2.0.3" }
      : { varlock: "1.26.0" };

  return { versions, dependencies: catalogDeps(versions, "tooling") };
};

const validateEnvSchema = Effect.fn("Generator.validateEnvSchema")(
  function* validateEnvSchema(schema: string, provider: typeof Provider.Type) {
    // Varlock validates decorator syntax and values when running env:check.
    const existing =
      /^[ \t]*#[ \t]*@plugin\([ \t]*@varlock\/proton-pass-plugin[ \t]*\)/mu.test(
        schema
      )
        ? "proton-pass"
        : "env";

    yield* ensure(
      existing === provider,
      `.env.schema already uses ${existing}; requested ${provider}`
    );
    yield* ensure(
      /^[ \t]*APP_ENV[ \t]*=/mu.test(schema),
      ".env.schema must declare APP_ENV"
    );
    yield* ensure(
      /^[ \t]*APP_SECRET[ \t]*=/mu.test(schema),
      ".env.schema must declare APP_SECRET"
    );
  }
);

const Env = Schema.Struct({
  packageDir: packageTarget,
  secretProvider: Provider,
  vaultName: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/u),
    Schema.isTrimmed()
  ),
});

export const env = Effect.fn("Generator.env")(function* env(input: string) {
  const workspace = yield* Workspace;
  const fs = yield* FileSystem.FileSystem;

  const { packageDir, secretProvider, vaultName } = yield* Schema.decodeEffect(
    Schema.fromJsonString(Env)
  )(input);

  const dir = yield* workspace.requireSourcePackage(packageDir);

  const packageName = yield* workspace.packageName(dir);
  yield* workspace.addExports(
    dir,
    ["AppConfig", "AppConfigService", "loadConfig"],
    "#config"
  );

  const example =
    secretProvider === "proton-pass"
      ? `# APP_SECRET=protonPass("pass://${vaultName}/Application/password")\n\n`
      : "";

  if (yield* fs.exists(".env.schema")) {
    const schema = yield* workspace.readText(".env.schema");
    yield* validateEnvSchema(schema, secretProvider);
  } else {
    yield* workspace.add(
      ".env.schema",
      `${header(secretProvider)}
# @optional @type=enum(development, test, production)
APP_ENV=development

${example}# @optional @sensitive
APP_SECRET=
`
    );
  }

  yield* appendGuidance({ varlock });
  yield* workspace.tree("env", dir, { packageName });
  const { versions, dependencies } = varlockPackages(secretProvider);

  yield* install({ tooling: versions }, dependencies, envScripts);
});

const Infra = Schema.Struct({
  appSlug: Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
    Schema.isMaxLength(32)
  ),
  domain: Schema.String.check(
    Schema.isMaxLength(189),
    Schema.isPattern(
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u
    )
  ),
  profile: Schema.String.check(
    Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    Schema.isMaxLength(63)
  ),
  secretProvider: Provider,
});

const infrastructure = {
  alchemy: "2.0.0-beta.88",
  "@alchemy.run/cloudflare": "2.0.0-beta.88",
  "@distilled.cloud/cloudflare": "1.0.0-rc.23",
};

const infraScripts = () => {
  const release = "bun run --cwd packages/infra release";
  const stages = ["production", "staging", "preview"] as const;

  return {
    verify: `${release} verify`,
    infra: release,
    "infra:env": infraEnvScripts["env:check"],
    "destroy:preview": `${release} destroy preview`,
    ...pipe(
      stages,
      EffectArray.flatMap((stage) => [
        [`plan:${stage}`, `bun run build && ${release} plan ${stage}`] as const,
        [`deploy:${stage}`, `${release} deploy ${stage}`] as const,
        [`smoke:${stage}`, `${release} smoke ${stage}`] as const,
      ]),
      EffectRecord.fromEntries
    ),
  };
};

const addReference = Effect.gen(function* addReference() {
  const fs = yield* FileSystem.FileSystem;
  const workspace = yield* Workspace;
  const file = "opencode.jsonc";

  if (!(yield* fs.exists(file))) {
    return;
  }

  const config = yield* workspace.fromFile(
    file,
    Schema.Struct({
      references: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    })
  );

  const hasAlchemy = Option.fromUndefinedOr(config.references).pipe(
    Option.flatMap(EffectRecord.get("alchemy")),
    Option.isSome
  );

  if (hasAlchemy) {
    return;
  }

  const reference = {
    repository: "alchemy-run/alchemy",
    description:
      "Use for Alchemy v2 stacks, providers, state, and CLI examples.",
  };

  yield* workspace.update(
    file,
    config.references
      ? yield* insertFirst(
          yield* workspace.readText(file),
          "references",
          `"alchemy":${json(reference)}`,
          SyntaxKind.OpenBraceToken
        )
      : json({ ...config, references: { alchemy: reference } })
  );
});

export const infra = Effect.fn("Generator.infra")(function* infra(
  input: string
) {
  const workspace = yield* Workspace;
  const args = yield* Schema.decodeEffect(Schema.fromJsonString(Infra))(input);
  const { appSlug, secretProvider } = args;
  yield* workspace.requireNew("packages/infra");
  const envPrefix = EffectString.toUpperCase(appSlug.replaceAll("-", "_"));
  const { testingPackage, scope } = yield* workspace.identity;
  const packageName = `${scope}/infra`;
  yield* workspace.tree("infra", "packages/infra", {
    ...args,
    envPrefix,
    packageName,
    testingPackage,
  });

  const field = (name: string) =>
    secretProvider === "proton-pass"
      ? `protonPass("pass://${appSlug}/Cloudflare Access/${name}")`
      : "";

  yield* workspace.add(
    "packages/infra/.env.schema",
    `${header(secretProvider)}
# Approved identity for staging and preview
# @sensitive @required @type=email
${envPrefix}_ACCESS_EMAIL=${field("email")}

# Cloudflare one-time PIN identity provider
# @sensitive @required @type=uuid
${envPrefix}_ACCESS_IDP_ID=${field("idp_id")}
`
  );
  const { versions, dependencies } = varlockPackages(secretProvider);
  yield* workspace.add(
    "packages/infra/turbo.json",
    json({
      $schema: "https://turborepo.com/schema.json",
      extends: ["//"],
      tags: ["infra"],
    })
  );
  yield* appendGuidance({ varlock, infra: infraGuidance });
  const release = "bun run cli.ts";
  yield* workspace.add(
    "packages/infra/package.json",
    json({
      name: packageName,
      private: true,
      type: "module",
      imports: { "#*": "./src/*.ts" },
      scripts: {
        ...envScripts,
        release,
        smoke: `${release} smoke`,
        test: "strict-vitest",
        typecheck:
          "tsrs --noEmit -p tsconfig.json && tsrs -p tsconfig.test.json",
      },
      devDependencies: {
        ...catalogDeps(infrastructure, "infrastructure"),
        ...dependencies,
        "@effect/platform-bun": "catalog:effect",
        "@effect/vitest": "catalog:testing",
        [testingPackage]: "workspace:*",
        "@types/bun": "catalog:typescript",
        effect: "catalog:effect",
        tsrs: "catalog:typescript",
        vitest: "catalog:testing",
      },
    })
  );
  yield* install(
    { infrastructure, tooling: versions },
    { varlock: "catalog:tooling" },
    { ...infraEnvScripts, ...infraScripts() }
  );
  yield* workspace.register("packages/infra", packageName, false);
  yield* addReference;
});

const addTsconfigInclude = Effect.fn("Generator.addTsconfigInclude")(
  function* addTsconfigInclude(file: string, entry: string) {
    const workspace = yield* Workspace;

    const includes = Schema.Struct({ include: Schema.Array(Schema.String) });
    const config = yield* workspace.fromFile(file, includes);

    if (!EffectArray.contains(config.include, entry)) {
      const include = EffectArray.append(config.include, entry);
      yield* workspace.update(file, json({ ...config, include }));
    }
  }
);

const Mutation = Schema.Struct({
  breakThreshold: Schema.String.check(
    Schema.isPattern(/^(?:100|[1-9]?[0-9])$/u)
  ),
});

// Compat: Stryker's patch reuses the workspace oxc-parser instead of experimental Node WASI.
const mutationCatalog = {
  "@systemfsoftware/stryker-js": "23.3.0",
  "@systemfsoftware/stryker-js-typescript-checker": "10.0.4",
  "@systemfsoftware/stryker-js-vitest-runner": "10.2.0",
  "@systemfsoftware/stryker-ignorer-effect-schema-declarations": "0.3.5",
  "mutant-cafe": "0.3.1",
} as const;

const mutationPatches = {
  "@systemfsoftware/stryker-js@23.3.0":
    "patches/@systemfsoftware%2Fstryker-js@23.3.0.patch",
  "@systemfsoftware/stryker-js-typescript-checker@10.0.4":
    "patches/@systemfsoftware%2Fstryker-js-typescript-checker@10.0.4.patch",
  "@systemfsoftware/stryker-js-vitest-runner@10.2.0":
    "patches/@systemfsoftware%2Fstryker-js-vitest-runner@10.2.0.patch",
  "mutant-cafe@0.3.1": "patches/mutant-cafe@0.3.1.patch",
} as const;

const mutationScripts = {
  stryker: "bun tooling/mutation/stryker.ts",
  "mutate:local":
    "bun run build && bun tooling/mutation/stryker.ts run --since origin/main",
  "mutate:ci":
    "bun run build && bun tooling/mutation/stryker.ts run --since origin/main",
  "mutate:contracts":
    "bun tooling/mutation/contracts.ts --exported-only --in-diff-range origin/main...HEAD --jobs 4",
  "mutate:contracts:list":
    "bun tooling/mutation/contracts.ts --exported-only --in-diff-range origin/main...HEAD --list --format json",
  "mutate:mcp": "bun tooling/mutation/stryker.ts mcp",
  "test:mutation": "bun run build && bun tooling/mutation/run.ts",
} as const;

const mutationGitignoreEntries = [
  "/reports/",
  "/mutants.out*",
  "/.stryker-tmp/",
] as const;

const McpConfig = Schema.Struct({
  mcpServers: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

const oraclesMutationRouterRow =
  "| Stateful domain laws, AST/concurrency mutation, exported Effect contracts | `@tanstack/oracles`, `stryker-js-effect`, `mutant-cafe` | [Oracles and mutation](./references/oracles-and-mutation.md) |";

export const mutation = Effect.fn("Generator.mutation")(function* mutation(
  input: string
) {
  const workspace = yield* Workspace;
  const fs = yield* FileSystem.FileSystem;

  const args = yield* Schema.decodeEffect(Schema.fromJsonString(Mutation))(
    input
  );

  yield* Effect.forEach(
    EffectRecord.values(mutationPatches),
    (patchPath) =>
      workspace
        .readBytes(`turbo/generators/templates/mutation/${patchPath}`)
        .pipe(Effect.flatMap((bytes) => workspace.add(patchPath, bytes))),
    { concurrency: 1, discard: true }
  );

  yield* workspace.tree("mutation", ".", args);
  yield* installTestingReference(
    "oracles-and-mutation",
    oraclesMutationRouterRow
  );
  yield* appendGuidance({
    "mutation-testing":
      "## Mutation Testing\n\nUse Node.js `^24.13.1 || >=26.0.0`. `stryker.config.ts` uses `@systemfsoftware/stryker-js` (with Effect concurrency mutators and `@systemfsoftware/stryker-ignorer-effect-schema-declarations` enabled by default). Run `bun run test:mutation [package]` (or `--changed` for diff-affected scopes in parallel) for mutation coverage, or `bun run mutate:local` for changes since `origin/main`. Inspect changed contracts with `bun run mutate:contracts:list` and test them with `bun run mutate:contracts`. See [oracles and mutation](.agents/skills/testing/references/oracles-and-mutation.md).",
  });

  yield* install(
    { testing: mutationCatalog },
    catalogDeps(mutationCatalog, "testing"),
    mutationScripts,
    mutationPatches
  );

  yield* installTooling(mutationCatalog);
  const stryker = { command: "bun", args: ["run", "mutate:mcp"] };

  const mcp = (yield* fs.exists("mcp.json"))
    ? Option.some(yield* workspace.fromFile("mcp.json", McpConfig))
    : Option.none();

  const existingServer = mcp.pipe(
    Option.flatMap((config) => Option.fromUndefinedOr(config.mcpServers)),
    Option.flatMap(EffectRecord.get("stryker"))
  );

  yield* Option.match(existingServer, {
    onNone: () => {
      const current = Option.getOrUndefined(mcp);
      const write = Option.isSome(mcp) ? workspace.update : workspace.add;

      return write(
        "mcp.json",
        json({ ...current, mcpServers: { ...current?.mcpServers, stryker } })
      );
    },
    onSome: (server) =>
      ensure(
        Equal.equals(server, stryker),
        "Conflicting mcp.json mcpServers.stryker"
      ),
  });

  yield* addTsconfigInclude("tooling/tsconfig.json", "../stryker.config.ts");

  if (yield* fs.exists(".gitignore")) {
    const raw = yield* workspace.readText(".gitignore");

    const existing = pipe(
      EffectString.split(raw, /\r?\n/u),
      EffectArray.map(EffectString.trim)
    );

    const missing = pipe(
      mutationGitignoreEntries,
      EffectArray.filter((entry) => !EffectArray.contains(existing, entry))
    );

    if (EffectArray.isReadonlyArrayNonEmpty(missing)) {
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const separator = raw && !raw.endsWith("\n") ? eol : "";
      yield* workspace.update(
        ".gitignore",
        `${raw}${separator}${EffectArray.join(missing, eol)}${eol}`
      );
    }
  }
});

const Oracles = Schema.Struct({
  packageDir: packageTarget,
});

const oracleCatalog = {
  "@tanstack/oracles": "0.0.9",
  esbuild: "0.28.2",
  "fast-check": "4.11.1",
};

const oracleRootFiles = [
  "tooling/oracles/gaps.ts",
  "tooling/oracles/replay.ts",
  "tooling/oracles/gaps-changed.ts",
  "tooling/oracles/gaps-changed.test.ts",
  "tooling/oracles/run.ts",
  ".agents/skills/oracles-setup/SKILL.md",
  ".agents/skills/oracles-explore/SKILL.md",
  ".agents/skills/oracles-design/SKILL.md",
  ".agents/skills/oracles-review/SKILL.md",
  ".agents/skills/oracles-evaluate-review/SKILL.md",
] as const;

const oraclesAgentsSection = `## Oracle-Owned Code (\`@tanstack/oracles\`)

Use the \`.agents/skills/oracles-*\` skills (\`oracles-setup\`, \`oracles-explore\`, \`oracles-design\`, \`oracles-review\`, \`oracles-evaluate-review\`) and [oracles and mutation](.agents/skills/testing/references/oracles-and-mutation.md) when working on oracle files (\`{apps,packages}/**/test/**/*.oracle.ts\`) or oracle-owned \`src/\` files. Repo-specific constraints:

- Work oracle-first: reproduce confirmed bugs as a failing law or history on unchanged production before fixing production.
- Use Node.js \`^24.13.1 || >=26.0.0\` for \`oracle:gaps\`, \`oracle:gaps:changed\`, and \`oracle:replay\` (\`test:oracles\` runs on Bun).
- Run package oracle suites with \`bun run test:oracles\` after setting \`ORACLE_SEED=42\` in your environment (PowerShell: \`$env:ORACLE_SEED="42"; bun run test:oracles\`), and check changed owned sources against a base ref with \`bun run oracle:gaps:changed\` (uses \`--daemon\` by default; pass \`--no-daemon\` for a one-off run or \`--base <ref>\` to override \`origin/main...HEAD\`).
- Batch package-relative sources per package—\`bun run oracle:gaps --package <workspace-directory> --config vitest.oracle.config.ts --source src/a.ts,src/b.ts --seed 42 --daemon\`—and use \`--gaps-of <prev-dir>\` for focused retries. Run the exact \`bun run oracle:replay\` command printed by a failing oracle.
- Production \`src/\` files cannot use \`process.env.NODE_ENV\` state probes (\`anti-slop/no-dev-env-branch\`, \`processEnvInEffect\`); use \`reached(...)\` or \`observe("reach", ...)\` in the oracle instead.
- **\`Effect.fnUntraced\` ownership caveat:** Compiler-backed \`ownership(...)\` follows normal TypeScript references but treats \`Effect.fnUntraced(...)\` initializers as module data and skips their generator bodies. List helper modules called only inside \`Effect.fnUntraced\` explicitly in \`owns:\` and confirm selection with \`bun run oracle:gaps:changed\`.`;

export const oracles = Effect.fn("Generator.oracles")(function* oracles(
  input: string
) {
  const workspace = yield* Workspace;
  const fs = yield* FileSystem.FileSystem;

  const { packageDir } = yield* Schema.decodeEffect(
    Schema.fromJsonString(Oracles)
  )(input);

  const dir = yield* workspace.requireSourcePackage(packageDir, {
    requireIndex: false,
  });

  yield* workspace.add(
    `${dir}/vitest.oracle.config.ts`,
    yield* workspace.template("oracles/package/vitest.oracle.config.ts", {
      rootDir: workspace.rootDir(dir),
      environment:
        dir === "packages/infra"
          ? 'env: { ALCHEMY_DIR: ".cache/alchemy-test", ALCHEMY_HOME: ".cache/alchemy-test/home" },'
          : "",
    })
  );

  yield* addTsconfigInclude(
    `${dir}/tsconfig.test.json`,
    "vitest.oracle.config.ts"
  );

  const pkgPath = `${dir}/package.json`;
  const pkgManifest = yield* workspace.fromFile(pkgPath, PackageDependencies);
  yield* workspace.update(
    pkgPath,
    json({
      ...pkgManifest,
      devDependencies: yield* mergeDevDependencies(
        pkgManifest,
        {
          "@tanstack/oracles": "catalog:testing",
          "fast-check": "catalog:testing",
        },
        pkgPath
      ),
    })
  );

  yield* install(
    { testing: oracleCatalog },
    catalogDeps(oracleCatalog, "testing"),
    {
      "oracle:gaps": "bun tooling/oracles/gaps.ts",
      "oracle:gaps:changed": "bun tooling/oracles/gaps-changed.ts",
      "oracle:replay": "bun tooling/oracles/replay.ts",
      "test:oracles": "bun run build && bun tooling/oracles/run.ts",
    }
  );

  yield* installTooling(oracleCatalog);

  yield* Effect.forEach(
    oracleRootFiles,
    (file) =>
      fs
        .exists(file)
        .pipe(
          Effect.flatMap((exists) =>
            exists
              ? Effect.void
              : workspace
                  .template(`oracles/root/${file}`)
                  .pipe(
                    Effect.flatMap((content) => workspace.add(file, content))
                  )
          )
        ),
    { concurrency: 1, discard: true }
  );

  yield* installTestingReference(
    "oracles-and-mutation",
    oraclesMutationRouterRow
  );
  yield* appendGuidance({ "@tanstack/oracles": oraclesAgentsSection });
});
