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
    cadreVersion: string;
    protocolVersion: string;
    nodeVersion: string;
    capabilities: string[];
  };
  error?: { kind: string; message: string; hint?: string; logTail?: string[] };
}

export interface LocalDaemon {
  /** Where the engine was found, and the state dir both app and CLI agree on. */
  paths(): Promise<{ engineEntry: string | null; stateDir: string; isDev: boolean }>;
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

function parseJson<T>(result: ExecResult, what: string): T {
  if (result.timedOut) throw new Error(`${what} timed out`);
  const text = result.stdout.trim();
  if (!text) {
    // A verb that printed nothing failed before it could produce JSON; stderr is the only clue.
    throw new Error(result.stderr.trim() || `${what} produced no output`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what} produced output that is not JSON: ${text.slice(0, 200)}`);
  }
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
  const statusLike = async (verb: string, port?: number, timeoutMs?: number): Promise<DaemonStatus> =>
    parseJson<DaemonStatus>(await exec(["daemon", verb, ...portArgs(port), "--json"], timeoutMs), `daemon ${verb}`);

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
