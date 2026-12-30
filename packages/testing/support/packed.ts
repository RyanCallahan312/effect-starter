import {
  Array,
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class PackedCheckError extends Schema.TaggedError<
  PackedCheckError,
  { readonly brand: unique symbol }
>()("PackedCheckError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)),
}) {}

const nonempty = Schema.is(Schema.NonEmptyString);

const decodeNpmManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.Literal("npm"),
      version: Schema.String,
      bin: Schema.Struct({ npm: Schema.String }),
    })
  )
);

const decodeSourceMap = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      file: Schema.String,
      sourceRoot: Schema.optional(Schema.String),
      sources: Schema.Array(Schema.String),
    })
  )
);

const failCheck = (message: string, cause?: unknown) =>
  cause === undefined
    ? PackedCheckError.make({ message })
    : PackedCheckError.make({ message, cause: Redacted.make(cause) });

const runProcess = Effect.fnUntraced(function* runProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeout: "5 seconds" | "120 seconds";
  }
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const result = yield* Effect.scoped(
    Effect.gen(function* spawnAndCollect() {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: options.cwd,
          env: options.env,
          stdin: "ignore",
        })
      );

      return yield* Effect.all(
        {
          code: child.exitCode,
          stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        },
        { concurrency: "unbounded" }
      );
    })
  ).pipe(
    Effect.timeout(options.timeout),
    Effect.mapError((cause) =>
      failCheck(`${command} ${args.join(" ")} failed`, cause)
    )
  );

  if (result.code !== 0) {
    return yield* failCheck(
      `${command} ${args.join(" ")} exited with code ${result.code}:\n${result.stdout}${result.stderr}`
    );
  }

  return result;
});

const npmCliAt = (path: Path.Path, prefix: string) =>
  path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");

const npmModuleCli = Effect.gen(function* resolveNpmModuleCli() {
  const path = yield* Path.Path;

  const resolvedUrl = yield* Effect.try({
    try: () =>
      new URL("bin/npm-cli.js", import.meta.resolve("npm/package.json")),
    catch: () => failCheck("Could not resolve npm/package.json"),
  }).pipe(Effect.option);

  if (Option.isNone(resolvedUrl)) {
    return Option.none<string>();
  }

  return yield* path.fromFileUrl(resolvedUrl.value).pipe(Effect.option);
});

const resolveNpmCandidates = Effect.fnUntraced(function* resolveNpmCandidates(
  node: string,
  settings: {
    readonly appData: Option.Option<string>;
    readonly npmExec: Option.Option<string>;
    readonly npmPrefix: Option.Option<string>;
    readonly searchPath: string;
  }
) {
  const path = yield* Path.Path;
  const delimiter = path.sep === "\\" ? ";" : ":";

  const pathDirs = settings.searchPath
    .split(delimiter)
    .map((entry) => entry.replace(/^"(?<directory>.*)"$/u, "$<directory>"))
    .filter(nonempty);

  const appDataNpm = settings.appData.pipe(
    Option.filter(nonempty),
    Option.map((dir) => path.join(dir, "npm")),
    Option.getOrUndefined
  );

  const directories = [
    path.dirname(node),
    Option.getOrUndefined(settings.npmPrefix),
    ...pathDirs,
    appDataNpm,
  ].filter(nonempty);

  const moduleCli = Option.getOrUndefined(yield* npmModuleCli);

  return new Set(
    [
      Option.getOrUndefined(settings.npmExec),
      moduleCli,
      ...directories.flatMap((directory) => [
        npmCliAt(path, directory),
        npmCliAt(path, path.join(directory, "..", "lib")),
        path.join(directory, "npm"),
      ]),
    ].filter(nonempty)
  );
});

const loadNpmSettings = Effect.gen(function* loadNpmSettings() {
  const appData = yield* Config.option(Config.String("APPDATA"));
  const npmCli = yield* Config.option(Config.String("PACKED_NPM_CLI"));
  const npmExec = yield* Config.option(Config.String("npm_execpath"));

  const npmPrefix = yield* Config.option(
    Config.String("npm_config_prefix").pipe(
      Config.orElse(() => Config.String("NPM_CONFIG_PREFIX"))
    )
  );

  const searchPath = yield* Config.String("PATH").pipe(
    Config.orElse(() => Config.String("Path")),
    Config.withDefault("")
  );

  return { appData, npmCli, npmExec, npmPrefix, searchPath };
});

