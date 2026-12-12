// Pure helpers for starting the local Subconscious engine from the extension.
//
// The extension launches the engine the same way the desktop app does: the packaged
// tray engine, detached from this process, guarded by a cross-process lock so several
// IDE windows opening at once (the extension starts with the IDE) start exactly one
// engine. Nothing here imports `vscode`, so it is unit-testable in plain Node.

import * as fs from "fs";
import * as path from "path";

/** Lock file written in the engine data directory while one process is launching. */
export const LAUNCH_LOCK_FILE = "extension-engine-launch.lock";

/** A lock older than this is assumed to belong to a crashed launcher and is replaced. */
export const LAUNCH_LOCK_STALE_MS = 60_000;

/** How long to wait for a launched engine to answer health checks (matches the desktop app). */
export const ENGINE_STARTUP_TIMEOUT_MS = 45_000;

/** The default command: `subconscious` resolves via PATH (the MSIX alias on Windows). */
export const DEFAULT_ENGINE_COMMAND = "subconscious";

/** Environment override for the engine executable, shared with the desktop app. */
export const ENGINE_EXE_ENVIRONMENT_VARIABLE = "SUBCONSCIOUS_ENGINE_EXE";

/**
 * The executable to run. An explicit `SUBCONSCIOUS_ENGINE_EXE` wins, then a customised
 * `subconscious.engineCommand`, then the default.
 */
export function resolveEngineCommand(
  configured: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const override = environment[ENGINE_EXE_ENVIRONMENT_VARIABLE]?.trim();
  if (override) {
    return override;
  }
  const trimmed = configured?.trim();
  return trimmed ? trimmed : DEFAULT_ENGINE_COMMAND;
}

/**
 * Arguments that start the tray engine as a detached background service
 * (`subconscious start --detached`). `--dev` selects the development engine and
 * `--data-dir` pins the data directory the extension is watching.
 */
export function engineStartArguments(options: { dev: boolean; dataDir?: string }): string[] {
  const args = ["start"];
  if (options.dev) {
    args.push("--dev");
  }
  const dataDir = options.dataDir?.trim();
  if (dataDir) {
    args.push("--data-dir", dataDir);
  }
  args.push("--detached");
  return args;
}

/** Whether `command` is a Windows batch/cmd script, which Node can only start through a shell. */
export function needsShell(command: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

/** Held while this process is the one launching the engine. */
export interface LaunchLock {
  release(): void;
}

/**
 * Take the cross-process launch lock in `dataDir`, or return `undefined` when another
 * process holds a fresh one. Directory-creation or filesystem failures return a no-op
 * lock: launching without a lock still beats not launching.
 */
export function tryAcquireLaunchLock(
  dataDir: string,
  now: () => number = Date.now,
): LaunchLock | undefined {
  const lockPath = path.join(dataDir, LAUNCH_LOCK_FILE);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    return { release: () => undefined };
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return {
        release: () => {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            /* already gone */
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return { release: () => undefined };
      }
      let stale = false;
      try {
        stale = now() - fs.statSync(lockPath).mtimeMs > LAUNCH_LOCK_STALE_MS;
      } catch {
        stale = true; // vanished between open and stat: try again
      }
      if (!stale) {
        return undefined;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* another process replaced it */
      }
    }
  }
  return undefined;
}
