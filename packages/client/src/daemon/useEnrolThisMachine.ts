import { useCallback, useMemo } from "react";

import type { WorkspaceTrustMode } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { machineRosterIsStale } from "../relay/registry.js";
import { localWorkspaceTrustPins } from "../relay/workspaceTrustPins.js";
import { selectActiveRelayUrl, selectActiveWorkspace } from "../store/context.js";
import { useLocalDaemonControls } from "./context.js";
import { bindingState, enrolledMachineIdsFor } from "./enrolment.js";
import { canOfferStart } from "./status.js";

/**
 * What one click produced: a machine to spawn on, or a sentence to show.
 *
 * Discriminated rather than "id or null with the reason in state", because the reason is a *branch* for
 * the Join box: one pasted secret may be tried as an auth key and as an invite code, and which message
 * survives depends on which attempt failed. React state set during the call is not readable in the tick
 * the call returns, so a caller that read {@link EnrolThisMachine.error} there would get the previous
 * value — usually `null` — and replace the CLI's own sentence (the one naming the owner-or-admin gate)
 * with a generic one.
 */
export type EnrolOutcome = { machineId: string } | { problem: string };

/** Local enrollment state; setup metadata, deliberately not a chat-list machine record. */
export interface PendingLocalMachine {
  name: string;
  /** Existing bindings on this relay, used to suppress duplicate enrollment offers. */
  enrolledMachineIds?: string[];
}

/**
 * "Join a server, join a workspace, click your own machine, start working" (#51).
 *
 * # What was missing
 *
 * Signing in registers a credential; it does not give this box a relay identity. That takes a
 * *machine* row, minted by redeeming a workspace auth key, and nothing in the GUI ever did it — so a
 * user who joined a server and a workspace got an empty roster and a CLI three commands deep. This
 * hook is the whole of the click: enrol, and refresh the roster.
 *
 * # And that really is the whole of it now
 *
 * It used to be more, because `cadred` read `bindings/` once at boot: a successful enrolment left the
 * machine invisible until the daemon restarted, so this hook decided whether it could take that
 * restart silently, and put a banner up when it could not. The daemon reconciles `bindings/` while it
 * runs now (`crates/cadred/src/bindings.rs`), so writing the binding *is* bringing the uplink up and
 * there is no restart to arbitrate. `restartOwed`, `mayRestartSilently`, `restartPending`,
 * `restartNow` and `dismissRestart` are all gone with the reason for them.
 *
 * One branch survives and is not a restart: a daemon that is **not running** carries no uplink and
 * cannot reconcile one, so the enrolment stays inert until something boots. Starting it is what fixes
 * that, and a start interrupts nothing by definition — see the note in {@link EnrolThisMachine.enrol}.
 */
export interface EnrolThisMachine {
  /**
   * The offer, or `undefined` when there is nothing to offer: no daemon, no relay context, or a
   * machine already bound here. Use it to show a setup action outside the machine roster.
   */
  pending: PendingLocalMachine | undefined;
  /** True while the CLI call is in flight, so the setup action can report progress. */
  busy: boolean;
  /** The CLI's own sentence when it refused — it names the role gate, which is the actionable part. */
  error: string | null;
  /** Effective trust mode of the active workspace (pinned private wins over relay report, #981). */
  workspaceTrustMode: WorkspaceTrustMode;
  /** True when enrolling into the active workspace requires explicit trusted-relay consent (#981). */
  needsTrustedConsent: boolean;
  /**
   * Do it.
   *
   * Resolves with the machine's new relay id on success — spawnable as it stands, because the running
   * daemon picks the binding up on its own; with a `problem` when the relay or the CLI refused; and
   * with `null` when nothing was attempted at all — no daemon on this platform, no relay context, or
   * an action already in flight. `null` is not a failure and has no sentence to show, which is why it
   * is not folded into `problem`.
   */
  enrol(arg?: string | { authKey?: string; trustRelay?: boolean }): Promise<EnrolOutcome | null>;
}

