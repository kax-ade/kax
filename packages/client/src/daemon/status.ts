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
 * Stop is offered for **any** running daemon.
 *
 * This used to require `canStop`, i.e. "the engine says this app session started it" - D3's
 * adopt-never-kill rule, enforced at the protocol surface. That rule is withdrawn: the app is now as
 * unrestricted as `cadre daemon stop`, which has always stopped any daemon whose token it can read,
 * on the grounds that a user issuing an explicit order is entitled to be obeyed. The app runs as that
 * same user and reads that same token, so the distinction it was drawing was between two things the
 * OS considers identical.
 *
 * What the old rule bought, and what withdrawing it costs, stated because it is a real cost: Stop can
 * now end a `cadre up` somebody is watching in a terminal, and can stop a login-supervised daemon
 * that a supervisor will put straight back. Neither is hidden - {@link daemonOriginNote} still says
 * where a daemon came from, and says outright when stopping one will not make it stay stopped.
 */
export function canOfferStop(status: DaemonStatus | null): boolean {
  return status?.state === "running";
}


/**
 * Where a daemon this session did not start came from, and the one case where stopping it will not
 * make it stay stopped. `null` when this session started it, so the ordinary case stays quiet.
 *
 * These used to end in *"stop it there"* - an instruction, because the app would not do it. The app
 * will do it now, so the copy states the origin and gets out of the way. The `login` line is the
 * exception and is the reason this function still exists at all: a supervised daemon comes back, so
 * a Stop that appears to work and is undone seconds later needs saying in advance.
 */
export function daemonOriginNote(status: DaemonStatus | null): string | null {
  if (status?.state !== "running" || status.canStop === true) return null;
  const pid = status.info?.pid;
  const where = pid === undefined ? "" : `, pid ${pid}`;
  /*
   * Read as a bare string, because `login` is not in the union: a daemon under an OS supervisor
   * reports an origin the generated type does not name, and it is the one case here that changes what
   * a reader should expect from Stop. Comparing the raw value is what lets it be named rather than
   * swept into `default`.
   */
  switch (status.info?.startedBy as string | undefined) {
    case "foreground":
      return `This daemon was started from a terminal (cadre up${where}), which is watching it.`;
    case "cli":
      return `This daemon was started from a terminal (cadre daemon start${where}).`;
    case "app":
      return `This daemon was started by an earlier CADRE session${where}.`;
    case "login":
      return `This daemon starts at login and is supervised${where}, so stopping it will not keep it stopped - run cadre daemon disable for that.`;
    default:
      return `This app did not start this daemon${where}.`;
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
export function skewNote(skew: { expected: string; actual: string }): string {
  // The second half used to be "restart it where you started it", for a daemon the app was not
  // allowed to restart. It is allowed to restart any of them now, so the remedy is here and the
  // sentence that sent the reader elsewhere is gone with the rule that required it.
  return `This daemon speaks protocol ${skew.actual}; the app expects ${skew.expected}. Restart it to match.`;
}
