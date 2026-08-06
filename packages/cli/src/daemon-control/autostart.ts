import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { promisify } from "node:util";
import {
  autostartIdentifier,
  autostartMechanism,
  launchAgentPlist,
  supervisionFor,
  systemdUnit,
  windowsTaskXml,
  type AutostartArtifactSpec,
  type AutostartMechanism,
  type AutostartSupervision,
} from "./autostart-artifacts.js";
import { resolveEngineCommand, type ResolveEngineOptions } from "./engine.js";
import { DaemonControlError } from "./errors.js";
import { stateDir as defaultStateDir } from "./paths.js";
import { DEFAULT_DAEMON_PORT } from "./probe.js";

/**
 * OS-login auto-start (bundled-daemon design §11), the deferred follow-up to D9.
 *
 * Three rules shape everything here:
 *
 * 1. **The OS is the only source of truth.** Nothing is remembered locally about whether auto-start
 *    is on; every report re-reads the mechanism (`schtasks /Query`, the plist on disk,
 *    `systemctl --user is-enabled`). That is what makes it impossible to claim "enabled" after
 *    someone deleted the entry by hand — the case a local bookkeeping file would get wrong.
 * 2. **The command comes from {@link resolveEngineCommand} and nowhere else** (§4.3). A registration
 *    needs a *stable absolute path*, which a version-manager shim is not: if the resolved Node later
 *    moves, the entry keeps pointing at the old path and the daemon stops starting at logon.
 *    {@link autostartState} checks the recorded executable against the filesystem and warns with the
 *    remedy (`cadre daemon enable` again) rather than leaving it silent — the mitigation §4.1 point 2
 *    assumed would never be needed while §11 stayed deferred.
 * 3. **Nothing may require elevation.** A per-user Scheduled Task, `~/Library/LaunchAgents` and
 *    `systemctl --user` are all user-scoped by construction; `loginctl enable-linger` for one's own
 *    account is permitted by polkit for an active session. If any of them ever demands
 *    administrator rights, that is a design bug and this code reports the failure rather than
 *    escalating: there is no `runas`, no `sudo`, no elevated shell anywhere in this file.
 */
export interface AutostartExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Every process spawn and filesystem write the registration needs, in one injectable seam — so the
 * tests exercise the real argv and the real artefact bytes without touching the machine they run on.
 */
export interface AutostartHost {
  platform: NodeJS.Platform;
  home: string;
  /** The login name `loginctl` needs. */
  user: string;
  /** `DOMAIN\user` / `HOST\user` for the Windows task principal. */
  windowsUser: string;
  /** The GUI domain launchd bootstraps into. */
  uid: number;
  exec(exe: string, args: string[]): Promise<AutostartExecResult>;
  readFile(path: string): string | null;
  writeFile(path: string, content: string, encoding?: BufferEncoding): void;
  /** Absent is success: disabling something never enabled is not an error. */
  removeFile(path: string): void;
  fileExists(path: string): boolean;
  ensureDir(path: string): void;
}

const run = promisify(execFile);

async function realExec(exe: string, args: string[]): Promise<AutostartExecResult> {
  try {
    const { stdout, stderr } = await run(exe, args, { timeout: 20_000, windowsHide: true, encoding: "utf8" });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failure = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "",
    };
  }
}

export function defaultAutostartHost(): AutostartHost {
  const info = userInfo();
  const domain = process.env.USERDOMAIN ?? process.env.COMPUTERNAME ?? "";
  return {
    platform: process.platform,
    home: homedir(),
    user: info.username,
    windowsUser: domain.length > 0 ? `${domain}\\${info.username}` : info.username,
    uid: typeof info.uid === "number" && info.uid >= 0 ? info.uid : 0,
    exec: realExec,
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    writeFile: (path, content, encoding = "utf8") => writeFileSync(path, content, encoding),
    removeFile: (path) => rmSync(path, { force: true }),
    fileExists: (path) => existsSync(path),
    ensureDir: (path) => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    },
  };
}

