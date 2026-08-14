import { hostname } from "node:os";
import { parseArgs } from "node:util";
import type { DaemonEventMsg, MachineInfo, SessionSummary, Vendor } from "@cadre/protocol";
import { PROTOCOL_VERSION, reservedCliFlag } from "@cadre/protocol";
import type { PeerFactory } from "@cadre/transport";
import { MultiMachineTransport, RelayTransportClient, TransportClient, relayAuthenticate, type SessionTransport } from "@cadre/transport";
import { startDaemon } from "./daemon.js";
import {
  autostartState,
  disableAutostart,
  enableAutostart,
  type AutostartState,
} from "./daemon-control/autostart.js";
import {
  DEFAULT_LOG_LINES,
  daemonStatus,
  followDaemonLogs,
  readDaemonLogs,
  restartDaemon,
  startDaemonDetached,
  stopDaemon,
  type DaemonStatus,
} from "./daemon-control/control.js";
import { clearDaemonErrorFile, writeDaemonErrorFile } from "./daemon-control/error-file.js";
import { classifyStartFailure, describeFailure, EXIT_CODE_FOR_KIND, EXIT_OK } from "./daemon-control/errors.js";
import { FileLogSink } from "./daemon-control/log-sink.js";
import { ensureStateDir } from "./daemon-control/paths.js";
import { fetchMachines, resolveSessionMachine } from "./fanout.js";
import {
  DEFAULT_INVITE_TTL_SECONDS,
  createWorkspace,
  describeAuthKeyState,
  listAuthKeys,
  listWorkspaces,
  mintAuthKey,
  parseTtlSeconds,
  revokeAuthKey,
  selectWorkspace,
  type RelaySession,
} from "./invite.js";
import { defaultConfigDir, readBindings, readUserConfig, removeBinding, runDeviceLogin, runEnrollMachine } from "./pair.js";
import { describeOutcome, runWrapped, type WrapperTerminal } from "./run.js";
import { runSession, type PermissionPolicy } from "./session-client.js";
import type { ShutdownSignal } from "./shutdown.js";
import { CADRE_VERSION } from "./version.js";

/** WebRTC is an optimization: if the native binding is unavailable, stay on the socket floor. */
async function loadNodePeerFactory(): Promise<PeerFactory | undefined> {
  try {
    return (await import("@cadre/transport/webrtc-node")).createNodePeer;
  } catch {
    return undefined;
  }
}

export type DaemonVerb = "start" | "stop" | "restart" | "status" | "logs" | "enable" | "disable";

/**
 * The roles an enrollment key may carry. `owner` is missing on purpose: a workspace has one owner
 * and the role is not something a bearer token found in a chat log should be able to claim.
 */
const INVITE_ROLES = ["admin", "member", "viewer"] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];

/** `AuthKey.maxUses` is a Postgres `Int`; the protocol schema bounds it and so does this. */
const MAX_INVITE_USES = 2_147_483_647;

export type ParsedCommand =
  | { cmd: "up"; port: number; mirror: boolean; stateDir?: string }
  | {
      cmd: "daemon";
      verb: DaemonVerb;
      json: boolean;
      force: boolean;
      follow: boolean;
      port?: number;
      wait?: number;
      timeout?: number;
      lines?: number;
      mirror?: boolean;
      stateDir?: string;
    }
  | { cmd: "login-key"; url: string; authKey: string; name: string; machineOnly: boolean }
  | { cmd: "login-device"; url: string; name: string }
  | { cmd: "bindings" }
  | { cmd: "logout"; relayUrl: string; workspaceId?: string }
  | { cmd: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; url: string; permissions: PermissionPolicy; name?: string; lock: boolean; machine?: string; relayOnly: boolean; model?: string; endpoint?: string }
  | { cmd: "ps"; url?: string }
  /** §3.4's wrapper launch: the real CLI under a daemon-owned PTY, this terminal attached to it. */
  | { cmd: "run"; vendor: Vendor; cwd: string; url: string; cliArgs: string[]; model?: string; endpoint?: string; name?: string }
  | { cmd: "attach"; sessionId: string; url?: string; permissions: PermissionPolicy; relayOnly: boolean; name?: string }
  | { cmd: "users" }
  | { cmd: "share"; machineId: string; userId: string; role: "collaborator" | "observer" }
  /** #16: mint / list / revoke the machine enrollment credential, in place of four hand-run curls. */
  | { cmd: "invite"; verb: "create"; role: InviteRole; uses: number; ttlSeconds: number; name: string; workspace?: string; url?: string; json?: true }
  | { cmd: "invite"; verb: "list"; workspace?: string; url?: string; json?: true }
  | { cmd: "invite"; verb: "revoke"; keyId: string; workspace?: string; url?: string }
  | { cmd: "workspaces"; verb: "list"; url?: string; json?: true }
  | { cmd: "workspaces"; verb: "create"; name: string; url?: string }
  | { cmd: "version" }
  | { cmd: "error"; message: string };

/**
 * The one line a bug report can quote.
 *
 * All three numbers, because each answers a different question the reporter cannot be expected to
 * separate: the product version says *which build*, the protocol version says *what it can talk to*
 * (the skew gate in §8 refuses on exactly this), and Node says which runtime is under it — the CLI
 * runs on whatever `node` the reporter's PATH found, so it is not implied by the build.
 */
function versionLine(): string {
  return `cadre ${CADRE_VERSION} (protocol ${PROTOCOL_VERSION}, node ${process.version})`;
}

/** Exported so a test can hold the help text to the commands that still work. */
export const USAGE = [
  "usage:",
  "  cadre --version",
  "  cadre up [--port <n>] [--no-mirror] [--state-dir <path>]",
  "  cadre daemon start [--port <n>] [--wait <ms>] [--no-mirror] [--json]",
  "  cadre daemon stop [--port <n>] [--timeout <ms>] [--force] [--json]",
  "  cadre daemon restart [--port <n>] [--wait <ms>] [--timeout <ms>] [--json]",
  "  cadre daemon status [--port <n>] [--json]",
  "  cadre daemon logs [--lines <n>] [--follow] [--json]",
  // §7.8 is an honest statement rather than a supervisor, so it has to be said out loud.
  "    a daemon started this way outlives this command, and nothing supervises it: if it dies,",
  "    it stays dead until someone starts another one — unless login auto-start is enabled.",
  "  cadre daemon enable [--port <n>] [--no-mirror] [--json]",
  "  cadre daemon disable [--json]",
  "    register (or remove) a per-user OS-login entry that starts the daemon when you log in.",
  "    No administrator rights are needed. What it promises differs by platform, and `status`",
  "    reports which you have: a KeepAlive LaunchAgent (macOS) and a systemd --user unit with",
  "    lingering (Linux) also restart a crashed daemon; a Windows Scheduled Task starts it at",
  "    logon and retries a failed start, but does not restart one that dies later.",
  "  cadre login <relay-url> [--name <display-name>]",
  "    sign in as a human: approve the device code in the browser this opens.",
  "  cadre login <relay-url> --key <auth-key> [--name <machine-name>] [--machine-only]",
  "    enrol this machine into the workspace the auth key was minted for, and join that workspace",
  "    yourself. Sign in with the line above first: redeeming the key is what makes you a member,",
  "    and it is single-use. --machine-only skips the membership half, for a headless machine.",
  "  cadre bindings",
  "  cadre logout --relay <relay-url> [--workspace <workspace-id>]",
  "  cadre invite [--workspace <id|name>] [--role admin|member|viewer] [--uses <n>] [--ttl <30m|2h|7d>] [--name <label>] [--url <relay-url>] [--json]",
  "    mint an enrollment key for a teammate's machine and print the `cadre login` line they run.",
  "    Defaults to single-use and one hour, and the relay refuses any lifetime over 30d: the key",
  "    is a bearer secret that travels over chat, so it expires whether or not anyone remembers.",
  "  cadre invite list [--workspace <id|name>] [--url <relay-url>] [--json]",
  "  cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>]",
  "    what to run when a key leaks. Revocation is immediate and applies to keys already handed out.",
  "  cadre workspaces [--url <relay-url>] [--json]",
  "  cadre workspaces create <name> [--url <relay-url>]",
  "  cadre users",
  "  cadre share <machineId> <userId> [--role collaborator|observer]",
  "  cadre ps [--url <relay-url>]",
  "  cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]",
  "  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--machine <machineId>] [--relay-only] [--permissions allow|deny|prompt] [--name <display-name>] [--lock]",
  "  cadre run claude [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--name <display-name>] [-- <claude args>]",
  "    launch the real CLI under a daemon-owned terminal and attach this one to it, so the session",
  "    is shared from its first byte — no discovery, no take-over. Ctrl-] detaches and leaves it",
  "    running; only the CLI exiting ends it.",
].join("\n");

