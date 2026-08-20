/**
 * Enrolling *this* machine on the relay the window is looking at (#51).
 *
 * # The problem this answers
 *
 * Signing in registers a **credential**. A **machine** is a separate relay row, created by redeeming a
 * workspace auth key, and it produces a *binding* — one `(relayUrl, machineId, keypair, workspaceId)`
 * tuple in the daemon's config directory. Nothing in the GUI ever created one, so a user who joined a
 * server and a workspace saw an empty roster and no way to add the box they were sitting at.
 *
 * # Why a binding on disk is not a machine on the roster
 *
 * `cadred` reads `bindings/` **once, when it boots** (`crates/cadred/src/daemon.rs`), so a binding
 * written under a running daemon is inert until that daemon restarts. Every function here exists to
 * keep those two facts apart: what the config directory says, and what the process is actually doing.
 * The daemon's own `bindings` (via `daemon.info`, which `cadre daemon status --json` embeds) is the
 * only honest answer to the second, which is why it — and not the enrolment's own success — is what
 * decides whether a restart is owed.
 *
 * These are pure functions over a {@link DaemonStatus}; the hook that calls them is
 * `useEnrolThisMachine.ts`.
 */

import type { DaemonStatus, MachineAdded } from "../platform/localDaemon.js";

/** The relay and workspace an enrolment would target. */
export interface EnrolmentTarget {
  relayUrl: string;
  /**
   * Absent for a relay whose workspace the client cannot name yet. The enrolment still works — the
   * CLI resolves the one workspace the user manages — so this is a hint, not a requirement.
   */
  workspaceId?: string;
}

/**
 * Whether two relay URLs name the same relay, ignoring a trailing slash.
 *
 * The same rule as `same_relay` in `crates/cadre-cli/src/verbs/machine_verb.rs`, and it has to be:
 * the binding stores whatever URL the enrolment used, the client holds whatever the membership was
 * saved with, and `https://relay.test` against `https://relay.test/` deciding they are two relays is
 * how a machine gets enrolled twice.
 */
export function sameRelay(a: string, b: string): boolean {
  const strip = (url: string) => (url.endsWith("/") ? url.slice(0, -1) : url);
  return strip(a) === strip(b);
}

/**
 * Whether one binding serves a target.
 *
 * A binding with no `workspaceId` matches every workspace on its relay, which is the same rule
 * `machineForWorkspace` applies to roster rows and for the same reason: a single-workspace relay
 * scopes nothing, and treating silence as a mismatch would offer to enrol a machine that is already
 * there.
 */
function servesTarget(
  binding: { relayUrl: string; workspaceId?: string },
  target: EnrolmentTarget,
): boolean {
  if (!sameRelay(binding.relayUrl, target.relayUrl)) return false;
  return (
    target.workspaceId === undefined
    || binding.workspaceId === undefined
    || binding.workspaceId === target.workspaceId
  );
}

/**
 * What the **running** daemon says about a target.
 *
 * `"unknown"` is a first-class answer and the whole reason this returns three values rather than a
 * boolean. Before the first probe settles, and for a daemon old enough not to report its bindings,
 * the client does not know — and a caller that read that as `"unbound"` would offer to enrol a
 * machine that is already enrolled, which creates a *second* relay row for the same box.
 *
 * A daemon that is not running is `"unbound"` rather than `"unknown"`: it is carrying no uplink at
 * all, which is a fact rather than an absence of one.
 */
export function bindingState(
  status: DaemonStatus | null,
  target: EnrolmentTarget,
): "bound" | "unbound" | "unknown" {
  if (status === null) return "unknown";
  if (status.state !== "running") return "unbound";
  const bindings = status.info?.bindings;
  if (bindings === undefined) return "unknown";
  return bindings.some((binding) => servesTarget(binding, target)) ? "bound" : "unbound";
}

/**
 * Whether the daemon has to (re)start before an enrolment's uplink comes up.
 *
 * Keyed on the **binding id** rather than on `MachineAdded.bindingWritten`, because those answer
 * different questions. `bindingWritten: false` means the binding was already on disk, which is what a
 * second click looks like — and a binding written by a *first* click that was never followed by a
 * restart is also already on disk. Only the running daemon's own list can tell those apart.
 *
 * A daemon that is **not running** owes one too: it is carrying no uplink at all, so the enrolment
 * stays inert until something boots. *How* — a start or a restart — is the caller's, because the two
 * are gated differently (`canOfferStart` against `canOfferStop`); this only says one is owed.
 *
 * `null` — no probe has settled — owes one as well, which is the opposite of what {@link bindingState}
 * does with the same value, deliberately. The two are asked at opposite ends of the act: `bindingState`
 * decides whether to *offer* an enrolment, where a wrong guess mints a second relay row for one box, so
 * it says `"unknown"` and offers nothing. This is asked *after* a redemption already succeeded, so
 * there is no second row left to risk — only the question of whether anything picked the binding up,
 * and nothing here says anything did. The cost of the conservative answer is the same one the
 * bindings-absent branch below already accepts: a restart offered that was not needed, against a
 * machine that silently never comes online. `WorkspaceDialog`'s pasted-key path reaches exactly this
 * state, because a paste does not wait for the daemon probe.
 */
export function restartOwed(status: DaemonStatus | null, added: MachineAdded): boolean {
  if (status === null) return true;
  if (status.state !== "running") return true;
  const bindings = status.info?.bindings;
  // An older daemon that reports no bindings cannot be checked, so assume the uplink is missing: the
  // cost is an offered restart that was not needed, against a machine that never comes online.
  if (bindings === undefined) return true;
  return !bindings.some((binding) => binding.bindingId === added.bindingId);
}

/**
 * Whether a restart may be taken silently, or has to be offered.
 *
 * The user's rule is "restart when idle, ask otherwise", and `"unknown"` counts as *asking*. There is
 * no zero-cost authoritative answer available here — `daemon.info` carries no session count, and in a
 * relay context this client is often not connected to its own daemon at all — so the only positive
 * evidence of idleness is a local context that has been *answered* and reports nothing running.
 * Anything else shows the banner.
 *
 * **"Connected" is not the same fact as "answered", and the difference is a whole round trip.**
 * `connectLocal` marks the context connected on the line *before* it sends `session.list`
 * (`controller.ts`), so a client that took an empty `sessions` map as idleness would take it during
 * the window where nothing has been asked — and a click landing there restarts the daemon through
 * whatever is running under it. `localSessionsListed` is the flag that closes that window; without
 * it this function reads silence as evidence, which is the one thing its own docstring forbids.
 *
 * Erring this way is deliberate: a needless click is an annoyance, and a silent restart through
 * somebody's running agent destroys work.
 */
export function mayRestartSilently(evidence: {
  /** Whether this client currently holds a connection to its own daemon. */
  localConnected: boolean;
  /**
   * Whether a roster has ever come back on that connection. See
   * {@link RelayContext.sessionsListed} — connected and unanswered is silence, not idleness.
   */
  localSessionsListed: boolean;
  /** Running sessions the local context knows about. Only meaningful when listed. */
  runningLocalSessions: number;
  /** A daemon that is not up has nothing to interrupt, so starting it is never destructive. */
  daemonRunning: boolean;
}): boolean {
  if (!evidence.daemonRunning) return true;
  return evidence.localConnected && evidence.localSessionsListed && evidence.runningLocalSessions === 0;
}
