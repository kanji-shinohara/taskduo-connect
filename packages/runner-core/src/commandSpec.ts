import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
  buildBuiltInCommandSpec as buildSpec,
  isBuiltInRunner,
  normalizeRunnerId,
  UnsupportedRunnerError,
  WorkingDirectoryMissingError,
  type BuiltInCommandSpec,
  type BuiltInCommandSpecOptions,
} from "./builtInCommandSpec.js";

export * from "./builtInCommandSpec.js";

function checkDirectory(cwd: string | undefined): void {
  if (cwd === undefined) return;
  try {
    if (cwd && statSync(cwd).isDirectory()) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  throw new WorkingDirectoryMissingError(cwd);
}

export function buildBuiltInCommandSpec(options: BuiltInCommandSpecOptions): BuiltInCommandSpec {
  const runnerId = normalizeRunnerId(options.runnerId);
  if (!isBuiltInRunner(runnerId)) throw new UnsupportedRunnerError(runnerId);
  if (options.executionEnvironment !== "cloud") {
    checkDirectory(options.cwd);
  }

  const platform = options.platform ?? process.platform;
  const paths = platform === "win32" ? win32 : posix;
  const normalize = (directory: string) => {
    const absolute = paths.resolve(directory);
    return platform === "win32" ? absolute.toLowerCase() : absolute;
  };
  const homeDir = options.homeDir ?? homedir();
  return buildSpec({
    ...options,
    platform,
    homeDir: options.cwd && normalize(options.cwd) === normalize(homeDir)
      ? options.cwd
      : homeDir,
  });
}