/**
 * What `cadre login <relay-url> <code>` gets instead of a 404. User invite codes were retired with
 * `POST /enroll/user`; `POST /invites` answers 410 for the `user` kind, so nothing on the relay can
 * consume a code any more.
 */
const RETIRED_LOGIN_CODE = [
  "cadre login <relay-url> <code> is retired: user invite codes were replaced by the device flow.",
  "  sign in as a human:  cadre login <relay-url>",
  "  enrol this machine:  cadre login <relay-url> --key <auth-key> [--name <machine-name>]",
  "The device flow opens the page the relay nominates; approve the code shown there and this",
  "machine is signed in. Enrolling a machine instead needs an auth key minted for its workspace.",
].join("\n");

/**
 * Every command that needs `user.json` says this. It used to name the `<code>` form, which sent the
 * commonest first-run failure straight into the one enrollment command that cannot succeed.
 */
const NOT_LOGGED_IN = "error: not logged in - run `cadre login <relay-url>` first";

/** Two spellings of the same relay. A trailing slash is the one difference worth absorbing. */
function sameRelay(a: string, b: string): boolean {
  return a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

/**
 * Why `cadre login --key` refuses when no human is signed in on this machine.
 *
 * The relay grants workspace membership to whoever redeems the key (#51), so redeeming it
 * anonymously is a silent downgrade: the machine joins, the person does not, and because the key is
 * single-use by default there is no second attempt. Refusing is recoverable — the key is still
 * live — and a spent key is not, so the order is enforced here rather than documented.
 */
function notSignedInToEnroll(relayUrl: string, signedInTo?: string): string {
  return [
    signedInTo === undefined
      ? "error: no human is signed in on this machine, so enrolling would add the machine to the workspace and not you"
      : `error: this machine is signed in to ${signedInTo}, not to ${relayUrl}, so enrolling would add the machine to the workspace and not you`,
    `  sign in first:  cadre login ${relayUrl}`,
    "  then re-run this command - the key has not been spent",
    "  enrolling a headless machine nobody signs in on? add --machine-only",
  ].join("\n");
}

const DAEMON_VERBS = new Set<DaemonVerb>([
  "start", "stop", "restart", "status", "logs",
  // §11: OS-login auto-start, the two verbs that own the platform registration.
  "enable", "disable",
]);

/** §7.9's verbs. Every one takes `--json`; the rest of the flags belong to specific verbs. */
function parseDaemonArgs(argv: string[]): ParsedCommand {
  const [verb, ...rest] = argv;
  if (verb === undefined || !DAEMON_VERBS.has(verb as DaemonVerb)) {
    return { cmd: "error", message: `unknown daemon verb: ${verb ?? "(none)"}` };
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      json: { type: "boolean" },
      port: { type: "string" },
      wait: { type: "string" },
      timeout: { type: "string" },
      lines: { type: "string" },
      follow: { type: "boolean" },
      force: { type: "boolean" },
      "no-mirror": { type: "boolean" },
      "state-dir": { type: "string" },
    },
    allowPositionals: false,
  });
  const numeric = (name: "port" | "wait" | "timeout" | "lines"): number | undefined => {
    const raw = values[name];
    if (raw === undefined) return undefined;
    const parsedNumber = Number(raw);
    if (!Number.isFinite(parsedNumber)) throw new Error(`--${name} must be a number (got ${raw})`);
    return parsedNumber;
  };
  const port = numeric("port");
  const wait = numeric("wait");
  const timeout = numeric("timeout");
  const lines = numeric("lines");
  return {
    cmd: "daemon",
    verb: verb as DaemonVerb,
    json: values.json ?? false,
    force: values.force ?? false,
    follow: values.follow ?? false,
    ...(port === undefined ? {} : { port }),
    ...(wait === undefined ? {} : { wait }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(lines === undefined ? {} : { lines }),
    ...(values["no-mirror"] === true ? { mirror: false } : {}),
    ...(values["state-dir"] === undefined ? {} : { stateDir: values["state-dir"] }),
  };
}

/**
 * Every string flag on the enrollment commands is declared `multiple`, so a repetition arrives as a
 * two-element array instead of quietly overwriting. `parseArgs`' default last-one-wins is fine for
 * `--cwd`; it is not fine for the flags that decide a credential's scope, role and lifetime, where
 * `--role member --role admin` would mint an admin key while the transcript shows both words.
 */
function onlyOnce(values: Record<string, string[] | boolean | undefined>, flag: string): string | undefined {
  const raw = values[flag];
  if (raw === undefined || typeof raw === "boolean") return undefined;
  if (raw.length > 1) throw new Error(`--${flag} was given ${raw.length} times; pass it once (values: ${raw.join(", ")})`);
  return raw[0];
}

