// How the extension starts the engine: the same tray service the desktop app launches,
// detached, once even when several IDE windows open together.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  DEFAULT_ENGINE_COMMAND,
  ENGINE_EXE_ENVIRONMENT_VARIABLE,
  LAUNCH_LOCK_FILE,
  LAUNCH_LOCK_STALE_MS,
  engineStartArguments,
  needsShell,
  resolveEngineCommand,
  tryAcquireLaunchLock,
} from "./engineLaunch";

describe("engine launch arguments", () => {
  it("starts the tray engine detached with `start --detached`", () => {
    assert.deepStrictEqual(engineStartArguments({ dev: false }), ["start", "--detached"]);
  });

  it("puts --dev and --data-dir on the start subcommand (they are not global flags)", () => {
    assert.deepStrictEqual(engineStartArguments({ dev: true, dataDir: "D:\\data" }), [
      "start",
      "--dev",
      "--data-dir",
      "D:\\data",
      "--detached",
    ]);
  });

  it("ignores a blank data directory", () => {
    assert.deepStrictEqual(engineStartArguments({ dev: false, dataDir: "   " }), ["start", "--detached"]);
  });
});

describe("engine command resolution", () => {
  it("defaults to `subconscious`", () => {
    assert.strictEqual(resolveEngineCommand(undefined, {}), DEFAULT_ENGINE_COMMAND);
    assert.strictEqual(resolveEngineCommand("  ", {}), DEFAULT_ENGINE_COMMAND);
  });

  it("uses a configured command", () => {
    assert.strictEqual(resolveEngineCommand("C:\\bin\\sub.exe", {}), "C:\\bin\\sub.exe");
  });

  it("lets SUBCONSCIOUS_ENGINE_EXE win, like the desktop app", () => {
    assert.strictEqual(
      resolveEngineCommand("subconscious", { [ENGINE_EXE_ENVIRONMENT_VARIABLE]: "E:\\engine.exe" }),
      "E:\\engine.exe",
    );
  });

  it("needs a shell only for Windows batch scripts", () => {
    assert.strictEqual(needsShell("sub.cmd", "win32"), true);
    assert.strictEqual(needsShell("sub.exe", "win32"), false);
    assert.strictEqual(needsShell("sub.cmd", "linux"), false);
  });
});

describe("engine launch lock", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sub-launch-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lets exactly one launcher through at a time", () => {
    const first = tryAcquireLaunchLock(dir);
    assert.ok(first, "the first window gets the lock");
    assert.strictEqual(tryAcquireLaunchLock(dir), undefined, "a second window must wait instead");
    first.release();
    assert.ok(tryAcquireLaunchLock(dir), "the lock can be taken again after release");
  });

  it("creates the data directory when it does not exist yet", () => {
    const nested = path.join(dir, "not", "yet");
    const lock = tryAcquireLaunchLock(nested);
    assert.ok(lock);
    assert.ok(fs.existsSync(path.join(nested, LAUNCH_LOCK_FILE)));
    lock.release();
  });

  it("replaces a stale lock left by a crashed launcher", () => {
    const stale = tryAcquireLaunchLock(dir);
    assert.ok(stale);
    const later = () => Date.now() + LAUNCH_LOCK_STALE_MS + 1_000;
    assert.ok(tryAcquireLaunchLock(dir, later), "an old lock must not block launching forever");
  });
});
