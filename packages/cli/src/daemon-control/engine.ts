import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DaemonStartError, hintFor } from "./errors.js";
import { ensureStateDir, runtimePath, stateDir as defaultStateDir } from "./paths.js";

/**
 * Runtime acquisition and **the one seam every engine spawn goes through** (bundled-daemon design
 * §4). D7: require system Node ≥ 22 and spawn it; keep the compiled-binary escape hatch behind
 * {@link resolveEngineCommand} alone.
 *
 * **No other code in the repo may name `node` or the engine path.** That is the whole point of this
 * file: a compiled sidecar (spec #3) changes `resolveEngineCommand` and nothing else, and a Rust
 * in-process engine deletes its callers outright.
 */
export const MIN_NODE_MAJOR = 22;

/** §4.2: each candidate is asked for its version with a 3 s ceiling, because a version-manager shim
 *  that hangs must not hang the app. */
export const NODE_VERSION_TIMEOUT_MS = 3_000;

export const RUNTIME_SCHEMA = 1;

export type NodeSource = "CADRE_NODE" | "runtime.json" | "PATH" | "well-known";

export interface NodeVersion {
  version: string;
  major: number;
}

export interface ResolvedNode extends NodeVersion {
  path: string;
  source: NodeSource;
}

const RuntimeRecordSchema = z.object({
  schema: z.literal(RUNTIME_SCHEMA),
  path: z.string().min(1),
  version: z.string().min(1),
  validatedAt: z.string().min(1),
});
export type RuntimeRecord = z.infer<typeof RuntimeRecordSchema>;

export function readRuntimeRecord(dir: string): RuntimeRecord | null {
  try {
    return RuntimeRecordSchema.parse(JSON.parse(readFileSync(runtimePath(dir), "utf8")));
  } catch {
    // Absent, unparseable, or a schema from a future version: all "no recorded runtime".
    return null;
  }
}

