import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultConfigDir } from "../pair.js";

/**
 * The one state root, `CADRE_CONFIG_DIR ?? ~/.cadre` (bundled-daemon design §7.1). There is no
 * separate `CADRE_HOME` and no registry directory: bindings, the lock, the logs and the one-shot
 * error record all live under the directory the CLI already uses.
 */
export function stateDir(): string {
  return defaultConfigDir();
}

/** `0700`, so a state dir created by the daemon is not world-readable on Unix. */
export function ensureStateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function logDir(dir: string): string {
  return join(dir, "logs");
}

export function logPath(dir: string): string {
  return join(logDir(dir), "daemon.log");
}

export function lockPath(dir: string): string {
  return join(dir, "daemon.lock");
}

export function errorPath(dir: string): string {
  return join(dir, "daemon.error.json");
}

/** The last validated Node path + version (§4.2 step 2). Not `0600`: it holds no secret, and a
 *  contributor reading it while diagnosing a version-manager surprise is the point. */
export function runtimePath(dir: string): string {
  return join(dir, "runtime.json");
}