/**
 * The `CADRE_STARTED_BY` label for a daemon the OS started at logon.
 *
 * `cli` is wrong (no CLI ran) and `foreground` is wrong (no terminal, and the copy for it tells the
 * user to "stop it there"), so a fourth label is warranted. Its `canStop` meaning is the same as
 * `foreground`'s and for a better reason: a supervised daemon **cannot** usefully be stopped by a
 * client, because launchd or systemd restarts it within seconds. The correct action is
 * `cadre daemon disable`, and an app offering Stop for a login daemon would be offering a button
 * that does nothing.
 *
 * **Known gap, deliberately not worked around.** `DaemonInfoResult.startedBy` is a closed enum in
 * `@cadre/protocol` (`["app","cli","foreground"]`) with a test that rejects anything else, and this
 * change does not own that package. So a daemon launched with `CADRE_STARTED_BY=login` today falls
 * through `resolveStartedBy`'s unknown-value branch and reports **`foreground`** on the wire — which
 * yields exactly the `canStop: false` this label wants, with copy that names a terminal it did not
 * come from. Widening the enum (one line in `packages/protocol/src/events.ts` plus
 * `STARTED_BY_VALUES` in `packages/cli/src/daemon.ts`) is the follow-up; the artefacts already carry
 * the right value, so nothing generated here has to change when it lands.
 */
export const LOGIN_STARTED_BY = "login";

/**
 * How long the Windows login task's starter waits for the daemon to answer before exiting. Short,
 * because its console window is visible for exactly that long; long enough that a start which dies
 * outright is still reported as a non-zero exit for Task Scheduler to retry.
 */
export const LOGIN_START_WAIT_MS = 3_000;

export interface AutostartState {
  /** Read back from the mechanism on every call, never remembered. */
  enabled: boolean;
  mechanism: AutostartMechanism;
  identifier: string;
  /** What the OS promises about restarts. Not equal across platforms — see §7.8. */
  supervision: AutostartSupervision;
  /**
   * The file the registration is defined by. On macOS and Linux that file **is** the registration;
   * on Windows the registration lives in the Task Scheduler store and this is the XML it was created
   * from, kept for inspection.
   */
  artifact?: string;
  /** The command the mechanism has recorded, parsed back out of it. */
  registered?: { exe: string; args: string[] };
  /** launchd/systemd: whether the entry is loaded *now*, as opposed to registered for next logon. */
  active?: boolean;
  /** systemd only. Without lingering the unit dies with the last session (§11). */
  linger?: boolean;
  warnings: string[];
}

export interface AutostartOptions extends Pick<ResolveEngineOptions, "validate" | "wellKnown"> {
  stateDir?: string;
  port?: number;
  mirror?: boolean;
  /** Overrides the platform default. Exists so a real end-to-end check can use a throwaway name. */
  identifier?: string;
  host?: AutostartHost;
  env?: NodeJS.ProcessEnv;
}

interface Resolved {
  host: AutostartHost;
  mechanism: AutostartMechanism;
  identifier: string;
  stateDir: string;
  port: number;
  artifact: string;
}

/** `node:path` follows the *host's* separator, and these artefacts are per-target-platform. */
function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  const sep = platform === "win32" ? "\\" : "/";
  return parts.join(sep);
}

export function autostartArtifactPath(input: {
  platform: NodeJS.Platform;
  stateDir: string;
  home: string;
  identifier?: string;
}): string {
  const identifier = input.identifier ?? autostartIdentifier(input.platform);
  if (input.platform === "win32") {
    // Named after the task, so a throwaway self-test registration cannot overwrite the real one.
    const leaf = `${identifier.split("\\").pop() ?? identifier}.xml`;
    return joinFor("win32", input.stateDir, "autostart", leaf);
  }
  if (input.platform === "darwin") {
    return joinFor("darwin", input.home, "Library", "LaunchAgents", `${identifier}.plist`);
  }
  return joinFor("linux", input.home, ".config", "systemd", "user", `${identifier}.service`);
}

