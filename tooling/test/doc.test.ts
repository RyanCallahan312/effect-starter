import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";

import { discoverWorkspaces } from "../src/workspace-discovery.ts";
import { loadWorkspaceModule } from "../workspace-files.ts";
import { parseToml, repoRoot, runChecked } from "./helpers.ts";

const PackageSchema = Schema.fromJsonString(
  Schema.Struct({
    catalogs: Schema.optional(
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))
    ),
    devDependencies: Schema.optional(
      Schema.Record(Schema.String, Schema.String)
    ),
    name: Schema.String,
    packageManager: Schema.optional(Schema.String),
    workspaces: Schema.optional(Schema.Array(Schema.String)),
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  })
);

const decodePackage = Schema.decodeEffect(PackageSchema);

const resolveCatalogSpec = (
  manifest: typeof PackageSchema.Type,
  name: string,
  spec: string
) =>
  spec.startsWith("catalog:")
    ? manifest.catalogs?.[spec.slice("catalog:".length)]?.[name]
    : spec;

const decodeTurbo = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      tasks: Schema.Record(
        Schema.String,
        Schema.Struct({
          dependsOn: Schema.optional(Schema.Array(Schema.String)),
        })
      ),
    })
  )
);

const decodeBunfig = Schema.decodeUnknownEffect(
  Schema.Struct({
    env: Schema.Boolean,
    install: Schema.Struct({
      auto: Schema.String,
      exact: Schema.Boolean,
      linker: Schema.String,
    }),
  })
);

const decodeMise = Schema.decodeUnknownEffect(
  Schema.Struct({ tools: Schema.Struct({ bun: Schema.String }) })
);

const decodeTsBase = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      compilerOptions: Schema.Struct({
        plugins: Schema.Array(
          Schema.Struct({
            ignoreEffectSuggestionsInTscExitCode: Schema.optional(
              Schema.Boolean
            ),
            name: Schema.String,
          })
        ),
      }),
    })
  )
);

const extractTurboRunTasks = (command: string): readonly string[] => {
  const tasks: string[] = [];

  for (const segment of command.split(/&&|\|\||;/u)) {
    const tokens = segment.trim().split(/\s+/u);

    if (tokens[0] !== "turbo" || tokens[1] !== "run") {
      continue;
    }

    for (const token of tokens.slice(2)) {
      if (token !== "" && !token.startsWith("-")) {
        tasks.push(token);
      }
    }
  }

  return tasks;
};

const generatorDocs = ["README.md", "AGENTS.md"] as const;
const docs = [...generatorDocs, ".changeset/README.md"] as const;

const commandDocs = [
  ...docs,
  ".agents/skills/effect-ts/SKILL.md",
  ".agents/skills/testing/SKILL.md",
] as const;

const namesIn = (text: string, pattern: RegExp) =>
  new Set(
    Array.from(text.matchAll(pattern), (match) => match.groups?.["name"])
  );

const readPackage = Effect.fn("DocContract.readPackage")(function* readPackage(
  file: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* decodePackage(yield* fs.readFileString(file));
});

const readRootManifest = Effect.fn("DocContract.readRootManifest")(
  function* readRootManifest() {
    const path = yield* Path.Path;
    const root = yield* repoRoot();

    return yield* readPackage(path.join(root, "package.json"));
  }
);

