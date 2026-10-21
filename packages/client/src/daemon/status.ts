/**
 * Reading a `DaemonStatus` (bundled-daemon design 7.2, 7.5, 8.4).
 *
 * Everything here is pure and synchronous: the engine owns every decision that needs the
 * filesystem, a lock or a process, and this module only decides what the UI may *offer* for a
 * status the engine already classified. No copy for a failure lives here either - `message` and
 * `hint` are pass-through text the engine owns (10.1) and this app never parses or rewrites.
 */

import { PROTOCOL_VERSION } from "@cadre/protocol";
import { APP_BUILD, BUILD_VERSION, type BuildStamp } from "../platform/buildVersion.js";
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
 * A CADRE daemon that holds its port and has stopped answering (#1368).
 *
 * The engine classifies this (`unresponsive`); before it did, the same daemon was reported as a
 * stranger on the port - "which is not a CADRE daemon" - and nothing in the app could get past it.
 */
export function isUnresponsive(status: DaemonStatus | null): boolean {
  return status?.state === "failed" && status.error?.kind === "unresponsive";
}

/**
 * Restart is offered wherever Stop is, and for a daemon that has stopped answering: `daemon stop`
 * ends one of those now, so stop-then-start is the way back from it without a task manager.
 */
export function canOfferRestart(status: DaemonStatus | null): boolean {
  return canOfferStop(status) || isUnresponsive(status);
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

/** What {@link daemonVersionSkew} reports, and everything the prompt's copy needs. */
export interface DaemonVersionSkew {
  /** The `cadre` version **this app ships**, i.e. the one now sitting on disk. */
  expected: string;
  /** The version of the daemon actually running. */
  actual: string;
  /**
   * How many sessions restarting it would kill, or `undefined` when the daemon does not say.
   *
   * `undefined` is not zero and must never be rendered as one: a daemon old enough to predate the
   * field is exactly the daemon this prompt appears for, so the unknown case is the *common* case
   * on the first update, not an edge. See the protocol field's own note.
   */
  activeSessions: number | undefined;
}

/**
 * The daemon on this machine is **older than the `cadre` binary this app just installed**.
 *
 * This is the state an app update deliberately leaves behind. The installer replaces `cadre.exe` on
 * disk and never restarts the daemon, because stopping it kills every running agent session and
 * nothing adopts them back — so the app lands in skew on purpose and asks the user to clear it when
 * it suits them. See `docs/superpowers/specs/2026-08-29-client-auto-update-design.md` §4.
 *
 * # Why this is a third skew function and not a tweak to the other two
 *
 * The three answer different questions and fire at different times.
 *
 * - {@link protocolSkew} compares `protocolVersion`: *can these two talk at all*. A 4426 refusal.
 * - {@link engineBuildSkew} compares git commits: *is the engine missing code the app has*. It is
 *   the development-time signal, and it exists precisely because neither version string moves.
 * - This compares `cadreVersion`: *is there a released version the user should be running*.
 *
 * That last one detects nothing today, and saying so is the honest description: `cadreVersion` has
 * been a static `0.1.0` in every build ever made. It becomes meaningful the moment releases start
 * bumping it, which is what the updater this was written for does — the app updates to 0.2.0,
 * carries a 0.2.0 `cadre.exe` to disk, and the 0.1.0 daemon still running is what this reports.
 * Until then it is correctly silent, and `engineBuildSkew` remains the signal that fires in a
 * checkout.
 *
 * # When it stays silent
 *
 * - **Not running.** Nothing to be out of date.
 * - **The app has no real version** (`"dev"`, from a bundle built outside Vite). Comparing a
 *   sentinel against a semver would fire on every dev build forever.
 * - **The daemon does not say**, which no daemon in this codebase does, but absence has meant "did
 *   not answer" everywhere else here and reading it as "old" would be a new and worse convention.
 * - **They match**, the ordinary case.
 *
 * A daemon *newer* than the app deliberately still reports. That is not the update case — it is a
 * CLI updated on its own, or a developer's build — but the two halves disagreeing is the fact worth
 * surfacing either way, and the remedy offered (restart onto the binary this app ships) is correct
 * in both directions. Guessing which direction the user meant would be the error.
 */
export function daemonVersionSkew(
  status: DaemonStatus | null,
  appVersion: string = BUILD_VERSION,
): DaemonVersionSkew | undefined {
  if (status?.state !== "running") return undefined;
  if (appVersion === "" || appVersion === "dev") return undefined;
  const actual = status.info?.cadreVersion;
  if (actual === undefined || actual === appVersion) return undefined;
  return { expected: appVersion, actual, activeSessions: status.info?.activeSessions };
}

/** What a restart would cost, as the confirmation step needs to phrase it. */
export type RestartCost =
  | { kind: "none" }
  | { kind: "known"; count: number }
  | { kind: "unknown" };

/**
 * What restarting this daemon would destroy.
 *
 * # Why there is no "skip the confirmation" case
 *
 * An earlier version of this returned a boolean and let a reported `0` restart immediately. That was
 * wrong, and an independent review caught it: `activeSessions` arrives on the status poll, which runs
 * every {@link DAEMON_POLL_INTERVAL_MS} — so a `0` on screen is up to ten seconds old, and a session
 * started inside that window would be killed by a click that never mentioned it. A stale zero is not
 * *positive evidence* that nothing will be lost, and positive evidence is the standard a destructive
 * action has to meet.
 *
 * Re-probing on click was the other candidate and is not better: it narrows the window without
 * closing it, and it makes the button's behaviour depend on a network round trip. Confirming
 * unconditionally closes it outright, and costs one click on an action taken once per release.
 *
 * So this reports the *cost* and the caller always confirms. `none` still earns its own case — the
 * confirmation that says "nothing is running" is the one a user can accept instantly, and it is the
 * honest thing to show when the answer really is zero.
 */
export function restartCost(skew: DaemonVersionSkew): RestartCost {
  if (skew.activeSessions === undefined) return { kind: "unknown" };
  if (skew.activeSessions === 0) return { kind: "none" };
  return { kind: "known", count: skew.activeSessions };
}

/** What {@link engineBuildSkew} reports, and everything the copy needs. */
export interface EngineBuildSkew {
  engineCommit: string;
  engineCommittedAt: string;
  appCommit: string;
}

/**
 * The engine on this machine is running code **older than the app's own build** (#451).
 *
 * # Why this cannot be `protocolSkew` with different fields
 *
 * `protocolVersion` is `0.1.0` and has never been bumped; neither has `cadreVersion`. So the skew
 * check above detects a wire-format change that has not happened yet, while the failure people
 * actually hit — an engine built before the feature they are looking for merged — moves neither
 * string. A feature was reported "missing" five times in one session for precisely this reason.
 * `build` is the first field on `daemon.info.result` that differs between two builds at all.
 *
 * # Why a remote daemon cannot trip it
 *
 * On another machine over the relay, a different build is *normal*, and a warning that fires all
 * day in multi-machine use is worse than silence — it trains people to ignore the surface. The
 * defence is structural rather than a condition to get wrong: `DaemonStatus` is
 * `cadre daemon status --json`, a loopback probe of a process on this machine, and `daemon.info` is
 * not answered for a relayed client at all (see the field's own note in `packages/protocol`).
 * Nothing carrying a build stamp crosses the relay, so there is no remote value here to compare.
 *
 * # Why almost every branch is silence
 *
 * - **Either side names no revision.** An engine older than the field says nothing, and so does a
 *   release built from a source tarball with no git to ask. Absence is "did not say", never "old";
 *   reading it as old would warn forever on every such install with no action that could clear it.
 * - **Same commit.** The identity, whatever the timestamps say — an amended or rebased commit date
 *   is not a different build.
 * - **The engine is newer.** The ordinary shape of a machine where the CLI was updated more
 *   recently than the app was packaged. The protocol degrades in that direction on purpose: unknown
 *   fields are dropped and open enums fall back, so an app talking to a newer engine loses nothing
 *   it knows how to ask for. Only the older direction silently withholds a feature.
 * - **A timestamp that will not parse.** An unorderable stamp is an unanswerable question, and
 *   guessing is how skew resurfaces later as an unrelated symptom.
 *
 * Instants, not strings: `git log --format=%cI` emits the committer's local offset, so two stamps
 * minutes apart can sort the wrong way lexicographically.
 *
 * # The two ways this can be wrong, stated because neither is worth fixing here
 *
 * Both were raised in review, and both are accepted rather than overlooked.
 *
 * - **A commit date is not a proof of causal order.** `%cI` is the *committer* date, which is the
 *   right half to read and is why the usual suspects do not reproduce — `git rebase`, `git
 *   cherry-pick` and `git am` all reset it to now, so a replayed commit sorts after what it was
 *   replayed onto. What is left is a machine with a wrong clock, or
 *   `rebase --committer-date-is-author-date`. Rare, and the cost is one dismissible suggestion to
 *   restart something that is already current.
 * - **Uncommitted work is invisible.** Both stamps are `git log -1`, so an engine built from a
 *   dirty tree is described by the commit underneath it. That is *usually* still the right answer —
 *   an engine whose base commit is behind the app really is missing everything in between — and the
 *   alternative, suppressing the warning whenever either side is dirty, would silence the honest
 *   majority of that population to spare the minority who hand-applied the very change in question.
 *
 * Neither is load-bearing, because nothing is gated on this. The worst outcome of either is a
 * suggestion to restart a daemon, which is safe, cheap and dismissible.
 */
export function engineBuildSkew(
  status: DaemonStatus | null,
  app: BuildStamp | null = APP_BUILD,
): EngineBuildSkew | undefined {
  if (status?.state !== "running") return undefined;
  const engine = status.info?.build;
  if (engine === undefined || app === null) return undefined;
  if (engine.commit === app.commit) return undefined;
  const engineAt = Date.parse(engine.committedAt);
  const appAt = Date.parse(app.committedAt);
  if (Number.isNaN(engineAt) || Number.isNaN(appAt)) return undefined;
  if (engineAt >= appAt) return undefined;
  return {
    engineCommit: engine.commit,
    engineCommittedAt: engine.committedAt,
    appCommit: app.commit,
  };
}

/** 8.4's `version-skew` copy, with the tail that depends on whether the app may restart it. */
export function skewNote(skew: { expected: string; actual: string }): string {
  // The second half used to be "restart it where you started it", for a daemon the app was not
  // allowed to restart. It is allowed to restart any of them now, so the remedy is here and the
  // sentence that sent the reader elsewhere is gone with the rule that required it.
  return `This daemon speaks protocol ${skew.actual}; the app expects ${skew.expected}. Restart it to match.`;
}