function resolve(options: AutostartOptions): Resolved {
  const host = options.host ?? defaultAutostartHost();
  const mechanism = autostartMechanism(host.platform);
  const identifier = options.identifier ?? autostartIdentifier(host.platform);
  const stateDir = options.stateDir ?? defaultStateDir();
  return {
    host,
    mechanism,
    identifier,
    stateDir,
    port: options.port ?? DEFAULT_DAEMON_PORT,
    artifact: autostartArtifactPath({ platform: host.platform, stateDir, home: host.home, identifier }),
  };
}

function unsupported(mechanism: AutostartMechanism): DaemonControlError {
  return new DaemonControlError(
    "autostart-unsupported",
    `login auto-start is not implemented for ${process.platform} (${mechanism})`,
    "Start the daemon from a terminal (`cadre daemon start`) or from the app.",
  );
}

function failed(what: string, result: AutostartExecResult): DaemonControlError {
  const detail = (result.stderr.trim().length > 0 ? result.stderr : result.stdout).trim();
  return new DaemonControlError(
    "autostart-failed",
    `${what} failed (exit ${result.code})${detail.length === 0 ? "" : `: ${detail}`}`,
    // Elevation is a design bug, not a fallback: everything here is user-scoped on purpose (§11).
    "Login auto-start is per-user and needs no administrator rights; if this says access is denied, report it.",
  );
}

/**
 * The artefact spec, built from the one engine seam. `--state-dir` is on argv as well as in the
 * environment because Task Scheduler's schema has **no** environment element at any version, so
 * argv is the only channel that reaches all three mechanisms.
 */
function specFor(resolved: Resolved, options: AutostartOptions): AutostartArtifactSpec {
  const windows = resolved.mechanism === "schtasks";
  const command = resolveEngineCommand(windows ? "daemon-start" : "up", {
    stateDir: resolved.stateDir,
    port: resolved.port,
    stateDirArg: true,
    // Windows only, and short on purpose: the starter's console window is visible while it waits, so
    // it gives the daemon a few seconds to answer and then leaves it booting. A start that *dies* in
    // that window still exits non-zero, which is what makes the task's retry worth having.
    ...(windows ? { waitMs: LOGIN_START_WAIT_MS } : {}),
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.validate === undefined ? {} : { validate: options.validate }),
    ...(options.wellKnown === undefined ? {} : { wellKnown: options.wellKnown }),
  });
  return {
    identifier: resolved.identifier,
    command: {
      exe: command.exe,
      args: command.args,
      // Windows gets none of these: Task Scheduler has no environment element, which is why the
      // state dir travels on argv. The origin label is the one thing Windows cannot carry — its
      // login daemon is labelled by the starter (`cli`), where macOS and Linux carry `login`
      // (narrowed to `foreground` today). See LOGIN_STARTED_BY; `canStop` is false either way.
      env: windows ? {} : { ...command.env, CADRE_STARTED_BY: LOGIN_STARTED_BY },
    },
    workingDir: resolved.stateDir,
    logDir: joinFor(resolved.host.platform, resolved.stateDir, "logs"),
    windowsUser: resolved.host.windowsUser,
  };
}

function unxml(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * Split a Windows `<Arguments>` string the way `CommandLineToArgvW` would, for the common cases.
 * Backslash-escaped quotes inside an argument are not modelled; nothing we generate produces them,
 * and a mis-split here can only degrade a *report*, never a registration.
 */
export function parseWindowsArgs(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) {
        out.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) out.push(current);
  return out;
}

/**
 * Reverse {@link quoteSystemdArg}: unquote, undo the C-escapes inside a quoted word, and collapse
 * the doubled `%` that systemd would otherwise read as a specifier.
 */
export function parseSystemdExec(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length && (line[i + 1] === "\\" || line[i + 1] === '"')) {
      current += line[i + 1];
      i += 1;
      started = true;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (ch === "%" && line[i + 1] === "%") {
      current += "%";
      i += 1;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) {
        out.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) out.push(current);
  return out;
}

