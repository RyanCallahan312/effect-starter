import {
  Bytes,
  ByteSize,
  Effect,
  FileSystem,
  flow,
  Layer,
  Option,
  Path,
  Sink,
  Stream,
} from "effect";
import * as PlatformError from "effect/PlatformError";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const failure =
  (reason: PlatformError.SystemError["_tag"]) =>
  (method: string, pathOrDescriptor: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: reason,
        method,
        module: "FileSystem",
        pathOrDescriptor,
      })
    );

const notFound = failure("NotFound");
const alreadyExists = failure("AlreadyExists");
const notEmpty = failure("DirectoryNotEmpty");

const unsupported = (method: string) =>
  new Error(`${method} not implemented in memoryFileSystemLayer`);

// Using an unimplemented capability is a defect in the test harness.
const unsupportedOperation = flow(unsupported, Effect.die);

const prefixOf = (key: string) => (key === "/" ? "/" : `${key}/`);

const infoOf = (entry: Uint8Array | "Directory"): FileSystem.File.Info => ({
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: Option.none(),
  ino: Option.none(),
  mode: 0,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(entry === "Directory" ? 0 : entry.byteLength),
  type: entry === "Directory" ? "Directory" : "File",
  uid: Option.none(),
});

const make = Effect.gen(function* makeMemoryFileSystem() {
  const path = yield* Path.Path;

  const normalize = (p: string) => path.resolve("/", p.replaceAll("\\", "/"));

  const entries = new Map<string, Uint8Array | "Directory">([
    ["/", "Directory"],
    ["/mem", "Directory"],
  ]);

  const isDir = (key: string) => entries.get(key) === "Directory";

  const descendants = (key: string) =>
    [...entries.keys()].filter(
      (name) => name !== key && name.startsWith(prefixOf(key))
    );

  const stat: FileSystem.FileSystem["stat"] = (p) =>
    Effect.suspend(() => {
      const entry = entries.get(normalize(p));

      return entry === undefined
        ? notFound("stat", p)
        : Effect.succeed(infoOf(entry));
    });

  const readFile: FileSystem.FileSystem["readFile"] = (p) =>
    Effect.suspend(() => {
      const entry = entries.get(normalize(p));

      return entry !== undefined && entry !== "Directory"
        ? Effect.succeed(new Uint8Array(entry))
        : notFound("readFile", p);
    });

  const writeFile: FileSystem.FileSystem["writeFile"] = (p, data, options) =>
    Effect.suspend(() => {
      const key = normalize(p);
      const flag = options?.flag ?? "w";

      if (!["w", "wx", "a", "ax"].includes(flag)) {
        return unsupportedOperation(`writeFile ${flag}`);
      }

      if (!isDir(path.dirname(key))) {
        return notFound("writeFile", p);
      }

      const previous = entries.get(key);

      if (
        previous === "Directory" ||
        (previous !== undefined && flag.endsWith("x"))
      ) {
        return alreadyExists("writeFile", p);
      }

      const chunks = flag === "a" && previous ? [previous, data] : [data];
      entries.set(key, Bytes.concat(chunks));

      return Effect.void;
    });

  const remove: FileSystem.FileSystem["remove"] = (p, options) =>
    Effect.suspend(() => {
      const key = normalize(p);

      if (!entries.has(key)) {
        return options?.force === true ? Effect.void : notFound("remove", p);
      }

      const children = descendants(key);

      if (children.length && options?.recursive !== true) {
        return notEmpty("remove", p);
      }

      for (const child of children) {
        entries.delete(child);
      }

      if (key !== "/") {
        entries.delete(key);
      }

      return Effect.void;
    });

  let sequence = 0;

  const temp =
    (
      method: "makeTempDirectory" | "makeTempFile"
    ): FileSystem.FileSystem["makeTempFile"] =>
    ({ directory, prefix = "tmp-", suffix = "" } = {}) =>
      Effect.suspend(() => {
        const base = normalize(directory ?? "/mem");

        if (!isDir(base) || /[\\/]/u.test(prefix + suffix)) {
          return notFound(method, base);
        }

        let key: string;

        do {
          sequence += 1;
          key = path.join(base, `${prefix}${sequence}${suffix}`);
        } while (entries.has(key));

        entries.set(
          key,
          method === "makeTempDirectory" ? "Directory" : new Uint8Array(0)
        );

        return Effect.succeed(key);
      });

  const makeTempDirectory = temp("makeTempDirectory");
  const makeTempFile = temp("makeTempFile");

  const cleanup = (p: string) =>
    Effect.orDie(remove(p, { force: true, recursive: true }));

  return FileSystem.makeNoop({
    access: () => unsupportedOperation("access"),
    chmod: () => unsupportedOperation("chmod"),
    chown: () => unsupportedOperation("chown"),
    copy: () => unsupportedOperation("copy"),
    glob: () => unsupportedOperation("glob"),
    link: () => unsupportedOperation("link"),
    open: () => unsupportedOperation("open"),
    readDirectoryEntries: () => unsupportedOperation("readDirectoryEntries"),
    readLink: () => unsupportedOperation("readLink"),
    symlink: () => unsupportedOperation("symlink"),
    truncate: () => unsupportedOperation("truncate"),
    utimes: () => unsupportedOperation("utimes"),
    watch: () => Stream.die(unsupported("watch")),
    sink: () => Sink.die(unsupported("sink")),
    stream: () => Stream.die(unsupported("stream")),
    stat,
    lstat: stat,
    exists: (p) => Effect.sync(() => entries.has(normalize(p))),
    realPath: (p) => Effect.as(stat(p), normalize(p)),
    readFile,
    readFileString: (p, encoding = "utf-8") =>
      /^utf-?8$/iu.test(encoding)
        ? Effect.map(readFile(p), (bytes) => decoder.decode(bytes))
        : unsupportedOperation(`readFileString ${encoding}`),
    writeFile,
    writeFileString: (p, data, options) =>
      writeFile(p, encoder.encode(data), options),
    copyFile: (from, to) =>
      Effect.flatMap(readFile(from), (data) => writeFile(to, data)),
    makeTempDirectory,
    makeTempFile,
    makeTempDirectoryScoped: (options) =>
      Effect.acquireRelease(makeTempDirectory(options), cleanup),
    makeTempFileScoped: (options) =>
      Effect.acquireRelease(makeTempFile(options), cleanup),
    remove,
    makeDirectory: (p, options) =>
      Effect.suspend(() => {
        const key = normalize(p);

        if (entries.has(key)) {
          return options?.recursive === true && isDir(key)
            ? Effect.void
            : alreadyExists("makeDirectory", p);
        }

        const missing = [key];
        let parent = path.dirname(key);

        while (!isDir(parent)) {
          if (options?.recursive !== true || entries.has(parent)) {
            return notFound("makeDirectory", parent);
          }

          missing.push(parent);
          parent = path.dirname(parent);
        }

        for (const dir of missing) {
          entries.set(dir, "Directory");
        }

        return Effect.void;
      }),
    readDirectory: (p, options) =>
      Effect.suspend(() => {
        const key = normalize(p);

        if (!isDir(key)) {
          return notFound("readDirectory", p);
        }

        const offset = prefixOf(key).length;
        const names = descendants(key).map((name) => name.slice(offset));

        return Effect.succeed(
          options?.recursive === true
            ? names
            : names.filter((name) => !name.includes("/"))
        );
      }),
    rename: (oldPath, newPath) =>
      Effect.suspend(() => {
        const from = normalize(oldPath);
        const to = normalize(newPath);

        if (!entries.has(from) || !isDir(path.dirname(to))) {
          return notFound("rename", entries.has(from) ? newPath : oldPath);
        }

        if (from === to) {
          return Effect.void;
        }

        if (to.startsWith(prefixOf(from))) {
          return failure("InvalidData")("rename", to);
        }

        if (isDir(to) || (entries.has(to) && isDir(from))) {
          return alreadyExists("rename", to);
        }

        for (const [name, value] of entries) {
          if (name === from || name.startsWith(prefixOf(from))) {
            entries.delete(name);
            entries.set(to + name.slice(from.length), value);
          }
        }

        return Effect.void;
      }),
  });
});

/** Fresh in-memory `FileSystem` layer supporting files, directories, `wx`, rename, stat, and scoped temp dirs. */
export const memoryFileSystemLayer: Layer.Layer<
  FileSystem.FileSystem | Path.Path
> = Layer.fresh(
  Layer.effect(FileSystem.FileSystem, make).pipe(Layer.provideMerge(Path.layer))
);
