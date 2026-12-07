/**
 * The app's view of the daemon it can start and adopt.
 *
 * Every method is a round trip through the three Tauri commands (`cadre_paths`, `cadre_exec`,
 * `reveal_path`), which shell out to the packed engine's `cadre daemon …` verbs. Nothing here
 * reimplements the control library — the engine owns lock classification, Node discovery, detached
 * spawning and the adopt-or-start decision, and this file only translates its `--json` output.
 *
 * `null` on the web platform: there is no local process to manage, and callers must handle that
 * rather than assume a desktop host.
 */
import type { LoopbackCredentials } from "@cadre/transport/client";

/** Mirrors the engine's `DaemonErrorKind`. Kept as a string union so an unknown kind still renders. */
export type DaemonStatusState = "running" | "stopped" | "starting" | "failed";

/**
 * One relay uplink a daemon booted with: ids and URLs only, never key material (§7.3).
 *
 * Named rather than inline because it is a fixture shape as much as a wire shape - every surface that
 * decides whether this machine is already enrolled builds one.
 */
export interface DaemonBinding {
  bindingId: string;
  relayUrl: string;
  machineId: string;
  workspaceId?: string;
  /**
   * Keys this uplink refused to seal to (#924), one sentence each and never key material. Absent
   * when there is nothing to say, and from an engine older than the field.
   */
  trustAlerts?: string[];
}

export interface DaemonStatus {
  state: DaemonStatusState;
  url: string;
  canStart?: boolean;
  /**
   * On a `stopped` status: the last daemon here left its lock behind, so it died rather than being
   * stopped (#1368). The app restarts an engine only on this. Absent from an older CLI.
   */
  uncleanExit?: boolean;
  /**
   * False for a daemon this app session did not start — notably one a contributor launched with
   * `cadre up`. The UI must not offer Stop for those; it shows where to stop it instead.
   */
  canStop?: boolean;
  /**
   * The relay bindings in `~/.cadre/bindings/` — **what this box is enrolled as**, whatever the
   * daemon happens to be doing.
   *
   * Beside `info.bindings` rather than instead of it, because the two answer different questions and
   * only disagreeing made that clear. `info.bindings` is recomputed from the uplinks the *process is
   * carrying* (`crates/cadred/src/bindings.rs`), so it is liveness; this is the directory, so it is
   * identity. Read from the config dir by the CLI itself, which is why it survives a daemon that is
   * stopped, starting, or wedged on a port conflict.
   *
   * The distinction is not academic. `bindingState` used to answer "is this box enrolled here?" from
   * liveness alone, and a stopped daemon therefore read as *never enrolled* — so the app offered to
   * enrol a machine that was already on the relay, and redeeming that offer mints a second machine
   * row for one box which nothing can delete.
   *
   * Optional, and absent is not empty: a CLI older than the field reports nothing, which must stay
   * distinguishable from a genuinely empty directory. See `daemon/enrolment.ts`.
   */
  configuredBindings?: DaemonBinding[];
  info?: {
    pid: number;
    port: number;
    stateDir: string;
    logFile: string;
    startedBy: "app" | "cli" | "foreground";
    /**
     * Identifies one daemon *boot*, and survives a restart on the same port and pid. The engine
     * emits it on every probe; the app keeps the ones it started so stop rights outlive the
     * one-shot engine process that earned them (see `adoptStopRights`).
     */
    nonce?: string;
    /** The running daemon's own version — rendered as `cadred <version>`. */
    cadreVersion: string;
    protocolVersion: string;
    /**
     * The **source revision** this engine was built from (#451), which is the only field here that
     * differs between two builds — `cadreVersion` and `protocolVersion` are both a static `0.1.0`
     * that has never been bumped.
     *
     * Optional, and absent means "this engine does not say": one older than the field omits it, and
     * so does a release built from a source tarball with no git to ask. Never read as "old" — see
     * `daemon/status.ts`'s `engineBuildSkew`.
     *
     * **A local fact by construction.** This whole status is `cadre daemon status --json`, a
     * loopback probe of a process on this machine; `daemon.info` is not answered for a relayed
     * client at all. So a remote machine on a different build — normal, and not a fault — can never
     * reach this field, which is what keeps the diagnostic off multi-machine setups.
     */
    build?: { commit: string; committedAt: string };
    /**
     * The Node the daemon spawns **Node-based adapters** with, or `DAEMON_NODE_VERSION_NONE` when
     * it spawns none — never the daemon's own runtime, which is `cadreVersion`. `cadred` is a Rust
     * binary that launches `claude`/`codex` directly, so in practice this is the sentinel.
     */
    nodeVersion: string;
    capabilities: string[];
    /**
     * The relay uplinks this daemon **booted with**, ids and URLs only — never key material (§7.3).
     *
     * Optional because `cadre daemon status --json` predates the field and an adopted daemon may be
     * older than this app; absent means "not reported", which is not the same as "none" — see
     * `daemon/enrolment.ts`, which returns `"unknown"` for exactly that case.
     *
     * This, rather than the `daemon.info` socket event, is what decides whether this machine is
     * already enrolled on a relay. The app closes its local socket while a relay context is active,
     * so the event is absent or stale precisely when the question is asked; the status poll runs out
     * of process and answers regardless of which context the window is in.
     */
    bindings?: DaemonBinding[];
    /**
     * How many sessions this daemon is running right now — what restarting it would destroy.
     *
     * Optional because a daemon predating the field omits it, and the distinction is load-bearing
     * rather than cosmetic: `undefined` means *unknown* and keeps the restart confirmation, where
     * `0` skips it. An older daemon is exactly the one the update prompt appears for, so reading
     * absence as zero would make the first update the one that silently kills live work. See
     * `daemonVersionSkew` and the protocol field's own note in `packages/protocol/src/events.ts`.
     */
    activeSessions?: number;
  };
  error?: {
    kind: string;
    message: string;
    hint?: string;
    logTail?: string[];
    /** Present for `port-in-use`: who actually holds it, so the UI need not parse `message`. */
    conflict?: { pid: number; processName?: string; port: number };
  };
  /** Set when the daemon's protocol version differs from the app's. */
  skew?: { daemonProtocol: string; appProtocol: string };
}