function directoryOf(platform: NodeJS.Platform, path: string): string {
  const sep = platform === "win32" ? "\\" : "/";
  const cut = path.lastIndexOf(sep);
  return cut <= 0 ? path : path.slice(0, cut);
}

function movedExeWarnings(host: AutostartHost, registered: { exe: string; args: string[] } | undefined): string[] {
  if (registered === undefined) return [];
  const warnings: string[] = [];
  if (!host.fileExists(registered.exe)) {
    warnings.push(
      `the registered runtime ${registered.exe} no longer exists — a version manager may have repointed it; run \`cadre daemon enable\` again to re-record it`,
    );
  }
  const entry = registered.args[0];
  if (entry !== undefined && entry.length > 0 && !entry.startsWith("-") && !host.fileExists(entry)) {
    warnings.push(
      `the registered engine ${entry} no longer exists — run \`cadre daemon enable\` again after reinstalling or rebuilding`,
    );
  }
  return warnings;
}

// ---------------------------------------------------------------------------- Windows: schtasks

async function queryWindowsTask(resolved: Resolved): Promise<AutostartState> {
  const { host, identifier } = resolved;
  const base: AutostartState = {
    enabled: false,
    mechanism: "schtasks",
    identifier,
    supervision: supervisionFor("schtasks"),
    artifact: resolved.artifact,
    warnings: [],
  };
  const result = await host.exec("schtasks", ["/Query", "/TN", identifier, "/XML", "ONE"]);
  if (result.code !== 0) return base;

  // schtasks may hand back UTF-16 that a utf8 decode renders with interleaved NULs; dropping them
  // makes the read-back parseable either way, and existence never depended on it.
  const xml = result.stdout.replace(/\u0000/g, "");
  const command = /<Command>([\s\S]*?)<\/Command>/.exec(xml)?.[1];
  const args = /<Arguments>([\s\S]*?)<\/Arguments>/.exec(xml)?.[1];
  const registered = command === undefined
    ? undefined
    : { exe: unxml(command).trim(), args: parseWindowsArgs(unxml(args ?? "")) };

  const settings = /<Settings>([\s\S]*?)<\/Settings>/.exec(xml)?.[1] ?? "";
  if (/<Enabled>\s*false\s*<\/Enabled>/.test(settings)) {
    return {
      ...base,
      ...(registered === undefined ? {} : { registered }),
      warnings: [`the scheduled task ${identifier} exists but is disabled — re-enable it in Task Scheduler, or run \`cadre daemon enable\` again`],
    };
  }
  return {
    ...base,
    enabled: true,
    ...(registered === undefined ? {} : { registered }),
    warnings: movedExeWarnings(host, registered),
  };
}

async function enableWindows(resolved: Resolved, options: AutostartOptions): Promise<AutostartState> {
  const { host } = resolved;
  const xml = windowsTaskXml(specFor(resolved, options));
  host.ensureDir(directoryOf("win32", resolved.artifact));
  // UTF-16LE with a BOM: `schtasks /Create /XML` is documented to read Unicode, and a UTF-8 file
  // with non-ASCII in a path (a user profile with an accent) is where it goes wrong.
  host.writeFile(resolved.artifact, `\uFEFF${xml}`, "utf16le");
  // `/F` is the whole idempotency story: it overwrites an existing task instead of failing, so
  // enabling twice cannot produce two entries.
  const created = await host.exec("schtasks", ["/Create", "/TN", resolved.identifier, "/XML", resolved.artifact, "/F"]);
  if (created.code !== 0) throw failed(`schtasks /Create ${resolved.identifier}`, created);
  return queryWindowsTask(resolved);
}

async function disableWindows(resolved: Resolved): Promise<AutostartState> {
  const before = await queryWindowsTask(resolved);
  if (before.enabled || before.warnings.length > 0) {
    const deleted = await resolved.host.exec("schtasks", ["/Delete", "/TN", resolved.identifier, "/F"]);
    // A task that vanished between the query and the delete is still the outcome we wanted.
    if (deleted.code !== 0 && (await queryWindowsTask(resolved)).enabled) {
      throw failed(`schtasks /Delete ${resolved.identifier}`, deleted);
    }
  }
  resolved.host.removeFile(resolved.artifact);
  return { ...(await queryWindowsTask(resolved)), warnings: [] };
}