layer(BunServices.layer, { excludeTestServices: true })(
  "repository doc and metadata contracts",
  (it) => {
    it.effect(
      "every turbo.json task resolves to scripts or a coordinated build phase",
      () =>
        Effect.gen(function* checkTurboTasks() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();
          const rootManifest = yield* readRootManifest();

          const manifestPaths = discoverWorkspaces(root).map(
            ({ dir }) => `${dir}/package.json`
          );

          const workspacePackages = yield* Effect.forEach(
            manifestPaths,
            (file) => readPackage(path.join(root, file)),
            { concurrency: "unbounded" }
          );

          const turbo = yield* decodeTurbo(
            yield* fs.readFileString(path.join(root, "turbo.json"))
          );

          const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));

          const workspaceScripts = new Set(
            workspacePackages.flatMap((pkg) =>
              Object.keys(pkg.scripts ?? {}).flatMap((script) => [
                script,
                `${pkg.name}#${script}`,
              ])
            )
          );

          for (const [task, config] of Object.entries(turbo.tasks)) {
            if (task === "//#test:clean" || task === "//#test:build") {
              const suffix = task.slice("//#test:".length);

              const targets = [...workspaceScripts]
                .filter((script) => script.endsWith(`#${suffix}`))
                .toSorted();

              expect(targets.length).toBeGreaterThan(0);
              expect(config.dependsOn).toEqual(
                suffix === "build" ? ["//#test:clean", ...targets] : targets
              );
              continue;
            }

            if (task.startsWith("//#")) {
              const script = task.slice("//#".length);
              expect(
                rootScripts.has(script),
                `turbo.json root task "${task}" is missing from root package.json scripts`
              ).toBe(true);
            } else {
              expect(
                workspaceScripts.has(task),
                `turbo.json task "${task}" is missing from workspace package scripts`
              ).toBe(true);
            }
          }

          for (const [scriptName, command] of Object.entries(
            rootManifest.scripts ?? {}
          )) {
            for (const task of extractTurboRunTasks(command)) {
              if (task.startsWith("//#")) {
                const target = task.slice("//#".length);
                expect(
                  rootScripts.has(target),
                  `root script "${scriptName}" invokes Turbo root task "${task}", but root script "${target}" does not exist`
                ).toBe(true);
              } else {
                expect(
                  workspaceScripts.has(task) ||
                    (Object.hasOwn(turbo.tasks, `//#${task}`) &&
                      rootScripts.has(task)),
                  `root script "${scriptName}" forwards Turbo task "${task}", which no workspace or root task implements`
                ).toBe(true);
              }
            }
          }
        })
    );

    it.effect(
      "documented bun run commands resolve to real scripts or installed bins",
      () =>
        Effect.gen(function* checkDocumentedCommands() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();
          const rootManifest = yield* readRootManifest();
          const rootScripts = new Set(Object.keys(rootManifest.scripts ?? {}));
          const binDir = path.join(root, "node_modules/.bin");

          const bins = new Set(
            (yield* fs.exists(binDir)) ? yield* fs.readDirectory(binDir) : []
          );

          for (const doc of commandDocs) {
            const text = yield* fs
              .stream(path.join(root, doc))
              .pipe(Stream.decodeText(), Stream.mkString);

            expect(
              text,
              `${doc}: use bun run changeset git-tag to create Git tags`
            ).not.toMatch(/\bbun run changeset tag\b/u);

            const documentsVarlock = /\bbun run gen (?:env|infra)\b/u.test(
              text
            );

            for (const match of text.matchAll(
              /\bbun run (?:--cwd (?<cwd>[\w./-]+) )?(?<script>[\w:.-]+)/gu
            )) {
              const cwd = match.groups?.["cwd"];
              const script = match.groups?.["script"];

              if (script === undefined || script.startsWith("-")) {
                continue;
              }

              if (cwd !== undefined) {
                const pkg = yield* readPackage(
                  path.join(root, cwd, "package.json")
                );

                expect(
                  (pkg.scripts?.[script] ?? "").length > 0,
                  `${doc}: missing ${script} script in ${cwd}`
                ).toBe(true);
                continue;
              }

              expect(
                rootScripts.has(script) ||
                  (documentsVarlock &&
                    (script === "env:check" || script === "env:run")) ||
                  bins.has(script) ||
                  (process.platform === "win32" &&
                    (bins.has(`${script}.exe`) || bins.has(`${script}.cmd`))),
                `${doc} references "bun run ${script}", which is not in root scripts or node_modules/.bin`
              ).toBe(true);
            }
          }
        })
    );

    it.effect(
      "every registered generator has a documented --args example in root docs",
      () =>
        Effect.gen(function* checkGeneratorExamples() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();

          const config = yield* fs.readFileString(
            path.join(root, "turbo/generators/config.ts")
          );

          const rootManifest = yield* readRootManifest();

          const registered = namesIn(
            config,
            /\bregister\s*\(\s*"(?<name>[a-z][a-z0-9-]*)"\s*,/gu
          );

          expect(registered.has("init")).toBe(true);

          if (
            rootManifest.name !== "effect-starter" ||
            rootManifest.devDependencies?.["@starter/tooling"] === undefined
          ) {
            registered.delete("init");
          }

          for (const doc of generatorDocs) {
            const text = yield* fs
              .stream(path.join(root, doc))
              .pipe(Stream.decodeText(), Stream.mkString);

            const documented = namesIn(
              text,
              /\bbun run gen (?<name>[\w-]+) --args [^\s`]/gu
            );

            expect(documented, `${doc}: generator examples`).toEqual(
              registered
            );
          }
        })
    );

    it.effect(
      "relative Markdown links and heading anchors in root docs resolve",
      () =>
        Effect.gen(function* checkDocs() {
          const result = yield* runChecked(process.execPath, [
            ".agents/skills/effect-ts/scripts/check-links.ts",
            ...docs,
          ]);

          expect(result.stderr).toBe("");
          expect(result.stdout).toMatch(/all relative markdown links resolve/u);
        })
    );

    it.effect("Effect skill documentation matches the workspace pins", () =>
      Effect.gen(function* checkSkillPins() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* repoRoot();
        const rootManifest = yield* readRootManifest();
        const skill = path.join(root, ".agents/skills/effect-ts");

        const versions = yield* fs.readFileString(
          path.join(skill, "references/installed-version.md")
        );

        const pins = versions.match(/`[^`\s]+`/gu) ?? [];

        const expectPin = (name: string, pin: string) => {
          const documented = pins.filter((value) =>
            value.startsWith(`\`${name}@`)
          );

          expect(new Set(documented), `Expected pin: ${pin}`).toEqual(
            new Set([`\`${pin}\``])
          );
        };

        const overview = yield* fs.readFileString(path.join(skill, "SKILL.md"));
        const { packageManager } = rootManifest;
        expect(packageManager !== undefined && packageManager !== "").toBe(
          true
        );

        if (packageManager !== undefined) {
          expectPin("bun", packageManager);
        }

        for (const name of [
          "effect",
          "@effect/platform-bun",
          "@effect/vitest",
          "@effect/tsgo",
          "@rc312/oxlint-rules",
          "oxfmt",
          "oxlint",
          "tsrs",
          "ultracite",
          "vitest",
        ]) {
          const spec = rootManifest.devDependencies?.[name];
          expect(
            spec !== undefined && spec !== "",
            `root devDependencies must declare ${name}`
          ).toBe(true);

          if (spec === undefined) {
            continue;
          }

          const version = resolveCatalogSpec(rootManifest, name, spec);

          expect(
            version !== undefined && version !== "",
            `Cannot resolve ${name} from ${spec}`
          ).toBe(true);

          if (version === undefined) {
            continue;
          }

          const pin = `${name}@${version}`;
          expectPin(name, pin);

          if (name === "effect") {
            expect(
              overview.includes(`\`${pin}\``),
              `SKILL.md should reference ${pin}`
            ).toBe(true);
          }
        }
      })
    );

    it.effect(
      "Bun disables ambient .env loading and uses exact, isolated installs",
      () =>
        Effect.gen(function* checkBunfig() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();

          const config = yield* fs.readFileString(
            path.join(root, "bunfig.toml")
          );

          const settings = yield* decodeBunfig(yield* parseToml(config));

          expect(settings.env).toBe(false);
          expect(settings.install).toEqual({
            auto: "disable",
            exact: true,
            linker: "isolated",
          });
        })
    );

    it.effect("tooling test runners disable ambient .env loading", () =>
      Effect.gen(function* checkToolingVitestEnvDir() {
        const path = yield* Path.Path;
        const root = yield* repoRoot();

        const VitestEnvDirSchema = Schema.Struct({
          default: Schema.Struct({ envDir: Schema.Unknown }),
        });

        for (const configFile of [
          "tooling/vitest.config.ts",
          "tooling/vitest.workspace.config.ts",
          "tooling/vitest.generators.config.ts",
          "tooling/vitest.skill.config.ts",
        ]) {
          const loaded = yield* loadWorkspaceModule(
            path.join(root, configFile),
            VitestEnvDirSchema
          );

          expect(loaded.default.envDir, configFile).toBe(false);
        }
      })
    );

    it.effect(
      "mise, packageManager and @types/bun pin the same Bun version",
      () =>
        Effect.gen(function* checkBunPins() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();
          const rootManifest = yield* readRootManifest();

          const { tools } = yield* decodeMise(
            yield* parseToml(
              yield* fs.readFileString(path.join(root, "mise.toml"))
            )
          );

          expect(tools.bun).toMatch(/^\d+\.\d+\.\d+$/u);
          expect(rootManifest.packageManager).toBe(`bun@${tools.bun}`);
          const spec = rootManifest.devDependencies?.["@types/bun"];
          expect(
            spec !== undefined && spec !== "",
            "root devDependencies must declare @types/bun"
          ).toBe(true);

          if (spec !== undefined) {
            expect(resolveCatalogSpec(rootManifest, "@types/bun", spec)).toBe(
              tools.bun
            );
          }
        })
    );

    it.effect("Git ignores secrets but allows checking in .env.schema", () =>
      Effect.gen(function* checkIgnore() {
        const ignored = [
          ".env",
          ".env.local",
          ".dev.vars",
          ".dev.vars.local",
          "packages/infra/.dev.vars",
          ".wrangler/state/cache",
          "certificate.pem",
          "private.key",
        ];

        const result = yield* runChecked("git", [
          "check-ignore",
          "--no-index",
          ...ignored,
          ".env.schema",
          ".dev.vars.example",
        ]);

        expect(result.stderr).toBe("");
        expect(result.stdout.trim().split(/\r?\n/u)).toEqual(ignored);
      })
    );

    it.effect(
      "Effect skill and AGENTS.md policy match compiler and import conventions",
      () =>
        Effect.gen(function* checkSkillPolicy() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();

          const tsBase = yield* decodeTsBase(
            yield* fs.readFileString(path.join(root, "tsconfig.base.json"))
          );

          const effectPlugin = tsBase.compilerOptions.plugins.find(
            (plugin) => plugin.name === "@effect/language-service"
          );

          expect(effectPlugin?.ignoreEffectSuggestionsInTscExitCode).toBe(
            false
          );

          const skill = yield* fs.readFileString(
            path.join(root, ".agents/skills/effect-ts/SKILL.md")
          );

          const agents = yield* fs.readFileString(path.join(root, "AGENTS.md"));

          expect(
            skill,
            "SKILL.md must not claim Effect LS suggestions exit 0 unconditionally"
          ).not.toMatch(/\(suggestions exit `?0`?\)/iu);
          expect(
            skill.includes("ignoreEffectSuggestionsInTscExitCode: false"),
            "SKILL.md must document ignoreEffectSuggestionsInTscExitCode: false"
          ).toBe(true);
          expect(
            agents.includes("ignoreEffectSuggestionsInTscExitCode: false"),
            "AGENTS.md must document ignoreEffectSuggestionsInTscExitCode: false"
          ).toBe(true);
          expect(
            skill,
            "SKILL.md must not forbid # imports used by workspace packages"
          ).not.toMatch(/\bDo not introduce\s+`#`\s+aliases\b/iu);
        })
    );

    it.effect("offline root scripts run without varlock", () =>
      Effect.gen(function* checkOfflineScripts() {
        const rootManifest = yield* readRootManifest();

        for (const name of [
          "check",
          "lint",
          "typecheck",
          "test",
          "build",
          "dev",
        ]) {
          const script = rootManifest.scripts?.[name];
          expect(
            script !== undefined && script !== "",
            `Missing root script: ${name}`
          ).toBe(true);

          if (script !== undefined) {
            expect(script, `${name} must be runnable offline`).not.toMatch(
              /\bvarlock\b/iu
            );
          }
        }
      })
    );

    it.effect("docs and skills never recommend bunx", () =>
      Effect.gen(function* forbidBunx() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* repoRoot();

        const skillDocs = yield* fs.glob(".agents/skills/**/*.md", { root });

        const targets = [
          ...docs,
          ...skillDocs.map((file) => file.replaceAll("\\", "/")),
        ];

        yield* Effect.forEach(
          targets,
          (doc) =>
            Effect.gen(function* checkNoBunx() {
              const text = yield* fs
                .stream(path.join(root, doc))
                .pipe(Stream.decodeText(), Stream.mkString);

              expect(
                text,
                `${doc}: use \`bun run\` instead of \`bunx\``
              ).not.toMatch(/\bbunx\b/u);
            }),
          { concurrency: 8, discard: true }
        );
      })
    );

    it.effect(
      "every non-index Effect skill reference includes at least one runnable ts test fence",
      () =>
        Effect.gen(function* requireReferenceTestFences() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* repoRoot();

          const refsDir = path.join(
            root,
            ".agents/skills/effect-ts/references"
          );

          const indexReferences = new Set([
            "architecture.md",
            "installed-version.md",
            "specialized.md",
          ]);

          const entries = yield* fs.readDirectory(refsDir);

          const references = entries
            .filter(
              (entry) => entry.endsWith(".md") && !indexReferences.has(entry)
            )
            .toSorted();

          expect(references.length).toBeGreaterThan(0);

          const missing: string[] = [];

          for (const file of references) {
            const content = yield* fs
              .stream(path.join(refsDir, file))
              .pipe(Stream.decodeText(), Stream.mkString);

            if (
              !/^`{3,}\s*(?:ts|tsx|typescript|mts)\b[^\r\n]*\btest\b/imu.test(
                content
              )
            ) {
              missing.push(file);
            }
          }

          expect(
            missing,
            `Add at least one runnable \`ts test\` fence to: ${missing.join(", ")}`
          ).toEqual([]);
        })
    );
  }
);
