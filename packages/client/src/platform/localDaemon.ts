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

/** Mirrors the engine's `DaemonErrorKind`. Kept as a string union so an unknown kind still renders. */
export type DaemonStatusState = "running" | "stopped" | "starting" | "failed";

export interface DaemonStatus {
  state: DaemonStatusState;
  url: string;
  canStart?: boolean;
  /**
   * False for a daemon this app session did not start — notably one a contributor launched with
   * `cadre up`. The UI must not offer Stop for those; it shows where to stop it instead.
   */
  canStop?: boolean;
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
     * The Node the daemon spawns **Node-based adapters** with, or `DAEMON_NODE_VERSION_NONE` when
     * it spawns none — never the daemon's own runtime, which is `cadreVersion`. `cadred` is a Rust
     * binary that launches `claude`/`codex` directly, so in practice this is the sentinel.
     */
    nodeVersion: string;
    capabilities: string[];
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

export interface LocalDaemon {
  /** Where the `cadre` binary was found, and the state dir both app and CLI agree on. */
  paths(): Promise<{ nativeCli: string | null; stateDir: string; isDev: boolean }>;
  status(port?: number): Promise<DaemonStatus>;
  start(port?: number): Promise<DaemonStatus>;
  stop(port?: number): Promise<DaemonStatus>;
  logs(lines?: number): Promise<string[]>;
  /** Open the state dir (or a file inside it) in the OS file manager. Refused for other paths. */
  reveal(path: string): Promise<void>;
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
  };
}