// ---------------------------------------------------------------------------- macOS: launchd

async function queryLaunchAgent(resolved: Resolved): Promise<AutostartState> {
  const { host, identifier } = resolved;
  const plist = host.readFile(resolved.artifact);
  const state: AutostartState = {
    enabled: plist !== null,
    mechanism: "launchd",
    identifier,
    supervision: supervisionFor("launchd"),
    artifact: resolved.artifact,
    warnings: [],
  };
  if (plist === null) return state;

  const exe = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  const words = [...exe.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => unxml(match[1]));
  const registered = words.length === 0 ? undefined : { exe: words[0], args: words.slice(1) };
  const printed = await host.exec("launchctl", ["print", `gui/${host.uid}/${identifier}`]);
  return {
    ...state,
    ...(registered === undefined ? {} : { registered }),
    active: printed.code === 0,
    warnings: movedExeWarnings(host, registered),
  };
}

async function enableLaunchAgent(resolved: Resolved, options: AutostartOptions): Promise<AutostartState> {
  const { host } = resolved;
  host.ensureDir(directoryOf("darwin", resolved.artifact));
  host.ensureDir(joinFor("darwin", resolved.stateDir, "logs"));
  host.writeFile(resolved.artifact, launchAgentPlist(specFor(resolved, options)));
  // bootout first: bootstrapping a label that is already loaded fails, and re-enabling after an
  // upgrade must replace the loaded agent rather than error. A bootout of nothing is a no-op.
  await host.exec("launchctl", ["bootout", `gui/${host.uid}/${resolved.identifier}`]);
  const bootstrapped = await host.exec("launchctl", ["bootstrap", `gui/${host.uid}`, resolved.artifact]);
  const state = await queryLaunchAgent(resolved);
  if (bootstrapped.code !== 0) {
    // The plist is in place, so the agent loads at the next login even if loading it now failed.
    return {
      ...state,
      warnings: [
        ...state.warnings,
        `the agent is registered for the next login but could not be loaded now (${(bootstrapped.stderr || bootstrapped.stdout).trim()}) — \`launchctl bootstrap gui/${host.uid} ${resolved.artifact}\` reports why`,
      ],
    };
  }
  return state;
}

async function disableLaunchAgent(resolved: Resolved): Promise<AutostartState> {
  await resolved.host.exec("launchctl", ["bootout", `gui/${resolved.host.uid}/${resolved.identifier}`]);
  resolved.host.removeFile(resolved.artifact);
  return { ...(await queryLaunchAgent(resolved)), warnings: [] };
}

// ---------------------------------------------------------------------------- Linux: systemd --user

function unitName(identifier: string): string {
  return identifier.endsWith(".service") ? identifier : `${identifier}.service`;
}

async function lingerEnabled(host: AutostartHost): Promise<boolean> {
  const shown = await host.exec("loginctl", ["show-user", host.user, "--property=Linger"]);
  return shown.code === 0 && /Linger=yes/i.test(shown.stdout);
}

const LINGER_WARNING = (user: string): string =>
  `user lingering is off, so systemd stops the unit when your last login session ends and nothing runs it at boot — run \`loginctl enable-linger ${user}\``;