/** `cadre invite [create|list|revoke]` — default verb is `create`, because that is the common case. */
function parseInviteArgs(argv: string[]): ParsedCommand {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      workspace: { type: "string", multiple: true },
      role: { type: "string", multiple: true },
      uses: { type: "string", multiple: true },
      ttl: { type: "string", multiple: true },
      name: { type: "string", multiple: true },
      url: { type: "string", multiple: true },
      json: { type: "boolean" },
    },
  });
  let flags: { workspace?: string; role?: string; uses?: string; ttl?: string; name?: string; url?: string };
  try {
    flags = {
      workspace: onlyOnce(values, "workspace"),
      role: onlyOnce(values, "role"),
      uses: onlyOnce(values, "uses"),
      ttl: onlyOnce(values, "ttl"),
      name: onlyOnce(values, "name"),
      url: onlyOnce(values, "url"),
    };
  } catch (err) {
    return { cmd: "error", message: err instanceof Error ? err.message : String(err) };
  }
  const scope = {
    ...(flags.workspace === undefined ? {} : { workspace: flags.workspace }),
    ...(flags.url === undefined ? {} : { url: flags.url }),
  };
  const json = values.json === true ? { json: true as const } : {};
  const [verb, extra] = positionals;
  // Flags that mean nothing to the verb are refused rather than dropped. Accepting them silently
  // would teach a caller that `cadre invite revoke k-1 --ttl 5m` shortens something, which it does
  // not, and that `--json` on a revoke returns a machine-readable answer, which it does not either.
  const mintOnly = (["role", "uses", "ttl", "name"] as const).filter((flag) => flags[flag] !== undefined);

  if (verb === "list" || verb === "revoke") {
    if (mintOnly.length > 0) {
      return { cmd: "error", message: `--${mintOnly[0]} only applies to minting a key, not to \`cadre invite ${verb}\`` };
    }
  }
  if (verb === "list") {
    if (extra !== undefined) return { cmd: "error", message: "usage: cadre invite list [--workspace <id|name>] [--url <relay-url>] [--json]" };
    return { cmd: "invite", verb: "list", ...scope, ...json };
  }
  if (verb === "revoke") {
    if (extra === undefined) return { cmd: "error", message: "usage: cadre invite revoke <keyId> [--workspace <id|name>] [--url <relay-url>]" };
    if (positionals.length > 2) return { cmd: "error", message: "cadre invite revoke takes one key id" };
    if (values.json === true) return { cmd: "error", message: "cadre invite revoke has no --json output; it either revokes the key or fails" };
    return { cmd: "invite", verb: "revoke", keyId: extra, ...scope };
  }
  if (verb !== undefined && verb !== "create") {
    return { cmd: "error", message: `unknown invite verb: ${verb} (expected create, list or revoke)` };
  }
  if (extra !== undefined) return { cmd: "error", message: `unexpected argument ${extra}` };

  const role = flags.role ?? "member";
  if (!(INVITE_ROLES as readonly string[]).includes(role)) {
    return {
      cmd: "error",
      message: role === "owner"
        ? "--role owner is refused: a workspace has one owner, and an enrollment key handed over in chat must not be able to claim it"
        : `--role must be ${INVITE_ROLES.join(", ")}`,
    };
  }
  // Digits only, deliberately: `Number("0x10")` is 16 and `Number("1e21")` is an integer big enough
  // to overflow the relay's `Int` column, so both would mint something other than what was typed.
  if (flags.uses !== undefined && !/^\d+$/.test(flags.uses)) {
    return { cmd: "error", message: `--uses must be a whole number (got ${flags.uses})` };
  }
  const uses = flags.uses === undefined ? 1 : Number(flags.uses);
  if (uses < 1 || uses > MAX_INVITE_USES) {
    // `--uses 0` is the relay's spelling of "unlimited". The route keeps accepting it for a fleet
    // key minted by a script, but the command an admin reaches for must not be the one that mints
    // a secret with no use bound - that is the standing secret #16 exists to retire.
    return {
      cmd: "error",
      message: uses < 1
        ? `--uses must be at least 1 (got ${flags.uses}); an enrollment key with no use limit is a standing secret`
        : `--uses must not exceed ${MAX_INVITE_USES}`,
    };
  }
  let ttlSeconds: number;
  try {
    ttlSeconds = flags.ttl === undefined ? DEFAULT_INVITE_TTL_SECONDS : parseTtlSeconds(flags.ttl);
  } catch (err) {
    return { cmd: "error", message: err instanceof Error ? err.message : String(err) };
  }
  return { cmd: "invite", verb: "create", role: role as InviteRole, uses, ttlSeconds, name: flags.name ?? "invite", ...scope, ...json };
}

function parseWorkspacesArgs(argv: string[]): ParsedCommand {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { url: { type: "string", multiple: true }, json: { type: "boolean" } },
  });
  let urlFlag: string | undefined;
  try {
    urlFlag = onlyOnce(values, "url");
  } catch (err) {
    return { cmd: "error", message: err instanceof Error ? err.message : String(err) };
  }
  const url = urlFlag === undefined ? {} : { url: urlFlag };
  const [verb, name, extra] = positionals;
  if (verb === undefined) return { cmd: "workspaces", verb: "list", ...url, ...(values.json === true ? { json: true as const } : {}) };
  if (verb !== "create") return { cmd: "error", message: `unknown workspaces verb: ${verb} (expected create)` };
  if (name === undefined || extra !== undefined) return { cmd: "error", message: "usage: cadre workspaces create <name> [--url <relay-url>]" };
  if (values.json === true) return { cmd: "error", message: "cadre workspaces create has no --json output; use `cadre workspaces --json` to read the result" };
  return { cmd: "workspaces", verb: "create", name, ...url };
}

