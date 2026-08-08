import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

/**
 * Finding a program on `PATH` the way the OS would, without shelling out to `where`/`which`.
 *
 * Every input the search depends on is injected, so a Windows `PATHEXT` walk can be asserted from a
 * Linux CI box and vice versa, with no filesystem and no subprocess involved.
 */
export interface PathSearchDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** True when `path` names an existing file this process could execute. */
  isExecutable: (path: string) => boolean;
}

/** `cmd.exe`'s built-in value, used when `PATHEXT` is unset. */
export const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/** Normalized, de-duplicated `PATHEXT` entries — leading dot added, order preserved. */
export function pathExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT ?? env.PathExt ?? env.pathext ?? DEFAULT_PATHEXT;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw.split(";")) {
    const ext = entry.trim();
    if (ext.length === 0) continue;
    const normalized = ext.startsWith(".") ? ext : `.${ext}`;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out.length === 0 ? [""] : out;
}

/**
 * The extensions `CreateProcess` cannot run, so neither can `child_process.spawn` without
 * `shell: true` — measured: `spawnSync("x.cmd")` fails `EINVAL` on Node ≥ 18.20 (the CVE-2024-27980
 * fix). An npm global install puts exactly such a shim on `PATH`, so a caller that must hand the
 * path to something which spawns it directly has to be able to exclude them.
 */
export const BATCH_SHIM_EXTENSIONS = [".cmd", ".bat"];

export interface PathSearchOptions {
  /** Extensions to treat as absent, matched case-insensitively. */
  exclude?: string[];
}

/** The names to try in each directory: `claude` on POSIX, `claude.exe`/`claude.cmd`/… on Windows. */
function candidateNames(name: string, deps: PathSearchDeps, options: PathSearchOptions): string[] {
  const excluded = (options.exclude ?? []).map((ext) => ext.toLowerCase());
  const lower = name.toLowerCase();
  if (deps.platform !== "win32") {
    return excluded.some((ext) => lower.endsWith(ext)) ? [] : [name];
  }
  const extensions = pathExtensions(deps.env);
  // A name that already carries one of the extensions is used verbatim, exactly as `cmd.exe` does —
  // `claude.exe` must not become `claude.exe.com`.
  if (extensions.some((ext) => lower.endsWith(ext.toLowerCase()))) {
    return excluded.some((ext) => lower.endsWith(ext)) ? [] : [name];
  }
  return extensions
    .filter((ext) => !excluded.includes(ext.toLowerCase()))
    // Lower-cased because `PATHEXT` is conventionally upper-case while the files on disk are not,
    // and the resolved path ends up in log lines and error messages. Windows matches either way.
    .map((ext) => `${name}${ext.toLowerCase()}`);
}

/**
 * The first executable named `name` on `PATH`, or `null`.
 *
 * Directory-major, extension-minor: an earlier `PATH` entry wins outright, and within one directory
 * `PATHEXT` decides — so a real `claude.exe` beats a `claude.cmd` shim sitting beside it.
 *
 * Two deliberate departures from what a shell would do, both because this locates an *installed
 * program* rather than resolving a command someone typed:
 *
 * - **the current directory is never searched**, unlike `cmd.exe` and `where`. Executing whatever
 *   happens to sit in a session's working directory is the classic path-hijack, and Windows itself
 *   moved away from it (`NoDefaultCurrentDirectoryInExePath`).
 * - **relative `PATH` entries are skipped.** The result is handed to a spawn with a *different*
 *   `cwd`, so a relative hit would name a different file there — or no file at all.
 */
export function findExecutableOnPath(
  name: string,
  deps: PathSearchDeps,
  options: PathSearchOptions = {},
): string | null {
  const windows = deps.platform === "win32";
  const path = windows ? win32 : posix;
  const raw = deps.env.PATH ?? deps.env.Path ?? deps.env.path ?? "";
  const names = candidateNames(name, deps, options);
  if (names.length === 0) return null;
  const seen = new Set<string>();
  for (const entry of raw.split(windows ? ";" : ":")) {
    // Windows lets a `PATH` entry be quoted; the quotes are not part of the directory name.
    const dir = entry.trim().replace(/^"|"$/g, "");
    if (dir.length === 0 || !path.isAbsolute(dir)) continue;
    for (const candidate of names) {
      const full = path.join(dir, candidate);
      const key = windows ? full.toLowerCase() : full;
      if (seen.has(key)) continue;
      seen.add(key);
      if (deps.isExecutable(full)) return full;
    }
  }
  return null;
}

/**
 * The real-filesystem {@link PathSearchDeps.isExecutable}. On POSIX the execute bit is asked about
 * for *this* process (`X_OK`) rather than inferred from the mode, because ownership decides it; on
 * Windows the extension already did.
 */
export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** {@link PathSearchDeps} for the process we are actually running in. */
export function defaultPathSearchDeps(): PathSearchDeps {
  return { platform: process.platform, env: process.env, isExecutable: isExecutableFile };
}
