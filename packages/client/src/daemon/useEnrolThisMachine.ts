import { useCallback, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useController, useSessionState } from "../react/context.js";
import { selectActiveRelayUrl } from "../store/context.js";
import type { PendingLocalMachine } from "../components/session-list.js";
import { useLocalDaemonControls } from "./context.js";
import { bindingState, mayRestartSilently, restartOwed, sameRelay } from "./enrolment.js";
import { canOfferStart, canOfferStop } from "./status.js";

/**
 * What one click produced: a machine to spawn on, or a sentence to show.
 *
 * Discriminated rather than "id or null with the reason in state", because the reason is a *branch* for
 * the Join box: one pasted secret is tried as an auth key and as an invite code, and which message
 * survives depends on which attempt failed. React state set during the call is not readable in the tick
 * the call returns, so a caller that read {@link EnrolThisMachine.error} there would get the previous
 * value — usually `null` — and replace the CLI's own sentence (the one naming the owner-or-admin gate)
 * with a generic one.
 */
export type EnrolOutcome =
  | {
      /** The relay's id for this box, ready to spawn against — unless `restartDeferred`. */
      machineId: string;
      /**
       * True when the machine is on the relay but this daemon is not yet carrying its uplink, and the
       * restart that would fix that was **not** taken (sessions running, or a daemon this app may not
       * stop). The machine is therefore offline, so a caller must not open a spawn flow against it —
       * the banner is the next step, not a dialog whose Spawn could only fail.
       */
      restartDeferred: boolean;
    }
  | { problem: string };

/**
 * "Join a server, join a workspace, click your own machine, start working" (#51).
 *
 * # What was missing
 *
 * Signing in registers a credential; it does not give this box a relay identity. That takes a
 * *machine* row, minted by redeeming a workspace auth key, and nothing in the GUI ever did it — so a
 * user who joined a server and a workspace got an empty roster and a CLI three commands deep. This
 * hook is the whole of the click: enrol, bring the uplink up, refresh the roster.
 *
 * # Why the restart is the interesting part
 *
 * `cadred` reads its bindings **once, at boot**. So a successful enrolment leaves the machine invisible
 * until the daemon restarts, and the daemon will not refuse a stop on the user's behalf — a stop is
 * graceful-then-force (`crates/cadre-cli/src/control.rs`) whatever is running under it. The decision is
 * therefore this client's to make, and it is made on *positive evidence of idleness only*: silence is
 * not evidence, so anything short of "connected to my own daemon and nothing is executing" shows a
 * banner instead. See {@link mayRestartSilently}.
 */
export interface EnrolThisMachine {
  /**
   * The offer, or `undefined` when there is nothing to offer: no daemon, no relay context, or a
   * machine already bound here. Feed it to `buildChatListModel`.
   */
  pending: PendingLocalMachine | undefined;
  /** True while the CLI call is in flight, so the row can say so rather than look inert. */
  busy: boolean;
  /** The CLI's own sentence when it refused — it names the role gate, which is the actionable part. */
  error: string | null;
  /**
   * Set after an enrolment the running daemon has not picked up, and the restart was not taken
   * silently. This is what the banner renders; clearing it is {@link dismissRestart}.
   */
  restartPending: boolean;
  /**
   * Whether this app may restart the daemon at all.
   *
   * False for one that a contributor started with `cadre up`: §7.5 forbids the app stopping a daemon
   * it did not start, and `useLocalDaemon.restart` enforces it. The banner then has to say where to
   * restart it rather than offer a button that refuses — an instruction the user can follow beats a
   * control that does nothing.
   */
  canRestart: boolean;
  /**
   * Do it.
   *
   * Resolves with the machine's new relay id on success — and with whether it is spawnable yet, since
   * an enrolment whose restart was deferred leaves the machine offline; with a `problem` when the relay
   * or the CLI refused; and with `null` when nothing was attempted at all — no daemon on this platform, no relay context, or an
   * action already in flight. `null` is not a failure and has no sentence to show, which is why it is
   * not folded into `problem`.
   */
  enrol(authKey?: string): Promise<EnrolOutcome | null>;
  /** Take the deferred restart now — the banner's `[Restart now]`. */
  restartNow(): void;
  /** Stop showing the banner without restarting. The binding keeps until the daemon next boots. */
  dismissRestart(): void;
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
  const [restartPending, setRestartPending] = useState(false);