export function parseCliArgs(argv: string[]): ParsedCommand {
  const [sub, ...rest] = argv;
  try {
    // Matched in the subcommand slot only, so `cadre run claude -- --version` still passes the flag
    // through to the wrapped CLI (the passthrough split happens inside `run`'s own parse).
    if (sub === "--version" || sub === "-v" || sub === "version") {
      parseArgs({ args: rest, options: {}, allowPositionals: false });
      return { cmd: "version" };
    }
    if (sub === "up") {
      // parseArgs has no --no-x negation, so the flag is declared literally.
      const { values } = parseArgs({
        args: rest,
        options: {
          port: { type: "string" },
          "no-mirror": { type: "boolean" },
          // The argv spelling of CADRE_CONFIG_DIR. It exists for OS-login registration (§11):
          // Windows Task Scheduler cannot carry environment variables, so a login entry that must
          // pin a state dir has argv as its only channel.
          "state-dir": { type: "string" },
        },
        allowPositionals: false,
      });
      return {
        cmd: "up",
        port: values.port ? Number(values.port) : 7878,
        mirror: !values["no-mirror"],
        ...(values["state-dir"] === undefined ? {} : { stateDir: values["state-dir"] }),
      };
    }
    if (sub === "daemon") return parseDaemonArgs(rest);
    if (sub === "invite") return parseInviteArgs(rest);
    if (sub === "workspaces") return parseWorkspacesArgs(rest);
    if (sub === "users") {
      parseArgs({ args: rest, options: {}, allowPositionals: false });
      return { cmd: "users" };
    }
    if (sub === "bindings") {
      parseArgs({ args: rest, options: {}, allowPositionals: false });
      return { cmd: "bindings" };
    }
    if (sub === "logout") {
      const { values } = parseArgs({
        args: rest,
        options: { relay: { type: "string" }, workspace: { type: "string" } },
        allowPositionals: false,
      });
      if (!values.relay) return { cmd: "error", message: "usage: cadre logout --relay <relay-url> [--workspace <workspace-id>]" };
      return {
        cmd: "logout",
        relayUrl: values.relay,
        ...(values.workspace ? { workspaceId: values.workspace } : {}),
      };
    }
    if (sub === "share") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: { role: { type: "string" } },
      });
      const [machineId, userId] = positionals;
      if (!machineId || !userId) return { cmd: "error", message: "usage: cadre share <machineId> <userId> [--role collaborator|observer]" };
      const role = values.role ?? "collaborator";
      if (role !== "collaborator" && role !== "observer") {
        return { cmd: "error", message: "--role must be collaborator or observer" };
      }
      return { cmd: "share", machineId, userId, role };
    }
    if (sub === "ps") {
      const { values } = parseArgs({
        args: rest,
        options: { url: { type: "string" } },
        allowPositionals: false,
      });
      return { cmd: "ps", ...(values.url ? { url: values.url } : {}) };
    }
    if (sub === "attach") {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          url: { type: "string" },
          permissions: { type: "string" },
          name: { type: "string" },
          "relay-only": { type: "boolean" },
        },
        allowPositionals: true,
      });
      const [sessionId, extra] = positionals;
      if (!sessionId || extra) {
        return { cmd: "error", message: "usage: cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]" };
      }
      const permissions = values.permissions ?? "prompt";
      if (permissions !== "allow" && permissions !== "deny" && permissions !== "prompt") {
        return { cmd: "error", message: "--permissions must be allow, deny, or prompt" };
      }
      return {
        cmd: "attach",
        sessionId,
        permissions,
        relayOnly: values["relay-only"] ?? false,
        ...(values.url ? { url: values.url } : {}),
        ...(values.name ? { name: values.name } : {}),
      };
    }
    if (sub === "run") {
      // Split on the first `--` before `parseArgs` sees it. The wrapped CLI has its own flags, and
      // several of them (`--model`, `--resume`) are spelled the same as this command's: folding both
      // sets into one parse would make `cadre run claude --model x` ambiguous about who the model is
      // for, and the answer differs (this one records a binding, that one is passthrough).
      const cut = rest.indexOf("--");
      const own = cut === -1 ? rest : rest.slice(0, cut);
      const cliArgs = cut === -1 ? [] : rest.slice(cut + 1);
      const { values, positionals } = parseArgs({
        args: own,
        options: {
          cwd: { type: "string" },
          url: { type: "string" },
          name: { type: "string" },
          model: { type: "string" },
          endpoint: { type: "string" },
        },
        allowPositionals: true,
      });
      const [vendor, extra] = positionals;
      if (extra !== undefined) {
        return { cmd: "error", message: `unexpected argument ${extra} — flags for the wrapped CLI go after \`--\`` };
      }
      // Claude only, and this is a finding rather than an omission: `codex` (0.147.0) has no way to
      // pin a session id for an interactive TUI, so wrapping it would reintroduce the discovery race
      // §3.1 exists to remove. See §5.3 of the design spec for the flags and channels checked.
      //
      // Ahead of the passthrough check below, and that ordering follows from the reservation being
      // **per vendor**: `-c` is `--continue` for claude and `--config` for codex, so there is no
      // reserved set to consult until the vendor is known — and "we do not wrap this vendor at all"
      // is the more useful answer to `cadre run codex -- -c model=o3` than a flag complaint.
      if (vendor !== "claude") {
        return {
          cmd: "error",
          message: vendor === "codex"
            ? "cadre run does not support codex: its CLI cannot pin a session id for an interactive session, so the wrapper would have to guess which transcript is ours (design §5.3). Use `cadre spawn --vendor codex`."
            : "usage: cadre run claude [--cwd <path>] [--model <id>] [--endpoint <url>] [--url <ws-url>] [--name <display-name>] [-- <claude args>]",
        };
      }
      // The daemon reserves this namespace for **every** caller now (`reservedCliFlag`, enforced in
      // `SessionManager.spawn`), so this check is no longer the fence — it is the early, local half
      // of one. Kept because the answer is better here: a refusal before the socket is dialled names
      // the argument the user typed and costs no round trip. Reading the *shared* table is the whole
      // point: two lists would drift, and the one that drifted shorter would be this one, which is
      // the copy users meet first — `--from-pr` is already an example of a flag the hand-written list
      // never had.
      const smuggled = reservedCliFlag(vendor, { cliArgs });
      if (smuggled !== undefined) {
        return {
          cmd: "error",
          message: `${smuggled} is the daemon's to pass, not yours: cadre run mints the session id itself `
            + `(design §3.1) and the passthrough is appended after it, so this would silently point the `
            + `CLI at a different transcript than the one CADRE is tracking — and past the check that `
            + `refuses to run two CLIs on one transcript. To continue an existing conversation, use `
            + `\`cadre attach\`; to branch one, fork it.`,
        };
      }
      return {
        cmd: "run",
        vendor,
        cwd: values.cwd ?? process.cwd(),
        url: values.url ?? "ws://127.0.0.1:7878",
        cliArgs,
        ...(values.name === undefined ? {} : { name: values.name }),
        ...(values.model === undefined ? {} : { model: values.model }),
        ...(values.endpoint === undefined ? {} : { endpoint: values.endpoint }),
      };
    }
    if (sub === "spawn") {
      const { values } = parseArgs({
        args: rest,
        options: {
          vendor: { type: "string" },
          cwd: { type: "string" },
          adapter: { type: "string" },
          url: { type: "string" },
          machine: { type: "string" },
          permissions: { type: "string" },
          name: { type: "string" },
          lock: { type: "boolean" },
          "relay-only": { type: "boolean" },
          // The binding's model and endpoint (design §2). CLI-first (§1.1) is a parity rule: a
          // per-conversation model the chat UI can set and the CLI cannot would break it on the
          // increment that introduces the capability.
          model: { type: "string" },
          endpoint: { type: "string" },
        },
        allowPositionals: false,
      });
      if (values.vendor !== "claude" && values.vendor !== "codex") {
        return { cmd: "error", message: "--vendor must be claude or codex" };
      }
      const permissions = values.permissions ?? "prompt";
      if (permissions !== "allow" && permissions !== "deny" && permissions !== "prompt") {
        return { cmd: "error", message: "--permissions must be allow, deny, or prompt" };
      }
      return {
        cmd: "spawn",
        vendor: values.vendor,
        cwd: values.cwd ?? process.cwd(),
        adapterId: values.adapter,
        url: values.url ?? "ws://127.0.0.1:7878",
        permissions,
        name: values.name,
        lock: values.lock ?? false,
        relayOnly: values["relay-only"] ?? false,
        ...(values.machine ? { machine: values.machine } : {}),
        ...(values.model === undefined ? {} : { model: values.model }),
        ...(values.endpoint === undefined ? {} : { endpoint: values.endpoint }),
      };
    }
    // Retired, but still recognised. U3 replaced machine pairing codes with workspace auth keys:
    // `POST /invites` answers 410, and `POST /enroll/machine` now takes an `authKey`, so the body
    // this verb used to send comes back 400. Deleting the verb would turn that into
    // `unknown command: pair`, which names no replacement — the reason to keep it is to hand the
    // reader the command that works instead of a round trip that cannot succeed.
    if (sub === "pair") {
      return {
        cmd: "error",
        message: [
          "cadre pair is retired: pairing codes were replaced by workspace auth keys.",
          "  enrol this machine:  cadre login <relay-url> --key <auth-key> [--name <machine-name>]",
          "  sign in as a human:  cadre login <relay-url>",
          "An auth key is minted per workspace by someone who can manage it; ask for one for the",
          "workspace this machine should belong to.",
        ].join("\n"),
      };
    }
    if (sub === "login") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: { name: { type: "string" }, key: { type: "string" }, "machine-only": { type: "boolean" } },
      });
      const [url, code] = positionals;
      if (values.key !== undefined) {
        if (!url || code) return { cmd: "error", message: "usage: cadre login <relay-url> --key <auth-key> [--name <machine-name>] [--machine-only]" };
        return { cmd: "login-key", url, authKey: values.key, name: values.name ?? hostname(), machineOnly: values["machine-only"] === true };
      }
      if (values["machine-only"] === true) {
        return { cmd: "error", message: "--machine-only only applies to `cadre login <relay-url> --key <auth-key>`" };
      }
      if (!url) return { cmd: "error", message: "usage: cadre login <relay-url> [--name <display-name>]" };
      // Retired, but still recognised, for the reason `pair` is: user invite codes went with
      // `POST /enroll/user`, which the relay no longer serves, so the only thing this form could
      // still do is 404. Falling through to `unknown command` is not on the table — `login` is the
      // live verb — so the code positional is what has to be answered, with the two spellings of
      // it that work.
      if (code) return { cmd: "error", message: RETIRED_LOGIN_CODE };
      return { cmd: "login-device", url, name: values.name ?? hostname() };
    }
    return { cmd: "error", message: `unknown command: ${sub ?? "(none)"}` };
  } catch (err) {
    return { cmd: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  input: AsyncIterable<string>;
  userId: string;
  name: string;
  /**
   * This process's terminal as a byte channel, for `cadre run` (§3.4).
   *
   * Separate from `input`, which is lines: a TUI needs the bytes, raw mode and a size, and every
   * other command needs none of that. Optional because it is only obtainable where there *is* a
   * terminal — a pipe or a CI runner has no size and no raw mode — and `cadre run` says so rather
   * than attaching a terminal that cannot render one.
   */
  terminal?(): WrapperTerminal | undefined;
  /** Resolves with the signal that asked for the shutdown, when there was one (§7.5). */
  waitForShutdown(): Promise<ShutdownSignal | void>;
}

const PS_GRACE_MS = 1500;

function addPsSummary(sessions: Map<string, Map<string, SessionSummary>>, summary: SessionSummary): void {
  const machineSessions = sessions.get(summary.machineId) ?? new Map<string, SessionSummary>();
  machineSessions.set(summary.sessionId, summary);
  sessions.set(summary.machineId, machineSessions);
}

function printPsRoster(
  machines: MachineInfo[],
  sessions: Map<string, Map<string, SessionSummary>>,
  stdout: (line: string) => void,
): void {
  for (const machine of machines) {
    const state = machine.online ? "online" : "offline";
    const caps = machine.online ? `  caps=${machine.capabilities.join(",")}` : "";
    stdout(`${machine.name}  ${machine.machineId}  ${state}${caps}`);
    if (!machine.online) continue;

    const machineSessions = [...(sessions.get(machine.machineId)?.values() ?? [])];
    if (machineSessions.length === 0) {
      stdout("  (no sessions)");
      continue;
    }

    for (const session of machineSessions) {
      // The state, not a read-only badge. "Read-only" was a consequence being printed as though it
      // were a property, and it named neither what is running the session nor what to do about it.
      const note = session.state === "occupied"
        ? `  [occupied${session.occupant?.pid === undefined ? "" : ` by pid ${session.occupant.pid}`}]`
        : session.state === "dead"
          ? "  [dead]"
          : "";
      stdout(`  ${session.sessionId}  ${session.vendor}  ${session.status}  ${session.cwd}${note}`);
    }
  }
}

type EnrollmentCommand = Extract<ParsedCommand, { cmd: "invite" } | { cmd: "workspaces" }>;

function describeUses(maxUses: number): string {
  if (maxUses === 0) return "unlimited uses";
  return maxUses === 1 ? "single use" : `${maxUses} uses`;
}

/**
 * `cadre invite` and `cadre workspaces` (#16): the whole admin side of onboarding a machine, in
 * place of the register / login / create-workspace / mint-auth-key `curl` sequence that
 * `deploy/README.md` used to document. The first two of those are what `cadre login <relay-url>`
 * already does, so what is left is two authenticated REST calls.
 *
 * The credential is printed once, inside the command the teammate runs. The relay keeps only its
 * SHA-256 and this process writes it to no file, so a key lost between here and the recipient is
 * minted again rather than recovered — but "printed" is not "confined": it is in this terminal's
 * scrollback, and `cadre login --key` puts it in the recipient's argv and shell history. Revocation
 * is the answer to that, which is why the mint output names the command.
 */
async function runEnrollmentCommand(parsed: EnrollmentCommand, session: RelaySession, io: CliIo): Promise<void> {
  if (parsed.cmd === "workspaces") {
    if (parsed.verb === "create") {
      const created = await createWorkspace(session, parsed.name);
      io.stdout(`created workspace ${created.name} (${created.workspaceId}); you are its ${created.role}`);
      io.stdout(`mint an enrollment key for it with: cadre invite --workspace ${created.workspaceId}`);
      return;
    }
    const rows = await listWorkspaces(session);
    if (parsed.json) return io.stdout(JSON.stringify(rows));
    if (rows.length === 0) return io.stdout("(none) - create one with `cadre workspaces create <name>`");
    for (const row of rows) io.stdout(`${row.workspaceId}  ${row.name}  ${row.role}`);
    return;
  }

  if (parsed.verb === "list") {
    const workspace = selectWorkspace(await listWorkspaces(session), parsed.workspace);
    const keys = await listAuthKeys(session, workspace.workspaceId);
    if (parsed.json) return io.stdout(JSON.stringify(keys));
    io.stdout(`enrollment keys in ${workspace.name} (${workspace.workspaceId}) - the keys themselves are not stored, only their hashes:`);
    if (keys.length === 0) return io.stdout("  (none)");
    for (const key of keys) {
      const spent = `${key.uses}/${key.maxUses === 0 ? "unlimited" : key.maxUses}`;
      // Minter and creation time are here because revocation is by key id: an admin who has lost
      // the terminal that printed a key needs some way to tell several live ones apart, and `--name`
      // is optional. See `deploy/README.md` on labelling keys you intend to be able to revoke.
      io.stdout(
        `  ${key.id}  ${describeAuthKeyState(key)}  ${key.role}  used ${spent}`
        + `  minted ${key.createdAt} by ${key.createdByUserId}  expires ${key.expiresAt}  ${key.name}`,
      );
    }
    return;
  }

  if (parsed.verb === "revoke") {
    const workspace = selectWorkspace(await listWorkspaces(session), parsed.workspace);
    await revokeAuthKey(session, workspace.workspaceId, parsed.keyId);
    io.stdout(`revoked ${parsed.keyId} in ${workspace.name} (${workspace.workspaceId}); it can no longer enrol a machine`);
    return;
  }

  const minted = await mintAuthKey(session, {
    ...(parsed.workspace === undefined ? {} : { workspace: parsed.workspace }),
    role: parsed.role,
    uses: parsed.uses,
    ttlSeconds: parsed.ttlSeconds,
    name: parsed.name,
  });
  const enrollCommand = `cadre login ${session.relayUrl} --key ${minted.authKey} --name <machine-name>`;
  if (parsed.json) return io.stdout(JSON.stringify({ authKey: minted.authKey, info: minted.info, enrollCommand }));
  io.stdout(`minted an enrollment key for workspace ${minted.workspace.name} (${minted.workspace.workspaceId})`);
  io.stdout(`  role ${minted.info.role}   ${describeUses(minted.info.maxUses)}   expires ${minted.info.expiresAt}`);
  io.stdout("run these on the machine being enrolled - the relay keeps only a hash, so this is the only time the key is shown:");
  // Both lines, in this order, because the second is what grants workspace membership: the relay
  // makes the *redeemer* a member, so a machine enrolled before anyone signs in joins a workspace
  // its user cannot see. `cadre login --key` refuses in that state rather than spending the key.
  io.stdout(`  cadre login ${session.relayUrl}`);
  io.stdout(`  ${enrollCommand}`);
  // Said out loud because the key is about to be pasted into a chat window, which is not a channel
  // anyone can un-send from. Naming the revoke command here is what makes that recoverable, and
  // naming its limit is what stops the reader over-trusting it.
  io.stdout(`treat it like a password. If it reaches the wrong person: cadre invite revoke ${minted.info.id}`);
  io.stdout("  (that stops further enrolments; a machine already enrolled with it stays enrolled)");
}

/**
 * Enforcement of the loopback token is opt-in until the app carries it (§12.3, work item B9).
 * The daemon always *mints* one into `daemon.lock`; requiring it before the clients that cannot yet
 * read the lock file — the desktop app's local connect, and `cadre spawn --url ws://127.0.0.1:…` —
 * have been taught to send it would lock them out of every local session.
 */
function requireLoopbackToken(): boolean {
  return ["1", "true"].includes(process.env.CADRE_REQUIRE_TOKEN ?? "");
}

/**
 * `cadre up` — the foreground daemon, and the process a detached start (§7.4) actually runs. It owns
 * the state-dir lock (§7.6), the file log (§8) and the one-shot `daemon.error.json` (§8.4), because
 * a detached daemon has no other way to report why it never came up.
 */
async function runUp(parsed: Extract<ParsedCommand, { cmd: "up" }>, io: CliIo): Promise<number> {
  const stateDir = ensureStateDir(defaultConfigDir());
  const sink = FileLogSink.open({ stateDir });
  sink.patchConsole();
  sink.installFatalHandlers();
  try {
    // --no-mirror > config.json mirror.enabled > default on. See DESIGN.md §6.2.
    const handle = await startDaemon({
      port: parsed.port,
      mirror: parsed.mirror,
      relay: true,
      lock: true,
      requireToken: requireLoopbackToken(),
    });
    const info = handle.info();
    sink.banner({ ...info });
    clearDaemonErrorFile(stateDir);
    io.stdout(`cadre daemon listening on ${info.url}`);
    // Either a signal (§7.5) or a client's daemon.shutdown; both run the real shutdown path.
    const reason = await Promise.race([io.waitForShutdown(), handle.shutdownRequested]);
    sink.write("INFO", "cadred", `shutting down (${reason ?? "daemon.shutdown"})`);
    await handle.stop();
    return EXIT_OK;
  } catch (err) {
    const failure = classifyStartFailure(err);
    writeDaemonErrorFile(stateDir, { ...failure, logTail: sink.tail() });
    sink.write("ERROR", "cadred", `start failed (${failure.kind}): ${failure.message}`);
    io.stderr(`error: ${failure.message}`);
    io.stderr(`hint: ${failure.hint}`);
    return EXIT_CODE_FOR_KIND[failure.kind];
  } finally {
    sink.close();
  }
}

/**
 * `cadre daemon <verb>` (§7.9). All five verbs are short-lived and all of them speak `--json`, which
 * is what lets the desktop app drive the whole lifecycle through one `cadre_exec` command (§10.2)
 * instead of reimplementing any of this.
 *
 * Two deliberate asymmetries:
 *
 * - **Stop and restart are unrestricted here.** §7.5: `cadre daemon stop` is a user standing in a
 *   terminal issuing an explicit order, so it may stop a daemon it did not start. The
 *   adopt-never-kill gate binds the *app*, and lives in `canStopDaemon`.
 * - **`status` still reports `canStop` under the restrictive rule**, because that field exists for a
 *   UI deciding whether to offer a Stop button (§10.1), not for this process deciding what it may do.
 */
async function runDaemon(parsed: Extract<ParsedCommand, { cmd: "daemon" }>, io: CliIo): Promise<number> {
  const target = {
    stateDir: defaultConfigDir(),
    ...(parsed.port === undefined ? {} : { port: parsed.port }),
  };
  const gate = { unrestricted: true };
  try {
    if (parsed.verb === "enable" || parsed.verb === "disable") {
      const autostart = parsed.verb === "enable"
        ? await enableAutostart({ ...target, ...(parsed.mirror === undefined ? {} : { mirror: parsed.mirror }) })
        : await disableAutostart(target);
      if (parsed.json) io.stdout(JSON.stringify(autostart, null, 2));
      else for (const line of formatAutostart(autostart, parsed.verb)) io.stdout(line);
      return EXIT_OK;
    }
    if (parsed.verb === "status") {
      const status = await daemonStatus(target);
      // Read whether the OS starts a daemon at logon on every status, because that is a fact about
      // the machine rather than about the running process — it is worth reporting even when nothing
      // is listening, which is exactly the case a user enabled auto-start to fix.
      const autostart = await autostartState(target);
      if (status.state === "failed") return reportDaemonFailure(parsed, io, status);
      if (parsed.json) io.stdout(JSON.stringify({ ...status, autostart }, null, 2));
      else for (const line of [...formatDaemonStatus(status), ...formatAutostartLine(autostart)]) io.stdout(line);
      return EXIT_OK;
    }
    if (parsed.verb === "logs") {
      const { file, lines } = readDaemonLogs({
        ...target,
        lines: parsed.lines ?? DEFAULT_LOG_LINES,
      });
      if (parsed.json) io.stdout(JSON.stringify({ file, lines }, null, 2));
      else for (const line of lines) io.stdout(line);
      if (!parsed.follow) return EXIT_OK;
      const stop = followDaemonLogs(target, (line) => io.stdout(line));
      try {
        await io.waitForShutdown();
      } finally {
        stop();
      }
      return EXIT_OK;
    }
    if (parsed.verb === "stop") {
      const result = await stopDaemon({
        ...target,
        gate,
        force: parsed.force,
        ...(parsed.timeout === undefined ? {} : { timeoutMs: parsed.timeout }),
      });
      if (parsed.json) io.stdout(JSON.stringify(result, null, 2));
      else if (result.stopped) io.stdout(`stopped the daemon (pid ${result.pid ?? "unknown"}, ${result.method})`);
      else io.stdout("no daemon is running");
      return EXIT_OK;
    }
    const options = {
      ...target,
      startedBy: "cli" as const,
      ...(parsed.wait === undefined ? {} : { waitMs: parsed.wait }),
      ...(parsed.mirror === undefined ? {} : { mirror: parsed.mirror }),
    };
    const result = parsed.verb === "restart"
      ? await restartDaemon({
        ...options,
        gate,
        ...(parsed.timeout === undefined ? {} : { timeoutMs: parsed.timeout }),
      })
      : await startDaemonDetached(options);
    if (parsed.json) io.stdout(JSON.stringify(result.status, null, 2));
    else for (const line of formatDaemonStatus(result.status)) io.stdout(line);
    return EXIT_OK;
  } catch (err) {
    return reportDaemonFailure(parsed, io, describeFailure(err));
  }
}

function reportDaemonFailure(
  parsed: Extract<ParsedCommand, { cmd: "daemon" }>,
  io: CliIo,
  failure: {
    kind: string;
    message?: string;
    reason?: string;
    hint: string;
    exitCode?: number;
    conflict?: { pid: number; processName: string; port: number };
    details?: { logTail?: string[]; conflict?: { pid: number; processName: string; port: number } };
    logTail?: string[];
  },
): number {
  const message = failure.message ?? failure.reason ?? "";
  const conflict = failure.conflict ?? failure.details?.conflict;
  const logTail = failure.logTail ?? failure.details?.logTail;
  const exitCode = failure.exitCode
    ?? EXIT_CODE_FOR_KIND[failure.kind as keyof typeof EXIT_CODE_FOR_KIND]
    ?? 1;
  if (parsed.json) {
    io.stderr(JSON.stringify({
      error: {
        kind: failure.kind,
        message,
        hint: failure.hint,
        ...(conflict === undefined ? {} : { conflict }),
        ...(logTail === undefined ? {} : { logTail }),
      },
    }, null, 2));
    return exitCode;
  }
  io.stderr(`error: ${message}`);
  if (failure.hint.length > 0) io.stderr(`hint: ${failure.hint}`);
  // `conflict` is not printed separately: the offender is already interpolated into the message, and
  // it stays in the `--json` payload as the structured escape a UI needs (§10.1).
  if (logTail !== undefined && logTail.length > 0) {
    io.stderr(`last ${logTail.length} log line${logTail.length === 1 ? "" : "s"}:`);
    for (const line of logTail) io.stderr(`  ${line}`);
  }
  return exitCode;
}

/** How much the mechanism actually promises. §7.8 refuses to imply parity between the three. */
const SUPERVISION_COPY: Record<AutostartState["supervision"], string> = {
  keepalive: "launchd KeepAlive restarts it if it crashes",
  "restart-on-failure": "systemd Restart=on-failure restarts it if it crashes",
  "start-at-logon": "Task Scheduler starts it at logon and retries a failed start, but nothing restarts it if it dies later — weaker than launchd or systemd",
  none: "nothing restarts it",
};

const MECHANISM_COPY: Record<AutostartState["mechanism"], string> = {
  schtasks: "scheduled task",
  launchd: "launch agent",
  systemd: "systemd --user unit",
  unsupported: "unsupported",
};

/** One line for `status`, so a caller can see login auto-start without a second command. */
function formatAutostartLine(autostart: AutostartState): string[] {
  const detail = autostart.enabled
    ? `enabled (${MECHANISM_COPY[autostart.mechanism]} ${autostart.identifier}) — ${SUPERVISION_COPY[autostart.supervision]}`
    : autostart.mechanism === "unsupported"
      ? "unavailable on this platform"
      : "disabled — `cadre daemon enable` starts the daemon at logon";
  return [
    `  autostart  ${detail}`,
    ...autostart.warnings.map((warning) => `  warning    ${warning}`),
  ];
}

function formatAutostart(autostart: AutostartState, verb: "enable" | "disable"): string[] {
  if (verb === "disable") {
    return [
      `login auto-start disabled (${MECHANISM_COPY[autostart.mechanism]} ${autostart.identifier} removed)`,
      "a daemon that is already running keeps running; `cadre daemon stop` stops it",
      ...autostart.warnings.map((warning) => `warning: ${warning}`),
    ];
  }
  return [
    `login auto-start enabled (${MECHANISM_COPY[autostart.mechanism]} ${autostart.identifier})`,
    ...(autostart.artifact === undefined ? [] : [`  defined by ${autostart.artifact}`]),
    ...(autostart.registered === undefined
      ? []
      : [`  runs       ${[autostart.registered.exe, ...autostart.registered.args].join(" ")}`]),
    `  restarts   ${SUPERVISION_COPY[autostart.supervision]}`,
    ...(autostart.linger === undefined ? [] : [`  lingering  ${autostart.linger ? "on" : "off"}`]),
    ...autostart.warnings.map((warning) => `warning: ${warning}`),
  ];
}

/**
 * Human copy for §7.9. `daemon.info.result` is the sole source of every fact printed here (§7.2).
 *
 * Exported for its tests: this is diagnostic copy, and the states worth asserting — a vendor missing
 * with its reason, protocol skew, a stale lock — are reached by *what the daemon answered*, which a
 * test can hand over directly and an end-to-end status call cannot arrange on a real machine.
 */
export function formatDaemonStatus(status: DaemonStatus): string[] {
  if (status.state === "stopped") {
    return [
      `stopped  ${status.url}  (nothing is listening)`,
      status.canStart
        ? "start one with `cadre daemon start`"
        : "the engine files are missing — reinstall CADRE, or run `pnpm -r build` in a checkout",
    ];
  }
  if (status.state === "starting") {
    return [
      `starting  ${status.url}${status.pid === undefined ? "" : `  pid ${status.pid}`}`,
      "it has not answered yet; re-run `cadre daemon status`, or `cadre daemon logs` to see why",
    ];
  }
  if (status.state === "failed") {
    return [`failed  ${status.url}  ${status.reason}`];
  }
  const { info } = status;
  const origin = info.startedBy === "foreground"
    ? `started from a terminal (\`cadre up\`, pid ${info.pid}) — stop it there`
    : `started by the ${info.startedBy}`;
  return [
    `running  ${info.url}  pid ${info.pid}  port ${info.port}`,
    `  origin     ${origin}`,
    `  versions   cadre ${info.cadreVersion}  protocol ${info.protocolVersion}  node ${info.nodeVersion}`,
    `  state dir  ${info.stateDir}`,
    `  log        ${info.logFile}`,
    `  vendors    ${info.capabilities.length > 0 ? info.capabilities.join(", ") : "(none)"}`,
    // The vendors CADRE supports here and cannot launch, each with the resolver's own sentence —
    // which names the executable it looked for and the two ways to fix it. This line exists because
    // its absence was actively misleading: `vendors` used to list the registered adapters, so a
    // machine with no agent CLI installed read `claude, codex` and sent the reader elsewhere.
    ...(info.unavailable ?? []).map((entry) => `  missing    ${entry.vendor} — ${entry.reason}`),
    `  bindings   ${info.bindings.length > 0 ? info.bindings.map((b) => `${b.machineId}@${b.relayUrl}`).join(", ") : "(none)"}`,
    ...(status.skew === undefined
      ? []
      : [
          `  ${(status.skew.compatible ? "warning" : "refusing").padEnd(11)}this daemon speaks protocol ${status.skew.actual}; this build expects ${status.skew.expected} — restart it to match`
            + (status.skew.compatible ? "" : " (versioned clients are refused until you do)"),
        ]),
    ...(status.nonceMatchesLock ? [] : ["  warning    daemon.lock records a different boot; the lock may be stale"]),
  ];
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.cmd === "error") {
    io.stderr(parsed.message);
    io.stderr(USAGE);
    return 2;
  }

  // Before anything that touches the state dir or the network: `--version` has to answer on a broken
  // install, which is the install whose version a reporter most needs to quote.
  if (parsed.cmd === "version") {
    io.stdout(versionLine());
    return EXIT_OK;
  }

  // `--state-dir` is the argv spelling of CADRE_CONFIG_DIR, and setting the variable is the whole
  // implementation: every reader already goes through `defaultConfigDir()`, so there is nothing to
  // thread through and no second way for the two to disagree. It exists because an OS-login entry
  // may have no other channel — Windows Task Scheduler cannot set environment variables (§11).
  if ((parsed.cmd === "up" || parsed.cmd === "daemon") && parsed.stateDir !== undefined) {
    process.env.CADRE_CONFIG_DIR = parsed.stateDir;
  }

  if (parsed.cmd === "up") {
    return runUp(parsed, io);
  }

  if (parsed.cmd === "daemon") {
    return runDaemon(parsed, io);
  }

  if (parsed.cmd === "login-key") {
    const user = readUserConfig(defaultConfigDir());
    const signedInHere = user !== null && sameRelay(user.relayUrl, parsed.url);
    if (!signedInHere && !parsed.machineOnly) {
      io.stderr(notSignedInToEnroll(parsed.url, user?.relayUrl));
      return 1;
    }
    try {
      const userToken = signedInHere && !parsed.machineOnly
        ? await relayAuthenticate(parsed.url.replace(/\/$/, ""), user.publicKey, user.secretKey)
        : undefined;
      const { machineId, workspaceId, configPath, membership } = await runEnrollMachine({
        relayUrl: parsed.url, authKey: parsed.authKey, name: parsed.name, configDir: defaultConfigDir(),
        ...(userToken === undefined ? {} : { userToken }),
      });
      io.stdout(`paired as machine ${machineId} in workspace ${workspaceId}; config written to ${configPath}`);
      io.stdout(membership === null
        ? "the machine joined the workspace; you did not - nobody is signed in here, so `cadre ps` will stay empty until someone is"
        : `you are a member of workspace ${workspaceId} as ${membership.role}; \`cadre ps\` should now show this machine`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "login-device") {
    try {
      const { userId, configPath } = await runDeviceLogin({
        relayUrl: parsed.url, displayName: parsed.name, configDir: defaultConfigDir(),
      });
      io.stdout(`logged in as user ${userId}; config written to ${configPath}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "bindings") {
    for (const binding of readBindings(defaultConfigDir())) {
      io.stdout(`${binding.bindingId}  ${binding.relayUrl}  ${binding.workspaceId}  ${binding.machineId}`);
    }
    return 0;
  }

  if (parsed.cmd === "logout") {
    const configDir = defaultConfigDir();
    let removed = 0;
    for (const binding of readBindings(configDir)) {
      if (binding.relayUrl !== parsed.relayUrl) continue;
      if (parsed.workspaceId !== undefined && binding.workspaceId !== parsed.workspaceId) continue;
      removeBinding(configDir, binding.bindingId);
      removed += 1;
    }
    io.stdout(`removed ${removed} binding${removed === 1 ? "" : "s"}`);
    return 0;
  }

  if (parsed.cmd === "invite" || parsed.cmd === "workspaces") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr(NOT_LOGGED_IN);
      return 1;
    }
    try {
      const relayUrl = parsed.url ?? user.relayUrl;
      const token = await relayAuthenticate(relayUrl, user.publicKey, user.secretKey);
      const session: RelaySession = { relayUrl, token };
      await runEnrollmentCommand(parsed, session, io);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "ps") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr(NOT_LOGGED_IN);
      return 1;
    }
    try {
      const relayUrl = parsed.url ?? user.relayUrl;
      const token = await relayAuthenticate(relayUrl, user.publicKey, user.secretKey);
      const machines = await fetchMachines(relayUrl, token);
      const transport = new MultiMachineTransport({
        relayUrl,
        identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
        clientHello: { userId: user.userId, name: user.displayName },
      });
      const sessions = new Map<string, Map<string, SessionSummary>>();
      const unsubscribe = transport.onEvent((event: DaemonEventMsg) => {
        if (event.type !== "session.list.result") return;
        for (const session of event.sessions) addPsSummary(sessions, session);
      });
      try {
        await transport.connect();
        for (const machine of machines) {
          if (machine.online) await transport.addMachine(machine.machineId);
        }
        await new Promise((resolve) => setTimeout(resolve, PS_GRACE_MS));
        printPsRoster(machines, sessions, io.stdout);
      } finally {
        unsubscribe();
        await transport.close();
      }
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "run") {
    const terminal = io.terminal?.();
    if (terminal === undefined) {
      // Refused rather than degraded: a wrapper without a terminal is a `cadre spawn` with extra
      // steps, and the vendor TUIs behave differently enough on a pipe that pretending otherwise
      // produces a session nobody can read.
      io.stderr("error: cadre run needs an interactive terminal (stdin/stdout are not a TTY here). Use `cadre spawn` instead.");
      return 1;
    }
    const outcome = await runWrapped({
      // Local only. The wrapped terminal is *this* one, so there is no sense in which a CLI on
      // another machine could be attached to it; `cadre spawn --machine` remains the remote path.
      client: new TransportClient(parsed.url),
      vendor: parsed.vendor,
      cwd: parsed.cwd,
      terminal,
      userId: io.userId,
      name: parsed.name ?? io.name,
      cliArgs: parsed.cliArgs,
      ...(parsed.model === undefined ? {} : { model: parsed.model }),
      ...(parsed.endpoint === undefined ? {} : { endpoint: parsed.endpoint }),
      stderr: io.stderr,
    });
    const described = describeOutcome(outcome);
    if (described.message !== undefined) io.stderr(described.message);
    return described.exitCode;
  }

  if (parsed.cmd === "attach") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr(NOT_LOGGED_IN);
      return 1;
    }
    try {
      const relayUrl = parsed.url ?? user.relayUrl;
      const token = await relayAuthenticate(relayUrl, user.publicKey, user.secretKey);
      const machineId = await resolveSessionMachine(relayUrl, token, parsed.sessionId);
      if (machineId === null) {
        io.stderr(`session ${parsed.sessionId} not found on any accessible machine`);
        return 1;
      }
      const client = new RelayTransportClient({
        relayUrl,
        machineId,
        identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
        peerFactory: await loadNodePeerFactory(),
        relayOnly: parsed.relayOnly,
      });
      await runSession({
        client,
        start: { mode: "attach", sessionId: parsed.sessionId },
        permissions: parsed.permissions,
        userId: io.userId,
        name: parsed.name ?? io.name,
        lock: false,
        stdout: io.stdout,
        stderr: io.stderr,
        input: io.input,
      });
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "users" || parsed.cmd === "share") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr(NOT_LOGGED_IN);
      return 1;
    }
    try {
      const token = await relayAuthenticate(user.relayUrl, user.publicKey, user.secretKey);
      if (parsed.cmd === "users") {
        const res = await fetch(`${user.relayUrl}/users`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`relay users failed: ${res.status}`);
        const users = (await res.json()) as { userId: string; displayName: string; online: boolean }[];
        for (const u of users) io.stdout(`${u.userId}  ${u.displayName}${u.online ? "  (online)" : ""}`);
        return 0;
      }
      const res = await fetch(`${user.relayUrl}/machines/${parsed.machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: parsed.userId, role: parsed.role }),
      });
      if (!res.ok) throw new Error(`relay share failed: ${res.status}`);
      io.stdout(`shared ${parsed.machineId} with ${parsed.userId} as ${parsed.role}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  let client: SessionTransport;
  if (parsed.machine) {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr(NOT_LOGGED_IN);
      return 1;
    }
    client = new RelayTransportClient({
      relayUrl: user.relayUrl,
      machineId: parsed.machine,
      identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
      peerFactory: await loadNodePeerFactory(),
      relayOnly: parsed.relayOnly,
    });
  } else {
    client = new TransportClient(parsed.url);
  }
  try {
    await runSession({
      client,
      start: {
        mode: "spawn", vendor: parsed.vendor, cwd: parsed.cwd, adapterId: parsed.adapterId,
        ...(parsed.model === undefined ? {} : { model: parsed.model }),
        ...(parsed.endpoint === undefined ? {} : { endpoint: parsed.endpoint }),
      },
      permissions: parsed.permissions,
      userId: io.userId,
      name: parsed.name ?? io.name,
      lock: parsed.lock,
      stdout: io.stdout,
      stderr: io.stderr,
      input: io.input,
    });
    return 0;
  } catch (err) {
    io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