/**
 * `cadre daemon mirror`'s answer — whether this machine's daemon adopts Claude and Codex
 * conversations a human started in their own terminal.
 *
 * The setting lives in `config.json` and is read **once, when a daemon boots**, so nothing here
 * describes a running daemon: `enabled` is what the next one will do. The UI says so rather than
 * implying the switch reaches a live process.
 */
export interface MirrorSetting {
  /** The effective value. `true` when the key is absent, because mirroring is on by default. */
  enabled: boolean;
  /** Whether `mirror.enabled` is written in the file, as opposed to defaulted. */
  explicit: boolean;
  /** The file the value came from, for a user who wants to see or edit it. */
  file: string;
  /** Only on a write: whether the effective value actually changed. */
  changed?: boolean;
}

export interface SandboxStatus {
  enabled: boolean;
  ready: boolean;
  runtime?: string | null;
  reason?: string | null;
  windowsSetupRequired?: boolean;
}

/**
 * What `cadre machine add --json` answers: this machine's new relay identity.
 *
 * `bindingWritten` is deliberately **not** `restartRequired`. Whether the *running* daemon has picked
 * the binding up is a question about a process the CLI cannot see, so it reports what it did to disk
 * and the caller compares `bindingId` against the daemon's own `bindings` — the only place that answer
 * lives. `false` means the binding was already there, which is what a second click looks like.
 */
export interface MachineAdded {
  machineId: string;
  workspaceId: string;
  bindingId: string;
  name: string;
  /** The workspace membership the redemption created or confirmed; `null` when the relay said none. */
  membership: { userId: string; role: string } | null;
  bindingWritten: boolean;
}

/**
 * What the webview asks for when enrolling this machine.
 *
 * `authKey` is the member path: someone who cannot mint (owner-or-admin only) was handed a key and
 * pasted it. It travels to the CLI on **stdin** and never reaches a command line — see `enroll.rs`.
 * When it is present, `workspaceId` is redundant: the key carries the workspace the relay will use.
 */
export interface MachineAddInput {
  relayUrl: string;
  workspaceId?: string;
  /** Defaults to this machine's hostname, which is what the CLI does when it is absent. */
  name?: string;
  authKey?: string;
  /** Explicit machine-owner consent to enrol into a trusted-relay workspace (#981). */
  trustRelay?: boolean;
}