/** Installs dependencies into an isolated consumer directory using a verified npm CLI. */
export const installNpm = Effect.fn("Testing.installNpm")(function* installNpm(
  node: string,
  consumerDir: string,
  offline: boolean,
  ambientEnv: Readonly<Record<string, string | undefined>> = process.env
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* loadNpmSettings;

  const npmEnvironment = {
    ...Object.fromEntries(
      Object.entries(ambientEnv).filter(([key]) => !/^npm_config_/iu.test(key))
    ),
    NODE_PATH: "",
  };

  const npmConfigArgs = [
    "--userconfig",
    path.join(consumerDir, "isolated-user.npmrc"),
    "--globalconfig",
    path.join(consumerDir, "isolated-global.npmrc"),
  ];

  const checkNpmCli = Effect.fnUntraced(function* checkNpmCli(
    candidate: string
  ) {
    const cli = yield* fs
      .realPath(candidate)
      .pipe(
        Effect.mapError((cause) =>
          failCheck(`Could not resolve npm CLI ${candidate}`, cause)
        )
      );

    if (path.basename(cli) !== "npm-cli.js") {
      return yield* failCheck(`Expected npm-cli.js, received ${cli}`);
    }

    const root = path.dirname(path.dirname(cli));

    const manifestText = yield* fs
      .readFileString(path.join(root, "package.json"))
      .pipe(
        Effect.mapError((cause) =>
          failCheck(`Could not read npm package.json under ${root}`, cause)
        )
      );

    const manifest = yield* decodeNpmManifest(manifestText).pipe(
      Effect.mapError((cause) =>
        failCheck(`Invalid npm package.json under ${root}`, cause)
      )
    );

    const resolvedBin = yield* fs
      .realPath(path.resolve(root, manifest.bin.npm))
      .pipe(
        Effect.mapError((cause) =>
          failCheck(`Could not resolve npm bin ${manifest.bin.npm}`, cause)
        )
      );

    if (resolvedBin !== cli) {
      return yield* failCheck(`npm bin mismatch: ${resolvedBin} !== ${cli}`);
    }

    if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(manifest.version)) {
      return yield* failCheck(`Invalid npm version: ${manifest.version}`);
    }

    const { stdout } = yield* runProcess(
      node,
      [cli, ...npmConfigArgs, "--version"],
      {
        cwd: consumerDir,
        env: npmEnvironment,
        timeout: "5 seconds",
      }
    );

    if (stdout.trim() !== manifest.version) {
      return yield* failCheck(
        `npm --version ${stdout.trim()} did not match manifest ${manifest.version}`
      );
    }

    return { cli, version: manifest.version };
  });

  const resolveNpmCli = Effect.gen(function* resolveCli() {
    if (Option.isSome(settings.npmCli)) {
      return yield* checkNpmCli(settings.npmCli.value).pipe(
        Effect.mapError((cause) =>
          failCheck(
            "PACKED_NPM_CLI must point to a working npm-cli.js from an installed npm package.",
            cause
          )
        )
      );
    }

    const candidates = yield* resolveNpmCandidates(node, settings);

    for (const candidate of candidates) {
      const checked = yield* checkNpmCli(candidate).pipe(Effect.option);

      if (Option.isSome(checked)) {
        return checked.value;
      }
    }

    return yield* failCheck(
      "Could not find a working npm-cli.js. Set PACKED_NPM_CLI to an installed npm CLI."
    );
  });

  const npmArgs = [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-update-notifier",
    "--cache",
    path.join(consumerDir, ".install-cache"),
    ...npmConfigArgs,
  ];

  if (offline) {
    npmArgs.push("--offline");
  }

  const npm = yield* resolveNpmCli;

  // Why: Unpacking local Effect and optional peer archives on Windows can exceed 30s.
  const { stderr } = yield* runProcess(node, [npm.cli, ...npmArgs], {
    cwd: consumerDir,
    env: npmEnvironment,
    timeout: "120 seconds",
  });

  if (stderr !== "") {
    return yield* failCheck(`npm install wrote unexpected stderr:\n${stderr}`);
  }

  return npm.version;
});