function writeRuntimeRecord(dir: string, resolved: ResolvedNode): void {
  const record: RuntimeRecord = {
    schema: RUNTIME_SCHEMA,
    path: resolved.path,
    version: resolved.version,
    validatedAt: new Date().toISOString(),
  };
  try {
    ensureStateDir(dir);
    writeFileSync(runtimePath(dir), `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    // A cache that cannot be written is a missed optimisation, never a start failure.
  }
}

/**
 * Run `<candidate> --version` and parse it. `null` means "not a usable Node": missing, not
 * executable, hung past {@link NODE_VERSION_TIMEOUT_MS}, or output we cannot read.
 */
export function validateNode(path: string): NodeVersion | null {
  // We are running on this exact binary, so its version is already known and spawning it to ask
  // would be both wasteful and *less* reliable: a loaded machine can push a subprocess past the 3 s
  // ceiling and turn a perfectly good runtime into a spurious `node-missing`.
  if (path === process.execPath) {
    return { version: process.version, major: Number(process.versions.node.split(".")[0]) };
  }
  const result = spawnSync(path, ["--version"], {
    timeout: NODE_VERSION_TIMEOUT_MS,
    encoding: "utf8",
    windowsHide: true,
    // A shell would let a candidate path with a space or a metacharacter mean something else.
    shell: false,
  });
  if (result.error || result.status !== 0) return null;
  const parsed = /^v(\d+)\.(\d+)\.(\d+)/.exec((result.stdout ?? "").trim());
  if (!parsed) return null;
  return { version: parsed[0], major: Number(parsed[1]) };
}

export interface ResolveNodeOptions {
  /** Where `runtime.json` lives. Defaults to the one state root (§7.1). */
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seam: how a candidate's version is read. Defaults to {@link validateNode}. */
  validate?: (path: string) => NodeVersion | null;
  /** Test seam: replaces the platform well-known list (§4.2 step 4). */
  wellKnown?: string[];
  /** Skip the `runtime.json` write — used when only reporting, never when about to spawn. */
  persist?: boolean;
}

interface Candidate {
  path: string;
  source: NodeSource;
}

function pathCandidates(env: NodeJS.ProcessEnv): Candidate[] {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  const raw = env.PATH ?? env.Path ?? "";
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const entry of raw.split(delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, "");
    if (dir.length === 0) continue;
    const candidate = join(dir, exe);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    // Only `node.exe` on Windows: `CreateProcess` cannot execute a `.cmd` shim (§5), so a `.cmd`
    // on PATH is not a candidate even though a shell would happily run it.
    if (isFile(candidate)) out.push({ path: candidate, source: "PATH" });
  }
  return out;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** One level of `*` expansion, newest-looking first — enough for every layout in §4.2 step 4. */
function expand(dir: string, tail: string[]): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map((entry) => join(dir, entry, ...tail));
}

/** `nvs` nests one level deeper than the rest (`nvs\node\<version>\<arch>\node.exe`). */
function expand2(dir: string, tail: string[]): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .flatMap((entry) => expand(join(dir, entry), tail));
}

/** §4.2 step 4. Deliberately data, not logic: a new version manager is one line. */
export function wellKnownNodePaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  if (process.platform === "win32") {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES;
    const localAppData = env.LOCALAPPDATA;
    return [
      ...(programFiles ? [join(programFiles, "nodejs", "node.exe")] : []),
      ...(localAppData ? expand2(join(localAppData, "nvs", "node"), ["node.exe"]) : []),
      ...(localAppData ? expand(join(localAppData, "Volta", "tools", "image", "node"), ["node.exe"]) : []),
    ];
  }
  if (process.platform === "darwin") {
    return [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      join(home, ".volta", "bin", "node"),
      ...expand(join(home, ".nvm", "versions", "node"), ["bin", "node"]),
    ];
  }
  return [
    "/usr/bin/node",
    "/usr/local/bin/node",
    join(home, ".volta", "bin", "node"),
    ...expand(join(home, ".nvm", "versions", "node"), ["bin", "node"]),
    ...expand(join(home, ".local", "share", "fnm", "node-versions"), ["installation", "bin", "node"]),
  ];
}

/**
 * The one hint worth more than the generic one: we are running on a Node the search missed, so name
 * it. `undefined` when this interpreter would not have satisfied the gate anyway, or when it was
 * already tried — in both cases the generic hint is the honest answer.
 */
function selfHint(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CADRE_NODE !== undefined) return undefined;
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) return undefined;
  return `This process is running Node ${process.version} at ${process.execPath}, which the search did not find. Set CADRE_NODE="${process.execPath}" or put it on PATH.`;
}

function tooOld(path: string, found: NodeVersion): DaemonStartError {
  return new DaemonStartError(
    "node-too-old",
    `found Node ${found.version} at ${path} — CADRE needs ${MIN_NODE_MAJOR} or newer`,
  );
}

/**
 * §4.2: `CADRE_NODE` → `runtime.json` (re-validated) → `node` on `PATH` → platform well-known
 * locations. First hit wins; the gate is major ≥ {@link MIN_NODE_MAJOR}; there is no silent
 * fallback to an unsupported runtime.
 *
 * `CADRE_NODE` is the one candidate whose failure is fatal rather than skipped: it is an explicit
 * instruction, and quietly ignoring it would make the override untrustworthy. A stale or downgraded
 * `runtime.json`, by contrast, is a *cache* — it is discarded and resolution continues, which is the
 * nvm-shim case (§16 risk 9).
 */
export function resolveNode(options: ResolveNodeOptions = {}): ResolvedNode {
  const env = options.env ?? process.env;
  const dir = options.stateDir ?? defaultStateDir();
  const validate = options.validate ?? validateNode;

  const override = env.CADRE_NODE;
  if (override !== undefined && override.length > 0) {
    if (!isAbsolute(override)) {
      throw new DaemonStartError("node-missing", `CADRE_NODE must be an absolute path to a node executable (got ${override})`);
    }
    const found = validate(override);
    if (found === null) {
      throw new DaemonStartError("node-missing", `CADRE_NODE points at ${override}, which did not answer \`--version\``);
    }
    if (found.major < MIN_NODE_MAJOR) throw tooOld(override, found);
    const resolved: ResolvedNode = { ...found, path: override, source: "CADRE_NODE" };
    if (options.persist !== false) writeRuntimeRecord(dir, resolved);
    return resolved;
  }

  const recorded = readRuntimeRecord(dir);
  const candidates: Candidate[] = [
    ...(recorded === null ? [] : [{ path: recorded.path, source: "runtime.json" as const }]),
    ...pathCandidates(env),
    ...(options.wellKnown ?? wellKnownNodePaths(env)).map((path) => ({ path, source: "well-known" as const })),
  ];

  const tried: { path: string; version?: string }[] = [];
  let best: { path: string; found: NodeVersion } | undefined;
  for (const candidate of candidates) {
    const found = validate(candidate.path);
    tried.push({ path: candidate.path, ...(found === null ? {} : { version: found.version }) });
    if (found === null) continue;
    if (found.major < MIN_NODE_MAJOR) {
      // Remembered only so the failure can name a real path and version rather than "not found".
      best ??= { path: candidate.path, found };
      continue;
    }
    const resolved: ResolvedNode = { ...found, path: candidate.path, source: candidate.source };
    if (options.persist !== false) writeRuntimeRecord(dir, resolved);
    return resolved;
  }

  if (best !== undefined) throw tooOld(best.path, best.found);
  const list = tried.length === 0 ? "(no candidates)" : tried.map((entry) => entry.path).join(", ");
  throw new DaemonStartError(
    "node-missing",
    `no Node ${MIN_NODE_MAJOR}+ executable found. Tried: ${list}`,
    // `process.execPath` is deliberately *not* a candidate: the desktop app resolves Node in Rust
    // before this code runs, so a fifth source would not fix the case that matters, while making
    // this failure unreachable from any Node process — including the tests that assert it. But when
    // we are demonstrably executing a supported Node that the search could not find, saying so turns
    // a dead end into one copyable command.
    selfHint(env) ?? hintFor("node-missing"),
  );
}

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The engine script this process would spawn (§13.1).
 *
 * Self-derived rather than configured: in the packaged app this module *is* part of the engine
 * bundle, so "the file beside me" is the right answer in both the built (`dist/bin.js`) and bundled
 * (`dist-engine/cadre.js`) layouts. `CADRE_ENGINE` overrides it for tests and for a host that knows
 * better. Running from a source checkout, the answer is the dev path `<pkg>/dist/bin.js`, and its
 * absence is `engine-missing` naming `pnpm -r build` rather than a spawn that fails obscurely.
 */