  const relayUrl = useSessionState(selectActiveRelayUrl);
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  /*
    Idleness is read off the *local* context, never the active one. In a relay context this client is
    usually not connected to its own daemon at all (`bootConnect` does not dial it when a relay
    context is restored), which is exactly why `connected` is carried alongside the count: without it
    an empty map reads as "nothing running" when it means "never asked".
  */
  const local = useSessionState(useShallow((s) => {
    const context = s.contexts.get("local");
    return {
      connected: context?.connection === "connected",
      // Not `connected`, and not `sessions.size > 0`: whether a roster ever came back. `connectLocal`
      // marks the context connected the line before it *sends* `session.list`, so an empty map is
      // ambiguous for a round trip - and this is the flag that disambiguates it.
      listed: context?.sessionsListed === true,
      alive: [...(context?.sessions.values() ?? [])].filter((session) => session.state === "alive").length,
    };
  }));

  const status = daemon.status;
  const bindings = status?.info?.bindings;

  const pending = useMemo<PendingLocalMachine | undefined>(() => {
    if (!daemon.available || relayUrl === undefined) return undefined;
    // `"unknown"` must not produce a row. An unanswered probe, or a daemon too old to report its
    // bindings, would otherwise be offered an enrolment it may already have — and a second redemption
    // is a second machine row on the relay for one box.
    if (bindingState(status, { relayUrl, workspaceId }) !== "unbound") return undefined;
    return {
      // A label, not an identity -- which is what `pending` means.
      name: options.label,
      enrolledMachineIds: (bindings ?? [])
        .filter((binding) => sameRelay(binding.relayUrl, relayUrl))
        .map((binding) => binding.machineId),
    };
  }, [daemon.available, status, bindings, relayUrl, workspaceId, options.label]);

  const enrol = useCallback(async (authKey?: string): Promise<EnrolOutcome | null> => {
    if (relayUrl === undefined) return null;
    /*
      No `workspaceId` on the key path. The key *names* the workspace, so the CLI sends none — but it
      does use `--workspace` as the id for its already-enrolled short-circuit, and a key for a sibling
      workspace would then be compared against the one the window happens to be showing and skipped as
      a duplicate. Passing nothing makes the key the only thing that decides.
    */
    let added;
    try {
      added = await daemon.addThisMachine(
        authKey === undefined ? { relayUrl, workspaceId } : { relayUrl, authKey },
      );
    } catch (err) {
      // Already in `daemon.actionError` for the surfaces that render it; returned as well for the
      // caller that has to decide what to try next. See {@link EnrolOutcome}.
      return { problem: err instanceof Error ? err.message : String(err) };
    }
    if (added === null) return null;

    /*
      The daemon that was running *before* the enrolment is the one being asked about, so `status` as
      captured here is the right snapshot: whether it already carries this binding, and whether a
      restart would interrupt anything, are both facts about that process.
    */
    let restartDeferred = false;
    if (restartOwed(status, added)) {
      const silent = mayRestartSilently({
        localConnected: local.connected,
        localSessionsListed: local.listed,
        runningLocalSessions: local.alive,
        daemonRunning: status?.state === "running",
      });
      if (!silent) {
        setRestartPending(true);
        restartDeferred = true;
      } else if (status !== null && status.state !== "running") {
        // A restart is a stop followed by a start, and there is nothing here to stop: the stop half
        // would fail and take the start with it. A start is what brings the new binding up - behind
        // the same gate the Start button uses, because a port held by a stranger is a conflict to
        // report rather than a reason to spawn a second daemon.
        if (canOfferStart(status)) daemon.start();
        else {
          setRestartPending(true);
          restartDeferred = true;
        }
      } else if (canOfferStop(status)) {
        /*
          Running, idle, and owed a restart - so take it. Who *started* the daemon stopped being a
          reason to ask when adopt-never-kill was withdrawn (`status.ts`, #347): the app runs as the
          same user with the same token as `cadre daemon restart`, so a click here is an explicit
          order from someone entitled to give it. Idleness is still the gate, and it is the one that
          matters: the cost of getting this wrong is somebody's running agent, not its provenance.
        */
        daemon.restart();
      } else {
        /*
          `status === null` - no probe has answered, which is where the pasted-key path arrives
          because a paste does not wait for one. There is nothing to restart yet and no way to know
          what a restart would interrupt, so the enrolment stands and the banner asks.
        */
        setRestartPending(true);
        restartDeferred = true;
      }
    }

    // The roster is what turns the pending row into a real one, and it does not refresh itself: the
    // relay has a new machine and this client has not asked since.
    controller.connectRelayFanout();
    return { machineId: added.machineId, restartDeferred };
  }, [daemon, controller, relayUrl, workspaceId, status, local.connected, local.listed, local.alive]);

  const restartNow = useCallback(() => {
    setRestartPending(false);
    daemon.restart();
  }, [daemon]);

  return {
    pending,
    busy: daemon.busy === "enrol",
    error: daemon.actionError,
    restartPending,
    canRestart: canOfferStop(status),
    enrol,
    restartNow,
    dismissRestart: () => setRestartPending(false),
  };
}