const hasHeading = (markdown: string, anchor: string) =>
  Array.fromIterable(markdown.matchAll(/^#{1,6} +(?<heading>.+)$/gmu))
    .map((match) =>
      (match.groups?.["heading"] ?? "")
        .toLowerCase()
        .trim()
        .replaceAll(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
        .replaceAll(" ", "-")
    )
    .includes(anchor);

const posixDirname = (file: string) => {
  const index = file.lastIndexOf("/");

  return index === -1 ? "." : file.slice(0, index);
};

const posixJoin = (base: string, target: string) => {
  const parts = (base === "." ? "" : base).split("/").filter(Boolean);

  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (parts.length === 0) {
        return null;
      }

      parts.pop();
    } else {
      parts.push(segment);
    }
  }

  return parts.join("/");
};

const posixRelative = (fromDir: string, toFile: string) => {
  const fromParts = fromDir === "." ? [] : fromDir.split("/").filter(Boolean);
  const toParts = toFile.split("/").filter(Boolean);
  let shared = 0;

  while (
    shared < fromParts.length &&
    shared < toParts.length &&
    fromParts[shared] === toParts[shared]
  ) {
    shared += 1;
  }

  return [
    ...Array.replicate("..", fromParts.length - shared),
    ...toParts.slice(shared),
  ].join("/");
};

/** Verifies every relative link and `#heading` anchor across packed Markdown files. */
export const checkPackedLinks = Effect.fn("Testing.checkPackedLinks")(
  function* checkPackedLinks(packageDir: string, files: readonly string[]) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const available = new Set(
      files.map((file) => file.slice("package/".length))
    );

    const markdownFiles = [...available].filter((file) => file.endsWith(".md"));

    const loaded = yield* Effect.forEach(
      markdownFiles,
      (file) =>
        fs.stream(path.join(packageDir, file)).pipe(
          Stream.decodeText(),
          Stream.mkString,
          Effect.mapBoth({
            onSuccess: (content) => [file, content] as const,
            onFailure: (cause) =>
              failCheck(`Could not read packed Markdown ${file}`, cause),
          })
        ),
      { concurrency: 8 }
    );

    const docs = new Map(loaded);

    for (const [file, markdown] of docs) {
      for (const match of markdown.matchAll(
        /\]\([ \t]*(?<destination><[^<>\r\n]*>|(?:[^\s()<>]|\([^()\s]*\))+)(?:[ \t]+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\((?:\\.|[^()\\\r\n])*\)))?[ \t]*\)/gu
      )) {
        const raw = match.groups?.["destination"] ?? "";

        const destination =
          raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;

        if (
          /^[a-zA-Z][\w+.-]*:/u.test(destination) ||
          destination.startsWith("//")
        ) {
          continue;
        }

        const separator = destination.indexOf("#");

        const target =
          separator === -1 ? destination : destination.slice(0, separator);

        const anchor =
          separator === -1 ? undefined : destination.slice(separator + 1);

        const resolved =
          target === "" ? file : posixJoin(posixDirname(file), target);

        if (resolved === null || !available.has(resolved)) {
          return yield* failCheck(
            `${file} links to missing ${resolved ?? destination}`
          );
        }

        if (
          nonempty(anchor) &&
          resolved.endsWith(".md") &&
          !hasHeading(docs.get(resolved) ?? "", anchor)
        ) {
          return yield* failCheck(
            `${file} links to missing ${resolved}#${anchor}`
          );
        }
      }
    }
  }
);

/** Verifies every emitted `.map` file resolves back to its expected packed source path. */
export const checkSourceMaps = Effect.fn("Testing.checkSourceMaps")(
  function* checkSourceMaps(
    packageDir: string,
    files: readonly string[],
    sourceDirectory: (stem: string) => string = () => "src"
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const maps = files.filter((file) => file.endsWith(".map"));

    yield* Effect.forEach(
      maps,
      (file) =>
        Effect.gen(function* verifyMap() {
          const target = file.slice("package/".length);

          const raw = yield* fs.stream(path.join(packageDir, target)).pipe(
            Stream.decodeText(),
            Stream.mkString,
            Effect.mapError((cause) =>
              failCheck(`Could not read source map ${target}`, cause)
            )
          );

          const map = yield* decodeSourceMap(raw).pipe(
            Effect.mapError((cause) =>
              failCheck(`Invalid source map ${target}`, cause)
            )
          );

          const expectedFile = path.basename(target, ".map");

          if (map.file !== expectedFile) {
            return yield* failCheck(
              `Source map ${target} file mismatch: ${map.file} !== ${expectedFile}`
            );
          }

          const stem = target
            .slice("dist/".length)
            .replace(/\.(?:d\.ts|js)\.map$/u, "");

          if ((map.sourceRoot ?? "") !== "") {
            return yield* failCheck(
              `Source map ${target} must not set sourceRoot: ${map.sourceRoot}`
            );
          }

          const expectedSource = posixRelative(
            posixDirname(target),
            `${sourceDirectory(stem)}/${stem}.ts`
          );

          if (map.sources.length !== 1 || map.sources[0] !== expectedSource) {
            return yield* failCheck(
              `Source map ${target} sources ${map.sources.join(", ")} did not match ${expectedSource}`
            );
          }
        }),
      { concurrency: 8, discard: true }
    );
  }
);