export interface LocalDaemon {
  /** Where the `cadre` binary was found, and the state dir both app and CLI agree on. */
  paths(): Promise<{ nativeCli: string | null; stateDir: string; isDev: boolean; osUser?: string | null }>;
  status(port?: number): Promise<DaemonStatus>;
  start(port?: number): Promise<DaemonStatus>;
  stop(port?: number): Promise<DaemonStatus>;
  logs(lines?: number): Promise<string[]>;
  /** Open the state dir (or a file inside it) in the OS file manager. Refused for other paths. */
  reveal(path: string): Promise<void>;
  /**
   * The local daemon's loopback capability token for `url`, or `null` (#746).
   *
   * The daemon requires it in `client.hello` by default and it lives in `daemon.lock`, which the
   * page cannot read. The host returns it only when `url` is a `ws://` loopback address on the port
   * that lock records, so an arbitrary `daemonUrl` - a user setting - is never handed this user's
   * capability. `null` covers "no daemon", "no lock" and "not that daemon" alike, and every one of
   * them dials without a token and is refused by a daemon that wants one.
   *
   * The lock's boot nonce comes with it (#995 §1): the transport hands the token only to a listener
   * that proves it holds it, and the nonce is how a daemon that predates that proof is recognised.
   */
  loopbackToken(url: string): Promise<LoopbackCredentials | null>;
  /** Read the mirror switch. Works with no daemon running - it is a file, not a process. */
  mirror(): Promise<MirrorSetting>;
  /** Write it. Rejects rather than reporting success when the engine refuses the write. */
  setMirror(enabled: boolean): Promise<MirrorSetting>;
  /** Read whether the agent process sandbox is available on this machine. */
  sandbox?(): Promise<SandboxStatus>;
  /** Read the persisted output from the last elevated sandbox setup/removal command. */
  sandboxLogs?(): Promise<string>;
  /** Run the one-time elevated Windows sandbox setup, returning any CLI output for the UI log. */
  setupSandbox?(): Promise<string | void>;
  /** Remove the shared Windows sandbox account and network filters through UAC. */
  uninstallSandbox?(): Promise<string | void>;
  /**
   * Enrol this machine on a relay so the user's own hardware appears in the workspace roster (#51).
   *
   * Not a `cadre_exec` call, and it cannot be one: enrolment mints a workspace auth key and redeems
   * it, and a key on a command line is readable by every other process on the machine. The host
   * command runs both halves inside one `cadre` process instead. `argv.rs` is untouched by this — it
   * still refuses `login` for anything the page asks for directly.
   *
   * **Rejects** rather than resolving with an error shape, unlike the status calls: there is no
   * "failed enrolment" state worth rendering as a machine, and the CLI's own sentence (which names
   * the role gate when the user may not mint) is what the caller should show.
   */
  machineAdd(input: MachineAddInput): Promise<MachineAdded>;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parseJson<T>(result: ExecResult, what: string): T {
  if (result.timedOut) throw new Error(`${what} timed out`);

  const out = tryParse(result.stdout.trim());
  if (out !== undefined) return out as T;

  // A failing verb prints its `{ error: … }` body to stderr and exits non-zero, so the structured
  // diagnosis lives there, not in stdout. Returning it keeps `state: "failed"` reachable as a value
  // instead of forcing every caller to reconstruct a status from a thrown string.
  const err = tryParse(result.stderr.trim());
  if (err !== undefined && typeof err === "object" && err !== null && "error" in err) {
    return err as T;
  }

  const detail = result.stderr.trim() || result.stdout.trim();
  throw new Error(detail ? `${what} failed: ${detail.slice(0, 400)}` : `${what} produced no output`);
}

export function createTauriLocalDaemon(): LocalDaemon {
  const invoke = async <T>(cmd: string, args: Record<string, unknown>): Promise<T> => {
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    return tauriInvoke<T>(cmd, args);
  };

  const exec = async (args: string[], timeoutMs?: number): Promise<ExecResult> =>
    invoke<ExecResult>("cadre_exec", { args, timeoutMs });

  const successful = async (args: string[], what: string, timeoutMs?: number): Promise<ExecResult> => {
    const result = await exec(args, timeoutMs);
    if (result.timedOut) throw new Error(`${what} timed out`);
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `${what} failed`);
    }
    return result;
  };

  const portArgs = (port?: number) => (port === undefined ? [] : ["--port", String(port)]);

  // Every verb is asked for --json; the human-readable form exists for the terminal, not for us.
  const statusLike = async (verb: string, port?: number, timeoutMs?: number): Promise<DaemonStatus> => {
    const parsed = parseJson<Partial<DaemonStatus>>(
      await exec(["daemon", verb, ...portArgs(port), "--json"], timeoutMs),
      `daemon ${verb}`,
    );
    // A stderr-derived body is just `{ error }` — it never restates the state or the URL it was
    // asked about, so fill both in rather than handing callers a partial status.
    return {
      ...parsed,
      state: parsed.state ?? (parsed.error ? "failed" : "stopped"),
      url: parsed.url ?? (port === undefined ? "" : `ws://127.0.0.1:${port}`),
    } as DaemonStatus;
  };

  return {
    async paths() {
      return invoke("cadre_paths", {});
    },
    status(port) {
      return statusLike("status", port);
    },
    start(port) {
      // Starting spawns a process and then polls until it answers, so it needs longer than a status.
      return statusLike("start", port, 60_000);
    },
    stop(port) {
      return statusLike("stop", port, 30_000);
    },
    async logs(lines) {
      const args = ["daemon", "logs", "--json", ...(lines === undefined ? [] : ["--lines", String(lines)])];
      const parsed = parseJson<{ lines?: string[] }>(await exec(args), "daemon logs");
      return parsed.lines ?? [];
    },
    async reveal(path) {
      await invoke("reveal_path", { path });
    },
    async loopbackToken(url) {
      // Deliberately not routed through `parseJson`: a missing lock is `Ok(None)` on the Rust side,
      // and that is a normal answer here, not a failure to render.
      return invoke<LoopbackCredentials | null>("cadre_loopback_token", { url });
    },
    mirror() {
      return readMirror([]);
    },
    setMirror(enabled) {
      return readMirror([enabled ? "on" : "off"]);
    },
    async sandbox() {
      return parseJson<SandboxStatus>(await exec(["sandbox", "status", "--json"]), "sandbox status");
    },
    async sandboxLogs() {
      return invoke<string>("cadre_sandbox_logs", {});
    },
    async setupSandbox() {
      const result = await successful(["sandbox", "setup"], "sandbox setup", 180_000);
      return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") || undefined;
    },
    async uninstallSandbox() {
      const result = await successful(["sandbox", "uninstall"], "sandbox uninstall", 180_000);
      return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") || undefined;
    },
    async machineAdd(input) {
      // `invoke` rejects with the command's `Err` string, which is the CLI's own stderr sentence -- so
      // a refusal ("you must be an owner or admin ...") surfaces as written rather than as an exit code.
      const body = await invoke<string>("cadre_machine_add", {
        relayUrl: input.relayUrl,
        workspaceId: input.workspaceId ?? null,
        name: input.name ?? null,
        authKey: input.authKey ?? null,
        trustRelay: input.trustRelay ?? false,
      });
      const parsed = tryParse(body.trim());
      if (parsed === undefined || typeof parsed !== "object" || parsed === null) {
        throw new Error(`adding this machine produced no result: ${body.slice(0, 200)}`);
      }
      return parsed as MachineAdded;
    },
  };

  /**
   * Both mirror calls, because they are the same round trip with one extra word: the engine reports
   * the setting it ends up with either way, so a write needs no separate read to refresh the UI.
   *
   * `parseJson` returns a stderr-derived `{ error }` body rather than throwing, which is right for a
   * status (a failure *is* a daemon state) and wrong here - a refused write that resolved would put
   * the value the user asked for on screen while the file still says the old one. So the shape is
   * checked and a failure is re-thrown with the engine's own sentence.
   */
  async function readMirror(state: string[]): Promise<MirrorSetting> {
    const parsed = parseJson<Partial<MirrorSetting> & { error?: { message?: string } }>(
      await exec(["daemon", "mirror", ...state, "--json"]),
      "daemon mirror",
    );
    if (parsed.error !== undefined || typeof parsed.enabled !== "boolean") {
      throw new Error(parsed.error?.message ?? "daemon mirror answered no setting");
    }
    return {
      enabled: parsed.enabled,
      explicit: parsed.explicit === true,
      file: parsed.file ?? "",
      ...(parsed.changed === undefined ? {} : { changed: parsed.changed }),
    };
  }
}
