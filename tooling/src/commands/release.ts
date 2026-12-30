import {
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { Digest } from "effect/crypto";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";
import { discoverWorkspaces } from "#workspace-discovery";

export const AccessSchema = Schema.Literals(["public", "restricted"]);

export type Access = typeof AccessSchema.Type;

export const ReleaseOptionsSchema = Schema.Struct({
  dryRun: Schema.Boolean,
  access: Schema.Option(AccessSchema),
  tag: Schema.Option(Schema.String),
});

export type ReleaseOptions = typeof ReleaseOptionsSchema.Type;

const decodeChangeset = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ access: AccessSchema }))
);

export const tagArguments = ["run", "changeset", "git-tag"] as const;

const DependencyMap = Schema.Record(Schema.String, Schema.String);

const ExportConditionValue = Schema.Union([Schema.String, DependencyMap]);

const ManifestSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  private: Schema.optional(Schema.Boolean),
  imports: Schema.optional(Schema.Record(Schema.String, ExportConditionValue)),
  exports: Schema.optional(Schema.Record(Schema.String, ExportConditionValue)),
  dependencies: Schema.optional(DependencyMap),
  devDependencies: Schema.optional(DependencyMap),
  peerDependencies: Schema.optional(DependencyMap),
  optionalDependencies: Schema.optional(DependencyMap),
});

type PackedManifest = typeof ManifestSchema.Type;

const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(ManifestSchema)
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

export class ReleaseFailed extends Schema.TaggedError<
  ReleaseFailed,
  { readonly brand: unique symbol }
>()("ReleaseFailed", { message: Schema.String }) {}

const secretPattern =
  /(?:^|\/)(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$))|\.(?:pem|key)$/iu;

const publishableDirectories = Effect.gen(function* publishableDirectories() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directories: string[] = [];

  for (const { dir } of discoverWorkspaces()) {
    const file = `${dir}/package.json`;
    const manifest = yield* decodeManifest(yield* fs.readFileString(file));

    if (manifest.private !== true) {
      directories.push(path.resolve(path.dirname(file)));
    }
  }

  return directories;
});

export const publishArguments = (
  options: ReleaseOptions,
  defaultAccess: Access
): string[] => {
  const args = ["publish", options.dryRun ? "--dry-run" : "--recursive"];

  if (Option.isSome(options.tag)) {
    args.push("--tag", options.tag.value);
  }

  args.push(
    "--access",
    Option.getOrElse(options.access, () => defaultAccess)
  );

  return args;
};

const runCheckedTool = Effect.fn("Release.runCheckedTool")(
  function* runCheckedTool(
    command: string,
    args: readonly string[],
    cwd: string
  ) {
    const result = yield* childOutput(
      ChildProcess.make(command, args, {
        cwd,
        stdin: "ignore",
      })
    );

    if (result.code !== 0) {
      return yield* ReleaseFailed.make({
        message: `${command} ${args.join(" ")} failed:\n${result.stdout}${result.stderr}`,
      });
    }

    return result;
  }
);

const verifyPackedSources = Effect.fn("Release.verifyPackedSources")(
  function* verifyPackedSources(cwd: string, sourcePaths: readonly string[]) {
    if (sourcePaths.length > 0) {
      const ignored = yield* runCheckedTool(
        "git",
        [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--",
          ...sourcePaths,
        ],
        cwd
      );

      if (ignored.stdout.trim() !== "") {
        return yield* ReleaseFailed.make({
          message: `Ignored files under packed source paths:\n${ignored.stdout}`,
        });
      }
    }

    return yield* Effect.void;
  }
);

export const verifyCleanGitTree = Effect.fn("Release.verifyCleanGitTree")(
  function* verifyCleanGitTree(
    cwd: string,
    sourcePaths: readonly string[] = []
  ) {
    const status = yield* runCheckedTool(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      cwd
    );

    if (status.stdout.trim() !== "") {
      return yield* ReleaseFailed.make({
        message: `Release requires a clean Git tree:\n${status.stdout}`,
      });
    }

    yield* verifyPackedSources(cwd, sourcePaths);

    const indexed = yield* runCheckedTool("git", ["ls-files", "-v"], cwd);

    const hidden = indexed.stdout
      .split(/\r?\n/u)
      .filter((line) => line !== "" && !line.startsWith("H "));

    if (hidden.length > 0) {
      return yield* ReleaseFailed.make({
        message: `Release cannot verify index entries marked assume-unchanged or skip-worktree:\n${hidden.join("\n")}`,
      });
    }

    const rev = yield* runCheckedTool("git", ["rev-parse", "HEAD"], cwd);

    return rev.stdout.trim();
  }
);