async function querySystemdUnit(resolved: Resolved): Promise<AutostartState> {
  const { host, identifier } = resolved;
  const unit = unitName(identifier);
  const contents = host.readFile(resolved.artifact);
  const state: AutostartState = {
    enabled: false,
    mechanism: "systemd",
    identifier,
    supervision: supervisionFor("systemd"),
    artifact: resolved.artifact,
    warnings: [],
  };
  // Both halves are required: a unit file with no `default.target.wants` link never starts, and a
  // dangling link with no unit file cannot start either. Either one alone is not "enabled".
  const isEnabled = await host.exec("systemctl", ["--user", "is-enabled", unit]);
  if (contents === null || isEnabled.code !== 0) return state;

  const exec = /^ExecStart=(.*)$/m.exec(contents)?.[1] ?? "";
  const words = parseSystemdExec(exec);
  const registered = words.length === 0 ? undefined : { exe: words[0], args: words.slice(1) };
  const linger = await lingerEnabled(host);
  return {
    ...state,
    enabled: true,
    ...(registered === undefined ? {} : { registered }),
    active: true,
    linger,
    warnings: [...(linger ? [] : [LINGER_WARNING(host.user)]), ...movedExeWarnings(host, registered)],
  };
}

async function enableSystemdUnit(resolved: Resolved, options: AutostartOptions): Promise<AutostartState> {
  const { host } = resolved;
  host.ensureDir(directoryOf("linux", resolved.artifact));
  host.writeFile(resolved.artifact, systemdUnit(specFor(resolved, options)));
  const reloaded = await host.exec("systemctl", ["--user", "daemon-reload"]);
  if (reloaded.code !== 0) throw failed("systemctl --user daemon-reload", reloaded);
  // `enable` is idempotent in systemd itself: the symlink is rewritten, not duplicated.
  const enabled = await host.exec("systemctl", ["--user", "enable", unitName(resolved.identifier)]);
  if (enabled.code !== 0) throw failed(`systemctl --user enable ${unitName(resolved.identifier)}`, enabled);
  // Without this the unit is torn down with the last session, which is exactly the failure §11 is
  // meant to fix — so it is attempted every time, and its failure is a loud warning, not silence.
  // Self-lingering needs no root (polkit's set-self-linger); a failure here is usually a headless
  // session with no active seat.
  if (!(await lingerEnabled(host))) await host.exec("loginctl", ["enable-linger", host.user]);
  return querySystemdUnit(resolved);
}

async function disableSystemdUnit(resolved: Resolved): Promise<AutostartState> {
  const { host } = resolved;
  await host.exec("systemctl", ["--user", "disable", unitName(resolved.identifier)]);
  host.removeFile(resolved.artifact);
  await host.exec("systemctl", ["--user", "daemon-reload"]);
  // Lingering is deliberately left alone: it is a property of the user account, and other user
  // units may depend on it. Turning it off here would break them.
  return { ...(await querySystemdUnit(resolved)), warnings: [] };
}

// ---------------------------------------------------------------------------- the three verbs

/** Read-only. Safe to call on every `status`, and never claims more than the mechanism reports. */
export async function autostartState(options: AutostartOptions = {}): Promise<AutostartState> {
  const resolved = resolve(options);
  if (resolved.mechanism === "schtasks") return queryWindowsTask(resolved);
  if (resolved.mechanism === "launchd") return queryLaunchAgent(resolved);
  if (resolved.mechanism === "systemd") return querySystemdUnit(resolved);
  return {
    enabled: false,
    mechanism: "unsupported",
    identifier: resolved.identifier,
    supervision: "none",
    warnings: [`login auto-start is not implemented for ${resolved.host.platform}`],
  };
}

export async function enableAutostart(options: AutostartOptions = {}): Promise<AutostartState> {
  const resolved = resolve(options);
  if (resolved.mechanism === "schtasks") return enableWindows(resolved, options);
  if (resolved.mechanism === "launchd") return enableLaunchAgent(resolved, options);
  if (resolved.mechanism === "systemd") return enableSystemdUnit(resolved, options);
  throw unsupported(resolved.mechanism);
}

/** Disabling something that was never enabled succeeds, quietly, on every platform. */
export async function disableAutostart(options: AutostartOptions = {}): Promise<AutostartState> {
  const resolved = resolve(options);
  if (resolved.mechanism === "schtasks") return disableWindows(resolved);
  if (resolved.mechanism === "launchd") return disableLaunchAgent(resolved);
  if (resolved.mechanism === "systemd") return disableSystemdUnit(resolved);
  return autostartState(options);
}
