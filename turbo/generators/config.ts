import { spawnSync } from "node:child_process";
import path from "node:path";

import type { PlopTypes } from "@turbo/gen";
import { Schema } from "effect";

const readAnswer = Schema.decodeUnknownSync(Schema.optional(Schema.String));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const readWorkspace = Schema.decodeUnknownSync(
  Schema.Struct({
    turbo: Schema.Struct({ paths: Schema.Struct({ root: Schema.String }) }),
  })
);

const input = (name: string, message: string, defaultValue?: string) => ({
  name,
  message,
  type: "input",
  default: defaultValue,
});

const provider = input(
  "secretProvider",
  "Secret provider (proton-pass or env)"
);

const description = input("description", "Project or package description");

export default function configure(plop: PlopTypes.NodePlopAPI) {
  const interactive = !process.argv.some((arg) =>
    /^(?:--args|-a)(?:=|$)/u.test(arg)
  );

  const register = (
    name: string,
    summary: string,
    prompts: ReturnType<typeof input>[]
  ) => {
    plop.setGenerator(name, {
      description: summary,
      prompts: prompts.map((field) => ({ ...field, when: interactive })),
      actions: [
        (answers) => {
          const required = prompts.flatMap((field) =>
            field.default === undefined ? [field.name] : []
          );

          const missing = required.filter(
            (key) => (readAnswer(answers[key]) ?? "").trim() === ""
          );

          if (missing.length > 0) {
            throw new Error(
              `Expected ${name} --args ${required.join(" ")}; missing: ${missing.join(", ")}`
            );
          }

          const fields = prompts.map((field) => [
            field.name,
            readAnswer(answers[field.name]) ?? field.default,
          ]);

          // Run outside Turbo's temporary CJS bundle so Bun and native formatters
          // resolve from the workspace, including on Windows.
          const repoRoot = readWorkspace(answers).turbo.paths.root;

          const runtime = "bun" in process.versions ? process.execPath : "bun";

          const result = spawnSync(
            runtime,
            [path.join(repoRoot, "turbo/generators/generate.ts"), name],
            {
              cwd: repoRoot,
              encoding: "utf-8",
              input: encodeJson(Object.fromEntries(fields)),
            }
          );

          if (result.error) {
            throw result.error;
          }

          if (result.status !== 0) {
            throw new Error(
              result.stderr.trim() || `Failed to generate ${name}`
            );
          }

          return result.stdout.trim();
        },
      ],
    });
  };

  register(
    "init",
    "Name the project and scope its testing and tooling packages",
    [
      input("projectName", "Project slug"),
      input("scope", "npm scope (including @)"),
      description,
    ]
  );
  register("package", "Create a workspace package", [
    input("name", "Package slug"),
    input("kind", "Kind (library or app)"),
    description,
    input("group", "Optional library group", ""),
  ]);
  register("slice", "Add a vertical Effect slice", [
    input("packageDir", "Existing package directory"),
    input("name", "Slice slug"),
    input("entity", "PascalCase entity name"),
  ]);
  const project = [input("name", "Package slug"), description];
  const contracts = input("contractsDir", "RPC contracts library directory");
  register("sqlite", "Create a SQLite library", [
    ...project,
    input("group", "Optional library group", ""),
  ]);
  register("artifact-store", "Add private artifact storage to a library", [
    input("packageDir", "Existing library directory"),
  ]);
  register("rpc-app", "Create an HTTP and WebSocket RPC server", [
    ...project,
    input("contractsDir", "RPC contracts library (blank to create)", ""),
  ]);
  register("cli", "Create an RPC command line client", [...project, contracts]);
  register("mcp", "Create a local stdio MCP server", [...project, contracts]);
  register("web", "Create an Effect UI browser app", [
    input("name", "App slug"),
    description,
    input("e2e", "Include Playwright (true or false)", "true"),
    input("contractsDir", "Optional rpc-app contracts library directory", ""),
  ]);
  register("infra", "Add an Alchemy Cloudflare deployment", [
    input("appSlug", "Application slug (up to 32 characters)"),
    input("domain", "Apex domain"),
    input("profile", "Cloudflare profile"),
    provider,
  ]);
  register("env", "Add Varlock and an Effect configuration boundary", [
    input("packageDir", "Existing package directory"),
    provider,
    input("vaultName", "Example Proton Pass vault", "My App"),
  ]);
  register("mutation", "Add Stryker mutation testing", [
    input("breakThreshold", "Break threshold (0–100)", "90"),
  ]);
  register("oracles", "Add @tanstack/oracles verification for a package", [
    input("packageDir", "Existing package directory"),
  ]);
}
