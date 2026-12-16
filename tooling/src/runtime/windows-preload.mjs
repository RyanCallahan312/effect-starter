import childProcess from "node:child_process";
import fs from "node:fs";
import module from "node:module";

import { isFunction, isObject } from "effect/Predicate";

const isEperm = (cause) =>
  isObject(cause) && "code" in cause && cause.code === "EPERM";

const hideWindow = (options) => {
  if (!isObject(options)) {
    return { windowsHide: true };
  }

  if ("windowsHide" in options && options.windowsHide !== undefined) {
    return options;
  }

  return { ...options, windowsHide: true };
};

// Compat: Both spawn and fork accept (command, options) or (command, args, options).
const hiddenArgs = (args, options) =>
  Array.isArray(args) ? [args, hideWindow(options)] : [hideWindow(args)];

if (process.platform === "win32") {
  const { spawn, fork } = childProcess;
  childProcess.spawn = (command, args, options) =>
    spawn(command, ...hiddenArgs(args, options));
  childProcess.fork = (file, args, options) =>
    fork(file, ...hiddenArgs(args, options));

  // Compat: Directory symlinks can require Developer Mode. Retry only when Node inferred the type.
  const originalSymlink = fs.symlink;
  fs.symlink = (target, linkPath, typeOrDone, maybeDone) => {
    if (typeOrDone !== undefined && !isFunction(typeOrDone)) {
      originalSymlink(target, linkPath, typeOrDone, maybeDone);

      return;
    }

    const done = typeOrDone ?? maybeDone;
    originalSymlink(target, linkPath, (cause) => {
      if (isEperm(cause)) {
        originalSymlink(target, linkPath, "junction", done);
      } else {
        done(cause);
      }
    });
  };

  const originalPromisesSymlink = fs.promises.symlink.bind(fs.promises);

  fs.promises.symlink = async (target, linkPath, type) => {
    try {
      await originalPromisesSymlink(target, linkPath, type);
    } catch (error) {
      if (type === undefined && isEperm(error)) {
        await originalPromisesSymlink(target, linkPath, "junction");

        return;
      }

      throw error;
    }
  };

  module.syncBuiltinESMExports();
}
