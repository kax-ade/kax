/**
 * Reading a `DaemonStatus` (bundled-daemon design 7.2, 7.5, 8.4).
 *
 * Everything here is pure and synchronous: the engine owns every decision that needs the
 * filesystem, a lock or a process, and this module only decides what the UI may *offer* for a
 * status the engine already classified. No copy for a failure lives here either - `message` and
 * `hint` are pass-through text the engine owns (10.1) and this app never parses or rewrites.
 */

import { PROTOCOL_VERSION } from "@cadre/protocol";
import type { DaemonStatus } from "../platform/localDaemon.js";

/** 7.2: the app re-probes on this cadence while it is open. One number, used by one poller. */
export const DAEMON_POLL_INTERVAL_MS = 10_000;

/**
 * The port the app is about to dial, so the probe never reports on a different daemon than the one
 * `connectLocal` connects to. Absent when the URL names no explicit port - the engine then falls
 * back to its own default rather than being told a guess.
 */
export function daemonPortFromUrl(url: string): number | undefined {
  try {
    const port = new URL(url).port;
    if (port === "") return undefined;
    const parsed = Number(port);
    return Number.isInteger(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn a rejected `localDaemon` call into the `failed` status the panel renders.
 *
 * Every `cadre daemon <verb> --json` failure is printed to **stderr** as
 * `{ "error": { kind, message, hint, conflict?, logTail? } }` with a non-zero exit code, and
 * `platform.localDaemon` surfaces that as a rejection carrying the JSON text - so this is the only
 * path by which `state: "failed"` reaches the UI at all. Anything that is not that contract (a
 * webview with no Tauri host, a timeout) still renders, as its own message under kind `unknown`.
 */
export function daemonStatusFromError(err: unknown, url: string): DaemonStatus {
  const raw = err instanceof Error ? err.message : String(err);
  const described = describedFailure(raw);
  if (described) return { state: "failed", url, error: described };
  return { state: "failed", url, error: { kind: "unknown", message: raw } };
}

function describedFailure(raw: string): DaemonStatus["error"] | null {
  const start = raw.indexOf("{");
  if (start === -1) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  const error = (parsed as { error?: unknown })?.error;
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as { kind?: unknown; message?: unknown; hint?: unknown; logTail?: unknown };
  if (typeof candidate.kind !== "string" || typeof candidate.message !== "string") return null;
  return {
    kind: candidate.kind,
    message: candidate.message,
    ...(typeof candidate.hint === "string" && candidate.hint.length > 0 ? { hint: candidate.hint } : {}),
    ...(Array.isArray(candidate.logTail) ? { logTail: candidate.logTail.map(String) } : {}),
  };
}

/**
 * 7.7: a start is offered for "nothing is listening" and for nothing else. A port held by a
 * stranger is a conflict to report, never a reason to spawn a second daemon.
 */
export function canOfferStart(status: DaemonStatus | null): boolean {
  return status?.state === "stopped" && status.canStart !== false;
}

/**
 * D3/7.5: Stop is offered only for a running daemon the engine says **this** app session started.
 * A missing `canStop` is a refusal, not an unknown - the app never guesses its way into a stop.
 */
export function canOfferStop(status: DaemonStatus | null): boolean {
  return status?.state === "running" && status.canStop === true;
}

/**
 * Restore the stop rights the app earned but the engine cannot remember (D3/7.5).
 *
 * `canStop` answers "did *this session* start the daemon", and the engine decides it from a
 * `startedHere` set held in module state. Every engine call the app makes is a **new one-shot
 * process**, so that set is empty in all of them but the one that did the starting: `daemon start`
 * returns `canStop: true`, and the 10 s poll that follows returns `false` for the very same daemon.
 * Left alone, Stop and Restart appear when the user starts a daemon and vanish one poll later —
 * while `cadre daemon stop` would have worked throughout, being deliberately unrestricted (7.5).
 *
 * The app session is the thing with the right lifetime, so it keeps the nonces it started and
 * re-asserts them here. This grants nothing new: it re-states an authorisation the engine already
 * issued, for the same daemon boot, and only ever *adds* rights the engine granted once.
 *
 * `startedBy` is checked against an allowlist rather than excluding `foreground`. A daemon under an
 * OS supervisor reports a value this union does not name, and an unknown origin must not inherit
 * stop rights merely because the app once saw the nonce.
 */
export function adoptStopRights(status: DaemonStatus, owned: string | null): DaemonStatus {
  if (status.state !== "running" || status.canStop === true) return status;
  // One nonce, not a growing set: this hook manages a single daemon, so remembering every boot it
  // ever started only widens the window in which a stale identifier still matches.
  if (owned === null || owned === "") return status;
  const { nonce, startedBy } = status.info ?? {};
  if (nonce === undefined || nonce !== owned) return status;
  if (startedBy !== "app" && startedBy !== "cli") return status;
  return { ...status, canStop: true };
}

/**
 * 7.5: where to stop a daemon the app may not stop. `null` when this session owns it, so the
 * running-and-ours case stays quiet.
 */
export function daemonOriginNote(status: DaemonStatus | null): string | null {
  if (status?.state !== "running" || status.canStop === true) return null;
  const pid = status.info?.pid;
  const where = pid === undefined ? "" : `, pid ${pid}`;
  switch (status.info?.startedBy) {
    case "foreground":
      return `This daemon was started from a terminal (cadre up${where}) - stop it there.`;
    case "cli":
      return `This daemon was started from a terminal (cadre daemon start${where}) - stop it there.`;
    case "app":
      return `This daemon was started by an earlier CADRE session${where} - stop it with cadre daemon stop.`;
    default:
      return `This app did not start this daemon${where}, so it will not stop it.`;
  }
}

/**
 * 7.2 P3: the daemon outlives the app, so a version mismatch is normal rather than exceptional.
 * Computed here from `daemon.info`'s `protocolVersion` because the status contract carries the
 * version but not the comparison.
 */
export function protocolSkew(status: DaemonStatus | null): { expected: string; actual: string } | undefined {
  if (status?.state !== "running") return undefined;
  const actual = status.info?.protocolVersion;
  if (actual === undefined || actual === PROTOCOL_VERSION) return undefined;
  return { expected: PROTOCOL_VERSION, actual };
}

/** 8.4's `version-skew` copy, with the tail that depends on whether the app may restart it. */
export function skewNote(skew: { expected: string; actual: string }, canStop: boolean): string {
  return `This daemon speaks protocol ${skew.actual}; the app expects ${skew.expected}. `
    + (canStop ? "Restart it to match." : "Restart it to match - restart it where you started it.");
}
