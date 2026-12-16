// Bootstrap runs before project dependencies (including Effect) are available.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";

const modules = "node_modules";

const isDirectory = (directory: string) =>
  statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;

const sharedRoot = () => {
  const git = Bun.spawnSync(["git", "rev-parse", "--git-common-dir"]);

  if (!git.success) {
    return null;
  }

  const root = path.dirname(path.resolve(git.stdout.toString().trimEnd()));

  if (!isDirectory(root)) {
    return null;
  }

  const main = realpathSync(root);
  const lock = path.join(main, "bun.lock");

  if (
    main !== realpathSync(process.cwd()) &&
    isDirectory(path.join(main, modules)) &&
    statSync("bun.lock", { throwIfNoEntry: false })?.isFile() === true &&
    statSync(lock, { throwIfNoEntry: false })?.isFile() === true &&
    readFileSync("bun.lock").equals(readFileSync(lock))
  ) {
    return main;
  }

  return null;
};

const kind = process.platform === "win32" ? "junction" : "dir";

// Bun's isolated linker keeps external packages in .bun, but links workspace
// dependencies directly into each consumer (including inside @scope folders).
const linkEntries = (main: string, source: string, local: string) => {
  for (const name of readdirSync(source)) {
    const dependency = path.join(source, name);
    const destination = path.join(local, name);

    if (name.startsWith(".") && name !== ".bun" && name !== ".bin") {
      continue;
    }

    if (!isDirectory(dependency)) {
      continue;
    }

    if (name.startsWith("@")) {
      mkdirSync(destination);
      linkEntries(main, dependency, destination);
      continue;
    }

    const target = realpathSync(dependency);
    const relative = path.relative(main, target);

    const workspace =
      relative === "tooling" ||
      /^(?:apps|packages)[\\/][^\\/]+$/u.test(relative);

    symlinkSync(workspace ? path.resolve(relative) : target, destination, kind);
  }
};

const linkModules = (main: string, local: string) => {
  const source = path.join(main, local);

  if (!isDirectory(source) || isDirectory(local)) {
    return;
  }

  const staging = mkdtempSync(`${local}.warm-`);

  try {
    linkEntries(main, source, staging);
    renameSync(staging, local);
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
};

const warm = () => {
  if (isDirectory(modules)) {
    console.log("Worktree already warm.");

    return;
  }

  const main = sharedRoot();

  if (main === null) {
    const install = Bun.spawnSync(
      [process.execPath, "install", "--frozen-lockfile"],
      { stdio: ["inherit", "inherit", "inherit"] }
    );

    process.exitCode = install.exitCode ?? 1;

    return;
  }

  for (const root of ["apps", "packages"]) {
    if (!isDirectory(root)) {
      continue;
    }

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        linkModules(main, path.join(root, entry.name, modules));
      }
    }
  }

  if (isDirectory("tooling")) {
    linkModules(main, path.join("tooling", modules));
  }

  // Publish the fast-path marker only after all workspace links are ready.
  linkModules(main, modules);
  console.log("Worktree warm: linked dependencies from the main checkout.");
};

warm();