export function resolveEngineEntry(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CADRE_ENGINE;
  if (override !== undefined && override.length > 0) {
    if (isFile(override)) return override;
    throw new DaemonStartError("engine-missing", `CADRE_ENGINE points at ${override}, which does not exist`);
  }
  const devEntry = resolve(HERE, "..", "..", "dist", "bin.js");
  const candidates = [
    join(HERE, "cadre.js"),
    join(HERE, "bin.js"),
    resolve(HERE, "..", "dist", "bin.js"),
    devEntry,
  ];
  for (const candidate of candidates) if (isFile(candidate)) return candidate;
  throw new DaemonStartError(
    "engine-missing",
    `CADRE's engine files are missing (expected ${devEntry})`,
  );
}

/**
 * `up` is the foreground daemon. `daemon-start` is the short-lived attached starter that
 * detach-spawns it and exits (§7.4).
 *
 * The second mode exists for OS-login registration on Windows (§11). Task Scheduler runs an
 * interactive task's process **with a visible console window** — measured, and `<Hidden>true</Hidden>`
 * does not suppress it — so a task whose action is `up` would leave a console window in the user's
 * session that closing kills the daemon. Pointing the task at the starter instead means the visible
 * process lives a second or two and the daemon it leaves behind is windowless, which is exactly what
 * `spawnDetachedEngine`'s `detached` + `windowsHide` + `stdio: "ignore"` already guarantees.
 */
export type EngineMode = "up" | "daemon-start";

export interface EngineCommand {
  exe: string;
  args: string[];
  /** Overrides to merge over `process.env` at spawn time (§7.4), not a replacement environment. */
  env: Record<string, string>;
}

export interface ResolveEngineOptions extends Pick<ResolveNodeOptions, "validate" | "wellKnown"> {
  stateDir?: string;
  /** Omitted means "the engine's own default" (7878), so `--port` is not passed at all. */
  port?: number;
  mirror?: boolean;
  startedBy?: "app" | "cli" | "foreground" | "login";
  env?: NodeJS.ProcessEnv;
  /**
   * Also pass the state dir on **argv** (`--state-dir`), not only in the environment.
   *
   * For a detached spawn the environment is enough. For an OS-login registration it is not: Windows
   * Task Scheduler's schema has no environment element at any version, so argv is the only channel
   * that reaches all three mechanisms (§11). Off by default so the spawn path's argv is unchanged.
   */
  stateDirArg?: boolean;
  /** `daemon-start` only: how long the starter waits for the probe before exiting (`--wait`). */
  waitMs?: number;
}

/**
 * **The single function through which every engine spawn passes** (§4.3). v1 returns
 * `{ exe: <resolved node>, args: [<engine>, "up", …] }`; a compiled sidecar would return
 * `{ exe: <sidecar>, args: ["up", …] }` and nothing else in the repo would change.
 */
export function resolveEngineCommand(mode: EngineMode = "up", options: ResolveEngineOptions = {}): EngineCommand {
  const env = options.env ?? process.env;
  const dir = options.stateDir ?? defaultStateDir();
  const entry = resolveEngineEntry(env);
  const node = resolveNode({
    stateDir: dir,
    env,
    ...(options.validate ? { validate: options.validate } : {}),
    ...(options.wellKnown ? { wellKnown: options.wellKnown } : {}),
  });
  return {
    exe: node.path,
    args: [
      entry,
      ...(mode === "up" ? ["up"] : ["daemon", "start"]),
      ...(options.port === undefined ? [] : ["--port", String(options.port)]),
      ...(options.stateDirArg === true ? ["--state-dir", dir] : []),
      ...(mode === "daemon-start" && options.waitMs !== undefined ? ["--wait", String(options.waitMs)] : []),
      ...(options.mirror === false ? ["--no-mirror"] : []),
    ],
    env: {
      CADRE_CONFIG_DIR: dir,
      CADRE_STARTED_BY: options.startedBy ?? "cli",
    },
  };
}

