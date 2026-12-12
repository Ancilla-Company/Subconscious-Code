import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import * as http from "http";
import { spawn } from "child_process";
import * as vscode from "vscode";
import { RuntimeInfo } from "./types";
import {
  ENGINE_STARTUP_TIMEOUT_MS,
  engineStartArguments,
  needsShell,
  resolveEngineCommand,
  tryAcquireLaunchLock,
} from "./engineLaunch";

const RUNTIME_FILE = "runtime.json";

let output: vscode.OutputChannel | undefined;
function log(message: string): void {
  if (!output) {
    output = vscode.window.createOutputChannel("Subconscious");
  }
  output.appendLine(`[discovery] ${message}`);
}

/** Platform default data directory, optionally the dev variant. */
function baseDataDir(dev: boolean): string {
  const home = os.homedir();
  let base: string;
  if (process.platform === "win32") {
    base = path.join(process.env.APPDATA ?? home, "Subconscious");
  } else if (process.platform === "darwin") {
    base = path.join(home, "Library", "Application Support", "Subconscious");
  } else {
    base = process.env.XDG_CONFIG_HOME
      ? path.join(process.env.XDG_CONFIG_HOME, "subconscious")
      : path.join(home, ".config", "subconscious");
  }
  return dev ? `${base}-dev` : base;
}

/** The data directory used when spawning a new engine. */
export function resolveDataDir(): string {
  const cfg = vscode.workspace.getConfiguration("subconscious");
  const override = (cfg.get<string>("dataDir") || "").trim();
  if (override) {
    return override;
  }
  return baseDataDir(cfg.get<boolean>("dev") ?? false);
}

/**
 * Candidate data directories to probe for a running engine. An explicit
 * override wins; otherwise try both the configured mode and its opposite so a
 * dev daemon is still found when the extension defaults to non-dev (and vice
 * versa).
 */
function candidateDataDirs(): string[] {
  const cfg = vscode.workspace.getConfiguration("subconscious");
  const override = (cfg.get<string>("dataDir") || "").trim();
  if (override) {
    return [override];
  }
  const dev = cfg.get<boolean>("dev") ?? false;
  return dev
    ? [baseDataDir(true), baseDataDir(false)]
    : [baseDataDir(false), baseDataDir(true)];
}

function readRuntimeInfoAt(dir: string): RuntimeInfo | undefined {
  try {
    const raw = fs.readFileSync(path.join(dir, RUNTIME_FILE), "utf-8");
    const info = JSON.parse(raw) as RuntimeInfo;
    if (info && info.port && info.token) {
      return info;
    }
  } catch {
    /* missing or unreadable */
  }
  return undefined;
}

/**
 * Probe the engine's health endpoint using the Node http module (avoids any
 * dependency on a global fetch implementation in the extension host).
 */
function isReachable(info: RuntimeInfo): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: info.host || "127.0.0.1", port: info.port, path: "/api/v1/health", timeout: 1500 },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 400);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Search all candidate dirs and return the first reachable engine. */
async function findRunningEngine(): Promise<RuntimeInfo | undefined> {
  for (const dir of candidateDataDirs()) {
    const info = readRuntimeInfoAt(dir);
    if (!info) {
      log(`no ${RUNTIME_FILE} in ${dir}`);
      continue;
    }
    if (await isReachable(info)) {
      log(`connected to engine at 127.0.0.1:${info.port} (from ${dir})`);
      return info;
    }
    log(`stale ${RUNTIME_FILE} in ${dir} (port ${info.port} not responding)`);
  }
  return undefined;
}

/** Failure to start the engine process at all (as opposed to it starting slowly). */
interface SpawnFailure {
  error?: Error;
}

/**
 * Start the engine the way the desktop app does: the tray engine as a detached
 * background service (`subconscious start --detached`). Returns a handle whose `error`
 * is set if the process could not be started (e.g. the command is not installed).
 */
function spawnEngine(): SpawnFailure {
  const cfg = vscode.workspace.getConfiguration("subconscious");
  const command = resolveEngineCommand(cfg.get<string>("engineCommand"));
  const dev = cfg.get<boolean>("dev") ?? false;
  const dataDir = (cfg.get<string>("dataDir") || "").trim();
  const args = engineStartArguments({ dev, dataDir });
  log(`starting engine: ${command} ${args.join(" ")}`);
  const failure: SpawnFailure = {};
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: needsShell(command),
    });
    child.on("error", (error) => {
      failure.error = error;
      log(`could not start engine: ${error.message}`);
    });
    child.unref();
  } catch (error) {
    failure.error = error instanceof Error ? error : new Error(String(error));
    log(`could not start engine: ${failure.error.message}`);
  }
  return failure;
}

/** Poll until a reachable engine appears, a spawn failure is reported, or time runs out. */
async function waitForEngine(
  deadline: number,
  failure: SpawnFailure | undefined,
): Promise<RuntimeInfo | undefined> {
  while (Date.now() < deadline) {
    await sleep(500);
    const info = await findRunningEngine();
    if (info) {
      return info;
    }
    if (failure?.error) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Return a reachable engine's RuntimeInfo. If none is running and autoStartEngine is
 * enabled, start one (under a cross-process lock, so several IDE windows opening
 * together launch a single engine) and wait for it to come up.
 */
export async function discoverEngine(
  options: { timeoutMs?: number; autoStart?: boolean } = {},
): Promise<RuntimeInfo> {
  const timeoutMs = options.timeoutMs ?? ENGINE_STARTUP_TIMEOUT_MS;
  const existing = await findRunningEngine();
  if (existing) {
    return existing;
  }

  const cfg = vscode.workspace.getConfiguration("subconscious");
  if (options.autoStart === false || !(cfg.get<boolean>("autoStartEngine") ?? true)) {
    throw new Error("Subconscious engine is not running and auto-start is disabled.");
  }

  const deadline = Date.now() + timeoutMs;
  const lock = tryAcquireLaunchLock(resolveDataDir());
  let failure: SpawnFailure | undefined;
  try {
    if (lock) {
      failure = spawnEngine();
    } else {
      log("another window is starting the engine; waiting for it");
    }
    const info = await waitForEngine(deadline, failure);
    if (info) {
      return info;
    }
  } finally {
    lock?.release();
  }
  if (failure?.error) {
    throw new Error(
      `Could not start the Subconscious engine (${failure.error.message}). ` +
        `Install Subconscious or set "subconscious.engineCommand".`,
    );
  }
  throw new Error("Timed out waiting for the Subconscious engine to start.");
}