const exportTargetStrings = (
  exports: Readonly<Record<string, string | Readonly<Record<string, string>>>>
): readonly string[] =>
  Object.values(exports).flatMap((entry) =>
    Schema.is(Schema.String)(entry) ? [entry] : Object.values(entry)
  );

const decodeSourceMap = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      sourceRoot: Schema.optional(Schema.String),
      sources: Schema.Array(Schema.String),
    })
  )
);

const verifyMapTargets = Effect.fn("Release.verifyMapTargets")(
  function* verifyMapTargets(
    entries: ReadonlySet<string>,
    unpackedRoot: string
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const maps = [...entries].filter((entry) => entry.endsWith(".map"));

    for (const entry of maps) {
      const map = yield* decodeSourceMap(
        yield* fs
          .stream(path.join(unpackedRoot, entry))
          .pipe(Stream.decodeText(), Stream.mkString)
      );

      for (const source of map.sources) {
        const target = path
          .join(path.dirname(entry), map.sourceRoot ?? "", source)
          .replaceAll("\\", "/");

        if (!entries.has(target)) {
          return yield* ReleaseFailed.make({
            message: `Packed source map ${entry} is missing source target ${target}`,
          });
        }
      }
    }

    return yield* Effect.void;
  }
);

const proseLines = (markdown: string): readonly string[] => {
  const lines = markdown.split(/\r?\n/u);
  const prose: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const opening = /^\s*(?<marker>`{3,}|~{3,})/u.exec(line);
    const marker = opening?.groups?.["marker"];

    if (marker === undefined) {
      prose.push(line);
      continue;
    }

    const closing = new RegExp(
      `^\\s*${marker[0]}{${marker.length},}\\s*$`,
      "u"
    );

    index += 1;

    while (index < lines.length && !closing.test(lines[index] ?? "")) {
      index += 1;
    }
  }

  return prose;
};

const headingSlug = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/(?<ticks>`+)(?<span>.*?)\1|<[^>]+>/gu, "$2")
    .replaceAll(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replaceAll(/\s/gu, "-");

const markdownAnchors = (markdown: string): ReadonlySet<string> => {
  const anchors = new Set<string>();
  const duplicates = new Map<string, number>();

  for (const line of proseLines(markdown)) {
    const match = /^\s{0,3}#{1,6}\s+(?<heading>.+?)\s*#*\s*$/u.exec(line);
    const heading = match?.groups?.["heading"];

    if (heading === undefined) {
      continue;
    }

    const base = headingSlug(heading);
    const count = duplicates.get(base) ?? 0;
    duplicates.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }

  return anchors;
};

const resolveArchivePath = (fromFile: string, relativeTarget: string) => {
  const baseParts = fromFile.split("/").slice(0, -1);

  for (const segment of relativeTarget.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (baseParts.length === 0) {
        return null;
      }

      baseParts.pop();
    } else {
      baseParts.push(segment);
    }
  }

  return baseParts.join("/");
};

const linkPattern =
  /\]\([ \t]*(?<destination><[^<>\r\n]*>|(?:[^\s()<>]|\([^()\s]*\))+)(?:[ \t]+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\((?:\\.|[^()\\\r\n])*\)))?[ \t]*\)/gu;

