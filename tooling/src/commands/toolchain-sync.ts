import { Console, Effect, FileSystem, Runtime, Schema } from "effect";
import { Toml } from "effect/encoding";

import { formatJson } from "#format";

export class ToolchainError extends Schema.TaggedError<
  ToolchainError,
  { readonly brand: unique symbol }
>()("ToolchainError", { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

const Version = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u)
);

const Manifest = Schema.Struct({
  packageManager: Schema.String,
  overrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  catalogs: Schema.Record(
    Schema.String,
    Schema.Record(Schema.String, Schema.String)
  ),
});

const Pins = Schema.Struct({
  bun: Version,
  tsrs: Version,
  "@effect/tsgo": Version,
  effect: Version,
});

const readManifest = Effect.fn("Toolchain.manifest")(function* readManifest() {
  const fs = yield* FileSystem.FileSystem;

  const raw: unknown = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Json)
  )(yield* fs.readFileString("package.json"));

  // Invariant: validate without stripping unrelated manifest fields on write.
  if (!Schema.is(Manifest)(raw) || !raw.packageManager.startsWith("bun@")) {
    return yield* ToolchainError.make({
      message:
        "Expected packageManager bun@<version> and named catalogs in package.json.",
    });
  }

  const compiler = raw.catalogs["typescript"];

  const pins = yield* Schema.decodeUnknownEffect(Pins)({
    bun: raw.packageManager.slice(4),
    effect: raw.catalogs["effect"]?.["effect"],
    tsrs: compiler?.["tsrs"],
    "@effect/tsgo": compiler?.["@effect/tsgo"],
  });

  return { raw, pins };
});

export const readCanonicalPins = Effect.fn("Toolchain.readCanonicalPins")(
  function* readCanonicalPins() {
    return (yield* readManifest()).pins;
  }
);

const Mise = Schema.Struct({
  tools: Schema.optional(
    Schema.Struct({ bun: Schema.optional(Schema.String) })
  ),
});

const parseMise = Effect.fn("Toolchain.parseMise")(function* parseMise(
  text: string
) {
  const toml = yield* Effect.fromResult(Toml.parse(text));
  const config = yield* Schema.decodeEffect(Mise)(toml);

  return config.tools?.bun ?? null;
});

const readOptional = Effect.fn("Toolchain.readOptional")(function* readOptional(
  file: string
) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs
    .readFileString(file)
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(""))
    );
});

export const readMiseBun = Effect.fn("Toolchain.readMiseBun")(
  function* readMiseBun() {
    return yield* parseMise(yield* readOptional("mise.toml"));
  }
);

const updateMise = Effect.fn("Toolchain.updateMise")(function* updateMise(
  text: string,
  bun: string
) {
  if ((yield* parseMise(text)) === bun) {
    return text;
  }

  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/u);

  const header = lines.findIndex((line) =>
    /^\s*\[tools\]\s*(?:#.*)?$/u.test(line)
  );

  const assignment = `bun = "${bun}"`;

  if (header === -1) {
    return `${text}${text.length === 0 ? "" : newline}[tools]${newline}${assignment}${newline}`;
  }

  for (let index = header + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (/^\s*\[/u.test(line)) {
      break;
    }

    if (/^\s*bun\s*=/u.test(line)) {
      lines[index] = line.replace(
        /^(?<prefix>\s*bun\s*=\s*)(?<quote>["'])[^"']*\k<quote>/u,
        `$<prefix>$<quote>${bun}$<quote>`
      );

      return lines.join(newline);
    }
  }

  lines.splice(header + 1, 0, assignment);

  return lines.join(newline);
});

const integrationNames = new Set([
  "@effect/vitest",
  "@effect/platform-bun",
  "@effect/sql-sqlite-bun",
  "@effect/sql-sqlite-node",
]);

const updateReadme = (text: string, pins: typeof Pins.Type) => {
  const versions = new Map(Object.entries(pins));

  for (const name of integrationNames) {
    versions.set(name, pins.effect);
  }

  return text.replaceAll(
    /(?<![@/\w.-])(?<name>@effect\/[\w-]+|bun|tsrs|effect)@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/gu,
    (match: string, name: string) => {
      const version = versions.get(name);

      return version === undefined ? match : `${name}@${version}`;
    }
  );
};

const planSync = Effect.fn("Toolchain.planSync")(function* planSync() {
  const { raw, pins } = yield* readManifest();
  const catalogs = { ...raw.catalogs };
  const changes: string[] = [];
  const files = new Map<string, string>();

  for (const [group, entries] of Object.entries(catalogs)) {
    const next = { ...entries };

    const targets = Object.keys(entries).filter((name) =>
      integrationNames.has(name)
    );

    if (group === "typescript") {
      targets.push("@types/bun");
    }

    for (const name of targets) {
      const version = name === "@types/bun" ? pins.bun : pins.effect;

      if (entries[name] !== version) {
        changes.push(
          `package.json: ${name}: ${entries[name] ?? "missing"} -> ${version}`
        );
        next[name] = version;
      }
    }

    catalogs[group] = next;
  }

  const manifest = { ...raw, catalogs };
  const override = raw.overrides?.["effect"];

  if (override !== undefined && override !== pins.effect) {
    changes.push(
      `package.json: overrides.effect: ${override} -> ${pins.effect}`
    );
    manifest.overrides = { ...raw.overrides, effect: pins.effect };
  }

  if (changes.length > 0) {
    files.set("package.json", yield* formatJson("package.json", manifest));
  }

  const mise = yield* readOptional("mise.toml");
  const nextMise = yield* updateMise(mise, pins.bun);

  if ((yield* parseMise(nextMise)) !== pins.bun) {
    return yield* ToolchainError.make({
      message: "Expected a quoted bun version under [tools] in mise.toml.",
    });
  }

  if (mise !== nextMise) {
    changes.push(`mise.toml: bun -> ${pins.bun}`);
    files.set("mise.toml", nextMise);
  }

  const readme = yield* readOptional("README.md");
  const nextReadme = updateReadme(readme, pins);

  if (readme !== nextReadme) {
    changes.push("README.md: refresh toolchain pins");
    files.set("README.md", nextReadme);
  }

  return { files, details: changes.join("\n") };
});

export const toolchainSync = Effect.fn("Tooling.toolchainSync")(
  function* toolchainSync(check: boolean) {
    const fs = yield* FileSystem.FileSystem;
    const { files, details } = yield* planSync();

    if (files.size === 0) {
      return yield* Console.log("Toolchain pins are in sync.");
    }

    if (check) {
      return yield* ToolchainError.make({
        message: `Toolchain drift detected:\n${details}\nRun \`bun run toolchain:sync\` to update derived toolchain pins.`,
      });
    }

    for (const [file, text] of files) {
      yield* fs.writeFileString(file, text);
    }

    return yield* Console.log(`Updated toolchain files:\n${details}`);
  },
  Effect.tapErrorTag("ToolchainError", (failure) =>
    Console.error(failure.message)
  )
);
