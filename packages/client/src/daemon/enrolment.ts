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
 * # The daemon picks a new binding up on its own, so nothing here schedules a restart
 *
 * `cadred` used to read `bindings/` once, at boot, and this file used to carry the consequence: a
 * predicate deciding whether a restart could be taken silently, a banner for when it could not, and a
 * sentence telling people to run `cadre daemon restart`. All of it is gone. The daemon now watches
 * `bindings/` and reconciles — `crates/cadred/src/bindings.rs` — so writing a binding *is* bringing
 * the uplink up, and the flow is: enrol, binding written, uplink live, roster refreshed.
 *
 * What survives is the distinction that mattered underneath all of it: **what the config directory
 * says is not what the process is doing.** {@link bindingState} answers the second, off the daemon's
 * own `bindings` (via `daemon.info`, which `cadre daemon status --json` embeds), because that is the
 * only honest source — and it is what decides whether to *offer* an enrolment at all. A wrong guess
 * there mints a second machine row for one box, which is the one mistake with no undo: the relay
 * serves no machine-delete.
 *
 * These are pure functions over a {@link DaemonStatus}; the hook that calls them is
 * `useEnrolThisMachine.ts`.
 */

import type { DaemonStatus } from "../platform/localDaemon.js";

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
 *
 * # This is two of the three legs of the one-machine invariant
 *
 * The engine's rule is `(relayUrl, workspaceId, accountId)` —
 * `cadred::paths::binding_serves`, which is what actually *enforces* it, at the mint site. The third
 * leg is missing here because `DaemonBindingInfo` does not carry an account id: §7.3 keeps
 * `daemon.info` to ids and URLs, and adding one is a protocol change this does not make.
 *
 * The consequence is one-directional and safe. Without the account leg this matches **more** than the
 * engine does, so the row is offered *less* often than it strictly could be: a box another account on
 * this machine already enrolled reads as bound, and the second human has to use
 * `cadre machine add` rather than the button. That is the right way round — the mistake with no undo
 * is offering an enrolment that mints a second machine row, because the relay serves no
 * machine-delete.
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
