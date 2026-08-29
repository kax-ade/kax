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
 * # Identity is the directory, not the uplink
 *
 * This used to answer from the *running* daemon alone, and a daemon that was not running was
 * `"unbound"` — reasoning that it "is carrying no uplink at all, which is a fact rather than an
 * absence of one". True, and beside the point: the question here is not what the process is doing
 * but what this box is **enrolled as**, and a stopped daemon has not forgotten that. Its bindings
 * are sitting in `~/.cadre/bindings/`.
 *
 * The consequence was the mistake this file says has no undo. With the daemon down, `bindingState`
 * said `"unbound"` and the app offered to enrol a box that was already on the relay — drawn as a
 * phantom "This machine" row beside that same box's own, correctly-named row. Worse, the guard meant
 * to catch that (`enrolledMachineIds`, in `useEnrolThisMachine`) was derived from the *same* absent
 * `info.bindings`, so it was empty exactly when it was needed: the trigger and its guard shared one
 * blind spot.
 *
 * # A binding named by *either* source is a binding
 *
 * `"bound"` is asserted from both together, and the asymmetry is deliberate: a binding one source
 * names is positive evidence, while neither naming one is only the absence of it. Letting the
 * directory answer *alone* whenever it was reported would say `"unbound"` for an empty directory
 * beside a live uplink that plainly serves the target — reachable whenever the two disagree about
 * where they are reading (a daemon started under a different `CADRE_CONFIG_DIR` than this CLI
 * resolves), or in the window after a binding file is removed and before the daemon reconciles. The
 * consequence of getting that wrong is the undeletable second machine, so evidence wins over
 * absence. Raised by an independent review.
 *
 * The directory still settles the *negative* case, which is what retracts the offer promptly: a
 * binding written a moment ago is on disk before any uplink carries it.
 *
 * The old rule survives only for a CLI too old to report the directory at all, where it remains the
 * best available guess and keeps its original hazard — a stopped daemon there still reads as
 * unenrolled, which is the pre-existing behaviour rather than a new one.
 */
export function bindingState(
  status: DaemonStatus | null,
  target: EnrolmentTarget,
): "bound" | "unbound" | "unknown" {
  if (status === null) return "unknown";
  const configured = status.configuredBindings;
  const live = status.info?.bindings;
  if ([...(configured ?? []), ...(live ?? [])].some((binding) => servesTarget(binding, target))) {
    return "bound";
  }
  // Nothing serves the target. Only a source that actually reported can turn that into a `"no"`.
  if (configured !== undefined) return "unbound";
  if (status.state !== "running") return "unbound";
  if (live === undefined) return "unknown";
  return "unbound";
}

/**
 * Every machine id this box holds a binding for on one relay, from both sources at once.
 *
 * The union is the point. `enrolledMachineIds` is the last line of defence against drawing a second
 * row for a box that already has one, so it must not be blinded by whichever source happens to be
 * missing — reading only `info.bindings` is what let the empty-guard defect through, and reading
 * only the directory would fail the mirror case of a CLI too old to report it.
 */
export function enrolledMachineIdsFor(status: DaemonStatus | null, relayUrl: string): string[] {
  const seen = [...(status?.configuredBindings ?? []), ...(status?.info?.bindings ?? [])];
  return [...new Set(
    seen.filter((binding) => sameRelay(binding.relayUrl, relayUrl)).map((binding) => binding.machineId),
  )];
}