const validateMarkdownDestination = (
  file: string,
  destination: string,
  available: ReadonlySet<string>,
  docs: ReadonlyMap<string, string>,
  anchorCache: Map<string, ReadonlySet<string>>
): string | null => {
  if (
    destination === "" ||
    /^[a-zA-Z][\w+.-]*:/u.test(destination) ||
    destination.startsWith("//")
  ) {
    return null;
  }

  const separator = destination.indexOf("#");

  const target =
    separator === -1 ? destination : destination.slice(0, separator);

  const anchor =
    separator === -1
      ? undefined
      : destination.slice(separator + 1).toLowerCase();

  const resolved = target === "" ? file : resolveArchivePath(file, target);

  if (resolved === null || !available.has(resolved)) {
    return `Packed Markdown ${file} links to missing target ${destination}`;
  }

  if (
    anchor !== undefined &&
    anchor !== "" &&
    resolved.toLowerCase().endsWith(".md")
  ) {
    let anchors = anchorCache.get(resolved);

    if (anchors === undefined) {
      anchors = markdownAnchors(docs.get(resolved) ?? "");
      anchorCache.set(resolved, anchors);
    }

    if (!anchors.has(anchor)) {
      return `Packed Markdown ${file} links to missing heading anchor ${resolved}#${anchor}`;
    }
  }

  return null;
};

const verifyPackedMarkdownLinks = Effect.fn(
  "Release.verifyPackedMarkdownLinks"
)(function* verifyPackedMarkdownLinks(
  entries: ReadonlySet<string>,
  unpackedRoot: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const available = new Set<string>();

  for (const entry of entries) {
    if (entry.startsWith("package/")) {
      available.add(entry.slice("package/".length));
    }
  }

  const markdownFiles = [...available].filter((file) =>
    file.toLowerCase().endsWith(".md")
  );

  if (markdownFiles.length === 0) {
    return yield* Effect.void;
  }

  const loaded = yield* Effect.forEach(
    markdownFiles,
    (file) =>
      fs.stream(path.join(unpackedRoot, "package", file)).pipe(
        Stream.decodeText(),
        Stream.mkString,
        Effect.map((content) => [file, content] as const)
      ),
    { concurrency: 4 }
  );

  const docs = new Map(loaded);
  const anchorCache = new Map<string, ReadonlySet<string>>();

  for (const [file, markdown] of docs) {
    for (const line of proseLines(markdown)) {
      for (const match of line.matchAll(linkPattern)) {
        const raw = match.groups?.["destination"] ?? "";

        const destination =
          raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;

        const error = validateMarkdownDestination(
          file,
          destination,
          available,
          docs,
          anchorCache
        );

        if (error !== null) {
          return yield* ReleaseFailed.make({ message: error });
        }
      }
    }
  }

  return yield* Effect.void;
});

const runtimeExportSpecifiers = (
  manifest: PackedManifest
): readonly string[] => {
  const { name, exports } = manifest;

  if (name === undefined || exports === undefined) {
    return [];
  }

  const specifiers: string[] = [];

  for (const [subpath, entry] of Object.entries(exports)) {
    const target = Predicate.isString(entry)
      ? entry
      : (entry["import"] ?? entry["default"]);

    if (target === undefined || !/\.(?:[cm]?js)$/u.test(target)) {
      continue;
    }

    specifiers.push(subpath === "." ? name : `${name}${subpath.slice(1)}`);
  }

  return specifiers;
};

const verifyPackedManifestRules = (
  manifest: PackedManifest,
  entries: ReadonlySet<string>,
  label: string
): string | null => {
  for (const group of [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.peerDependencies,
    manifest.optionalDependencies,
  ]) {
    for (const [dep, range] of Object.entries(group ?? {})) {
      if (range.startsWith("catalog:") || range.startsWith("workspace:")) {
        return `Packed manifest for ${label} leaked protocol range for ${dep}: ${range}`;
      }
    }
  }

  for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
    if (/^[~^]/u.test(range.trim())) {
      return `Packed manifest for ${label} uses non-exact range for dependency ${dep}: ${range}`;
    }
  }

  for (const [key, value] of Object.entries(manifest.imports ?? {})) {
    if (!key.startsWith("#") || Predicate.isString(value)) {
      continue;
    }

    const { development } = value;

    if (development !== undefined && /^\.?\/?src\//u.test(development)) {
      return `Packed manifest for ${label} exposes development import ${key} pointing to ${development}`;
    }
  }

  for (const target of exportTargetStrings(manifest.exports ?? {})) {
    if (!target.startsWith("./")) {
      return `Packed manifest export target must be relative: ${target}`;
    }

    const archiveEntry = `package/${target.slice(2)}`;

    if (!entries.has(archiveEntry)) {
      return `Packed archive for ${label} is missing export target ${archiveEntry}`;
    }
  }

  return null;
};