export function useEnrolThisMachine(options: {
  /**
   * What to call this machine before the relay names it.
   *
   * Passed in rather than built here because it is display text and this file holds no translator;
   * the caller already has one. The relay's own name for the machine (the CLI defaults it to this
   * box's hostname) replaces it the moment enrolment succeeds, so this is a label with a very short
   * life -- but it is the one the user clicks, so it has to be their language.
   */
  label: string;
}): EnrolThisMachine {
  const daemon = useLocalDaemonControls();
  const controller = useController();

  const relayUrl = useSessionState(selectActiveRelayUrl);
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  const activeWorkspace = useSessionState(selectActiveWorkspace);

  const workspaceTrustMode: WorkspaceTrustMode = useMemo(() => {
    if (relayUrl !== undefined && activeWorkspace.workspaceId !== undefined) {
      return localWorkspaceTrustPins(relayUrl).resolve(
        activeWorkspace.workspaceId,
        activeWorkspace.trustMode,
      ).mode;
    }
    return activeWorkspace.trustMode ?? "trusted";
  }, [relayUrl, activeWorkspace.workspaceId, activeWorkspace.trustMode]);
  const needsTrustedConsent = workspaceTrustMode === "trusted";

  const status = daemon.status;

  const pending = useMemo<PendingLocalMachine | undefined>(() => {
    if (!daemon.available || relayUrl === undefined) return undefined;
    // `"unknown"` must not produce a row. An unanswered probe, or a daemon too old to report its
    // bindings, would otherwise be offered an enrolment it may already have — and a second redemption
    // is a second machine row on the relay for one box, which nothing can delete.
    if (bindingState(status, { relayUrl, workspaceId }) !== "unbound") return undefined;
    return {
      // A label, not an identity -- which is what `pending` means.
      name: options.label,
      /*
        From both sources, never from `bindings` alone. This guard exists to stop a second row being
        drawn for a box that already has one, and deriving it from the same `info.bindings` that
        `bindingState` had just failed to read made it empty precisely when it was needed -- an
        `includes` over `[]` is always false, so the offer sailed through. See `enrolledMachineIdsFor`.
      */
      enrolledMachineIds: enrolledMachineIdsFor(status, relayUrl),
    };
  }, [daemon.available, status, relayUrl, workspaceId, options.label]);

  const enrol = useCallback(async (
    arg?: string | { authKey?: string; trustRelay?: boolean },
  ): Promise<EnrolOutcome | null> => {
    if (relayUrl === undefined) return null;
    const authKey = typeof arg === "string" ? arg : arg?.authKey;
    const trustRelay = typeof arg === "object" && arg !== null ? arg.trustRelay : undefined;
    /*
      No `workspaceId` on the key path. The key *names* the workspace, so the CLI sends none — but it
      does use `--workspace` as the id for its already-enrolled short-circuit, and a key for a sibling
      workspace would then be compared against the one the window happens to be showing and skipped as
      a duplicate. Passing nothing makes the key the only thing that decides.
    */
    let added;
    try {
      added = await daemon.addThisMachine({
        ...(authKey === undefined ? { relayUrl, workspaceId } : { relayUrl, authKey }),
        ...(trustRelay ? { trustRelay: true } : {}),
      });
    } catch (err) {
      // Already in `daemon.actionError` for the surfaces that render it; returned as well for the
      // caller that has to decide what to try next. See {@link EnrolOutcome}.
      return { problem: err instanceof Error ? err.message : String(err) };
    }
    if (added === null) return null;

    /*
      A running daemon needs nothing from us: it watches `bindings/` and starts the uplink within a
      debounce. A daemon that is *not* running has nothing watching, so the binding sits there until
      something boots — and starting it is the fix.

      This is a **start**, not the restart this hook used to arbitrate, and the difference is the whole
      argument: there is no session, no PTY and no uplink to interrupt, because the process is not
      there. `canOfferStart` is still the gate, for the one case where a start would be wrong: a port
      held by a stranger is a conflict to report rather than a reason to spawn a second daemon.
    */
    if (status !== null && status.state !== "running" && canOfferStart(status)) daemon.start();

    /*
      The roster is what replaces the setup callout with a real machine, and it does not refresh
      itself: the relay has a new machine and this client has not asked since. The uplink's own
      handshake takes a beat longer than this call, so the real row can appear offline briefly
      before it goes green — a beat, where it used to be a restart.

      **`connectRelayFanout` is not what asks.** It redials the pool, which is what puts the new
      machine's *sessions* on the wire; the roster is a `GET /machines` owned by the registry in
      `AppShell`, and nothing in a redial touches it. This line used to be the whole of the claim
      above, and the consequence was the defect it was written to prevent: you enrolled your own box,
      the real machine never appeared, and the sidebar went on offering to enrol it until the app was
      restarted. `machineRosterIsStale` is the half that was missing.
    */
    machineRosterIsStale();
    controller.connectRelayFanout();
    return { machineId: added.machineId };
  }, [daemon, controller, relayUrl, workspaceId, status]);

  return {
    pending,
    busy: daemon.busy === "enrol",
    error: daemon.actionError,
    workspaceTrustMode,
    needsTrustedConsent,
    enrol,
  };
}
