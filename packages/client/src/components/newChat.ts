import { useCallback } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { openDraftPane } from "../workbench/openDraft.js";
import { isWritable, machineAccessState } from "./MachinePermissionIcon.js";
import { useThisMachineId } from "./ThisMachineBadge.js";
import type { HostGroup } from "./session-list.js";

/**
 * Starting a chat, as one function two surfaces call.
 *
 * The `+` used to live on each machine row, where "which machine" was answered by *which button you
 * pressed*. It now sits on the CHATS heading, which names no machine at all, and the per-machine
 * answer moved into that machine's `...` menu (design 2026-08-28). Two entry points, one behaviour:
 * this module owns the behaviour so the two cannot drift into meaning different things by the same
 * name.
 *
 * What it does not own is *the folder*. `DraftPanel` already reopens on `lastFolders[machineId]`,
 * the last folder used on that machine, so a target is all either caller has to supply.
 */

/**
 * Create this machine's draft, or focus the one it already has.
 *
 * **It never creates a second draft.** One per machine (D5), so a machine that already has one is
 * *focused* rather than reset -- which is what makes this safe to invoke twice, and what stops a
 * stray click discarding a message somebody was in the middle of writing.
 *
 * The store is read at call time rather than closed over, for the reason `useMachineSessionView`
 * gives: it keeps the callback stable, so a menu does not get a new handler every time some
 * unrelated draft changes, and it cannot act on a `drafts` map that went stale between render and
 * click -- which here would mean resetting a draft somebody had just started typing into.
 */
export function useOpenNewChat(): (machineId: string) => void {
  const store = useStoreApi();
  return useCallback(
    (machineId: string) => {
      const state = store.getState();
      // Only when there is none. `setDraft` with an empty patch would merge nothing but still
      // rewrite the settings document, and - more to the point - "create or focus" has to be
      // *visibly* idempotent, which a store write on every click is not.
      if (state.drafts[machineId] === undefined) state.setDraft(machineId, {});
      void openDraftPane(machineId);
    },
    [store],
  );
}

/**
 * Which machine a `+` that names none should start on, or `undefined` when nothing qualifies.
 *
 * Four rules, in order, and the order is the whole content:
 *
 * 1. **The box the reader is sitting at**, if this project lists it. It is the machine whose files
 *    they can see in another window and the one a chat started from a keyboard is most often meant
 *    for.
 * 2. **The only machine**, when there is exactly one. Not a guess: there is nothing to guess
 *    between.
 * 3. **The first machine that could actually run it** -- `online` and writable. Ordered rather than
 *    arbitrary because `hosts` arrives in the sidebar's own display order, so this is "the first one
 *    you can see", which is at least an answer a reader can predict.
 * 4. **Nothing.** A project listing only machines this caller cannot drive has no honest default,
 *    and picking one would produce a draft that cannot spawn. The caller disables the control and
 *    says why.
 *
 * Rule 3 is where this stops being obvious, and it is deliberately *not* extended into rule 1 or 2:
 * a reader who is sitting at a machine they only have `read` on should still land there, because
 * that is where they are and the draft will say what it cannot do. The rules differ because the
 * question does -- 1 and 2 identify a machine the reader already has in mind, 3 picks one on their
 * behalf, and only the picking needs to be defensible.
 *
 * Pure, and takes the predicate rather than calling it: `useMachineWritable` is a hook and this
 * scans a list. See {@link machineAccessState} for why the rule is not re-derived here.
 */
export function newChatTarget(
  hosts: readonly HostGroup[],
  thisMachineId: string | undefined,
  writable: (machineId: string) => boolean,
): string | undefined {
  /*
    Two kinds of row are excluded from **all four** rules, not just from rule 3.

    - `pending` is this box *before* it is enrolled. It has no machine id the relay would accept,
      only the `PENDING_LOCAL_MACHINE_ID` placeholder, so a draft aimed at it could not spawn. Its
      own row carries the enrol button that fixes this, which is what a reader in that state needs.
    - `!known` is a synthetic row, invented because a session named a machine the roster does not
      have. `MachineRowMenu` refuses `New chat here` on exactly these, so admitting one here would
      make the two entry points disagree: the `+` would open a draft on a machine whose own menu
      says it cannot be started on.

    Filtering both up front rather than testing them in rule 3 is the point. Rules 1 and 2 do not
    test them at all, so a lone synthetic host would have been handed over by "there is nothing to
    guess between", and a synthetic host that happened to match `thisMachineId` by rule 1.
  */
  const usable = hosts.filter((host) => host.pending !== true && host.known);
  if (thisMachineId !== undefined && usable.some((host) => host.machineId === thisMachineId)) {
    return thisMachineId;
  }
  /*
    Permission is deliberately *not* tested here, only in rule 3.

    A lone machine you can only watch is still the one this project runs on, and the per-machine
    menu offers `New chat here` on it too -- it gates on `known`, never on access. Refusing here
    while the menu one row below accepts would be the same disagreement the filter above prevents.
    The draft that opens says what it cannot do, and the daemon refuses the spawn regardless.
  */
  if (usable.length === 1) return usable[0]?.machineId;
  return usable.find((host) => host.online && writable(host.machineId))?.machineId;
}

/** {@link newChatTarget} against the live store. `undefined` means the `+` has nothing to aim at. */
export function useNewChatTarget(hosts: readonly HostGroup[]): string | undefined {
  const thisMachineId = useThisMachineId();
  const relayScoped = useSessionState((s) => s.relayScoped);
  const status = useSessionState((s) => s.machineAccessStatus);
  const access = useSessionState((s) => s.machineAccess);
  return newChatTarget(hosts, thisMachineId, (machineId) =>
    isWritable(machineAccessState(access.get(machineId), relayScoped, status)),
  );
}
