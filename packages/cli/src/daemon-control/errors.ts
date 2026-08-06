/**
 * The closed set of daemon start/stop failures, their exit codes and their hint copy
 * (bundled-daemon design §7.9, §8.4). `kind` is what a GUI maps to copy; a raw stack trace is
 * never surfaced to a user.
 */
export type DaemonErrorKind =
  | "node-missing"
  | "node-too-old"
  | "port-in-use"
  | "already-running"
  | "state-dir-locked"
  | "engine-missing"
  | "config-unreadable"
  | "crash-on-start"
  | "version-skew";

/** §7.9: `0` ok · `1` other · `2` usage · `3` already-running · `4` port-in-use ·
 *  `5` runtime-unsupported (`node-missing`/`node-too-old`) · `9` state-dir-locked. */
export const EXIT_OK = 0;
export const EXIT_OTHER = 1;
export const EXIT_USAGE = 2;
export const EXIT_ALREADY_RUNNING = 3;
export const EXIT_PORT_IN_USE = 4;
export const EXIT_RUNTIME_UNSUPPORTED = 5;
export const EXIT_STATE_DIR_LOCKED = 9;

export const EXIT_CODE_FOR_KIND: Record<DaemonErrorKind, number> = {
  "node-missing": EXIT_RUNTIME_UNSUPPORTED,
  "node-too-old": EXIT_RUNTIME_UNSUPPORTED,
  "port-in-use": EXIT_PORT_IN_USE,
  "already-running": EXIT_ALREADY_RUNNING,
  "state-dir-locked": EXIT_STATE_DIR_LOCKED,
  "engine-missing": EXIT_OTHER,
  "config-unreadable": EXIT_OTHER,
  "crash-on-start": EXIT_OTHER,
  "version-skew": EXIT_OTHER,
};

const HINTS: Record<DaemonErrorKind, string> = {
  "node-missing": "Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable.",
  "node-too-old": "Upgrade to Node.js 22 or newer, or set CADRE_NODE to a newer node executable.",
  "port-in-use": "Change the daemon port (`cadre up --port <n>`) or stop whatever holds it.",
  "already-running": "Connect to the running daemon, or stop it with `cadre daemon stop`.",
  "state-dir-locked": "Stop it first (`cadre daemon stop`), or connect to it.",
  "engine-missing": "Reinstall CADRE, or run `pnpm -r build` in a development checkout.",
  "config-unreadable": "Fix or remove the offending file, then start the daemon again.",
  "crash-on-start": "Check the daemon log for the failure that follows the last start banner.",
  "version-skew": "Restart the daemon so its protocol version matches the app's.",
};

export function hintFor(kind: DaemonErrorKind): string {
  return HINTS[kind];
}

/** Who holds a port that is not a CADRE daemon (§7.7). Copy for the user, never a decision input. */
export interface PortConflict {
  pid: number;
  processName: string;
  port: number;
}

/**
 * The structured escapes for the cases where copy needs data interpolated into it (§10.1). Kept out
 * of the message so no caller ever has to parse one.
 */
export interface DaemonErrorDetails {
  logTail?: string[];
  conflict?: PortConflict;
}

/** A failure with a user-facing classification, so callers never have to parse a message. */
export class DaemonStartError extends Error {
  constructor(
    readonly kind: DaemonErrorKind,
    message: string,
    readonly hint: string = hintFor(kind),
    readonly details: DaemonErrorDetails = {},
  ) {
    super(message);
    this.name = "DaemonStartError";
  }

  get exitCode(): number {
    return EXIT_CODE_FOR_KIND[this.kind];
  }
}

/**
 * Failures of the *control verbs* rather than of a start. Deliberately **outside**
 * {@link DaemonErrorKind}: that enum is the closed set §10.1 hands to the client for rendering a
 * daemon's state, and "you may not stop this one" is not a state a daemon can be in.
 */
export type DaemonControlErrorKind =
  | "not-stoppable"
  | "not-running"
  /** The platform mechanism refused the registration (§11) — never a state a daemon is in. */
  | "autostart-failed"
  | "autostart-unsupported";

export class DaemonControlError extends Error {
  constructor(
    readonly kind: DaemonControlErrorKind,
    message: string,
    readonly hint: string,
    readonly exitCode: number = EXIT_OTHER,
  ) {
    super(message);
    this.name = "DaemonControlError";
  }
}

/** One shape for the `{ "error": { kind, message, hint } }` contract every verb owes (§7.9). */
export interface DescribedFailure {
  kind: DaemonErrorKind | DaemonControlErrorKind | "unknown";
  message: string;
  hint: string;
  exitCode: number;
  details?: DaemonErrorDetails;
}

export function describeFailure(err: unknown): DescribedFailure {
  if (err instanceof DaemonStartError) {
    return { kind: err.kind, message: err.message, hint: err.hint, exitCode: err.exitCode, details: err.details };
  }
  if (err instanceof DaemonControlError) {
    return { kind: err.kind, message: err.message, hint: err.hint, exitCode: err.exitCode };
  }
  if (isClassifiedDaemonError(err)) {
    return { kind: err.kind, message: err.message, hint: err.hint, exitCode: EXIT_CODE_FOR_KIND[err.kind] };
  }
  return {
    kind: "unknown",
    message: err instanceof Error ? err.message : String(err),
    hint: "",
    exitCode: EXIT_OTHER,
  };
}

/** True for anything that already carries a `DaemonErrorKind` — including `DaemonLockHeldError`. */
export function isClassifiedDaemonError(err: unknown): err is { kind: DaemonErrorKind; message: string; hint: string } {
  if (typeof err !== "object" || err === null) return false;
  const candidate = err as { kind?: unknown; hint?: unknown; message?: unknown };
  return typeof candidate.kind === "string"
    && candidate.kind in EXIT_CODE_FOR_KIND
    && typeof candidate.hint === "string"
    && typeof candidate.message === "string";
}

/** Map an arbitrary start failure onto the closed enum. */
export function classifyStartFailure(err: unknown): { kind: DaemonErrorKind; message: string; hint: string } {
  if (isClassifiedDaemonError(err)) return { kind: err.kind, message: err.message, hint: err.hint };
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === "EADDRINUSE") {
    return {
      kind: "port-in-use",
      message,
      hint: hintFor("port-in-use"),
    };
  }
  return { kind: "crash-on-start", message, hint: hintFor("crash-on-start") };
}