export const verifyIsolatedConsumer = Effect.fn(
  "Release.verifyIsolatedConsumer"
)(function* verifyIsolatedConsumer(
  tarball: string,
  manifest: PackedManifest,
  scratch: string
) {
  const { name } = manifest;

  if (name === undefined) {
    return yield* Effect.void;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const consumerDir = path.join(scratch, "consumer");
  yield* fs.makeDirectory(consumerDir, { recursive: true });

  const relativeTarball = path
    .relative(consumerDir, tarball)
    .replaceAll("\\", "/");

  const dependencyEntries: readonly (readonly [string, string])[] = [
    [name, `file:${relativeTarball}`],
    ...Object.entries(manifest.peerDependencies ?? {}),
  ];

  yield* fs.writeFileString(
    path.join(consumerDir, "package.json"),
    yield* encodeJson({
      private: true,
      type: "module",
      dependencies: Object.fromEntries(dependencyEntries),
    })
  );

  yield* runCheckedTool(
    process.execPath,
    ["install", "--ignore-scripts"],
    consumerDir
  );

  const specifiers = runtimeExportSpecifiers(manifest);

  const effectDeps = [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ];

  const checkEffect = effectDeps.some(
    (dep) => dep === "effect" || dep.startsWith("@effect/")
  );

  const effectAdapters = effectDeps.filter((dep) => dep.startsWith("@effect/"));

  const script = [
    'import { realpathSync } from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    `const consumerDir = ${yield* encodeJson(consumerDir)};`,
    `const specifiers = ${yield* encodeJson([...specifiers])};`,
    `const checkEffect = ${yield* encodeJson(checkEffect)};`,
    `const effectAdapters = ${yield* encodeJson(effectAdapters)};`,
    'const modulesRoot = realpathSync(path.join(consumerDir, "node_modules"));',
    'const consumerPkg = path.join(consumerDir, "package.json");',
    "const resolveInside = (specifier, fromPath) => {",
    "  const file = realpathSync(fileURLToPath(import.meta.resolve(specifier, fromPath)));",
    "  if (!file.startsWith(modulesRoot + path.sep)) {",
    '    throw new Error(specifier + " resolved outside isolated consumer: " + file);',
    "  }",
    "  return file;",
    "};",
    "const resolvedEntries = [];",
    "for (const specifier of specifiers) {",
    "  const file = resolveInside(specifier, consumerPkg);",
    "  resolvedEntries.push(file);",
    "  await import(specifier);",
    "}",
    "if (checkEffect) {",
    '  const consumerEffect = resolveInside("effect/package.json", consumerPkg);',
    "  for (const entryPath of resolvedEntries) {",
    '    const entryEffect = resolveInside("effect/package.json", entryPath);',
    "    if (entryEffect !== consumerEffect) {",
    '      throw new Error("Duplicate effect installation: " + entryEffect + " !== " + consumerEffect);',
    "    }",
    "  }",
    "  for (const adapter of effectAdapters) {",
    '    const adapterPkg = resolveInside(adapter + "/package.json", consumerPkg);',
    '    const adapterEffect = resolveInside("effect/package.json", adapterPkg);',
    "    if (adapterEffect !== consumerEffect) {",
    '      throw new Error("Duplicate effect installation via " + adapter + ": " + adapterEffect + " !== " + consumerEffect);',
    "    }",
    "  }",
    "}",
  ].join("\n");

  const result = yield* runCheckedTool(
    process.execPath,
    ["--no-install", "--eval", script],
    consumerDir
  );

  if (result.stdout !== "" || result.stderr !== "") {
    return yield* ReleaseFailed.make({
      message: `Isolated consumer import for ${name} emitted unexpected output:\n${result.stdout}${result.stderr}`,
    });
  }

  return yield* Effect.void;
});

export const qualifyPackedPackage = Effect.fn("Release.qualifyPackedPackage")(
  function* qualifyPackedPackage(directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const scratch = yield* fs.makeTempDirectoryScoped({
      prefix: "starter-release-pack-",
    });

    const tarball = path.join(scratch, `${path.basename(directory)}.tgz`);

    yield* runCheckedTool(
      process.execPath,
      ["pm", "pack", "--ignore-scripts", "--filename", tarball],
      directory
    );

    const digest = yield* Digest.Digest;
    const bytes = yield* fs.readFile(tarball);

    const sha256 = yield* digest.digestHex(Digest.sha256, bytes);

    const { stdout: listing } = yield* runCheckedTool(
      "tar",
      ["-tzf", tarball],
      scratch
    );

    const entries = new Set(
      listing
        .split(/\r?\n/u)
        .map((entry) => entry.trim())
        .filter(Boolean)
    );

    for (const entry of entries) {
      if (secretPattern.test(entry)) {
        return yield* ReleaseFailed.make({
          message: `Packed archive for ${directory} contains secret file: ${entry}`,
        });
      }
    }

    const unpackedRoot = path.join(scratch, "unpacked");
    yield* fs.makeDirectory(unpackedRoot, { recursive: true });
    yield* runCheckedTool("tar", ["-xzf", tarball], unpackedRoot);

    const packedManifestText = yield* fs.readFileString(
      path.join(unpackedRoot, "package/package.json")
    );

    const manifest = yield* decodeManifest(packedManifestText);

    const manifestError = verifyPackedManifestRules(
      manifest,
      entries,
      manifest.name ?? directory
    );

    if (manifestError !== null) {
      return yield* ReleaseFailed.make({ message: manifestError });
    }

    yield* verifyMapTargets(entries, unpackedRoot);
    yield* verifyPackedMarkdownLinks(entries, unpackedRoot);
    yield* verifyIsolatedConsumer(tarball, manifest, scratch);

    return {
      name: manifest.name ?? path.basename(directory),
      version: manifest.version ?? "0.0.0",
      sha256,
    };
  },
  Effect.scoped
);

const runBun = Effect.fn("Release.runBun")(function* runBun(
  args: readonly string[],
  cwd: string,
  dryRun?: boolean
) {
  // Compat: Bun requires an auth token even for local, non-publishing previews.
  const env = dryRun === true ? { NPM_CONFIG_TOKEN: "dry-run" } : {};

  const { code, stdout, stderr } = yield* childOutput(
    ChildProcess.make(process.execPath, args, {
      cwd,
      env,
      extendEnv: true,
      stdin: "ignore",
    })
  );

  yield* code === 0
    ? Effect.void
    : ReleaseFailed.make({ message: `${stdout}${stderr}` });

  if (stdout.trim() !== "") {
    yield* Console.log(stdout.trimEnd());
  }

  if (stderr.trim() !== "") {
    yield* Console.error(stderr.trimEnd());
  }
});

export const release = Effect.fn("Release.main")(function* release(
  options: ReleaseOptions
) {
  const directories = yield* publishableDirectories;

  if (directories.length === 0) {
    yield* Console.log("No public workspaces to publish.");

    return;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const { access } = yield* decodeChangeset(
    yield* fs.readFileString(".changeset/config.json")
  );

  const command = publishArguments(options, access);

  const sourcePaths: string[] = [];

  for (const directory of directories) {
    for (const subdir of ["src", "node", "runtime", "support"] as const) {
      const candidate = path.join(directory, subdir);

      if (yield* fs.exists(candidate)) {
        sourcePaths.push(path.relative(".", candidate).replaceAll("\\", "/"));
      }
    }
  }

  const sourceSha = options.dryRun
    ? yield* verifyPackedSources(".", sourcePaths).pipe(Effect.as("dry-run"))
    : yield* verifyCleanGitTree(".", sourcePaths);

  for (const directory of directories) {
    if (options.dryRun) {
      yield* runBun(command, directory, true);
    }

    const qualified = yield* qualifyPackedPackage(directory);
    yield* Console.log(
      `Verified ${qualified.name}@${qualified.version} (${qualified.sha256}) at ${sourceSha}`
    );
  }

  if (options.dryRun) {
    return;
  }

  yield* runBun(command, ".");
  yield* runBun(tagArguments, ".");
});
