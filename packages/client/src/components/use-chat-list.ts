import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { buildChatListModel, type ChatListModel, type PendingLocalMachine } from "./session-list.js";

/**
 * The one model both the project switcher and the chat list read, so the dropdown can never offer
 * a project the list below it would not fill.
 *
 * `pendingLocalMachine` is passed in rather than read here because it comes with actions attached:
 * `useEnrolThisMachine` owns both the offer and the click that fulfils it, and calling that hook from
 * this one would give the chat list and the switcher two copies of its state — so the banner in one
 * would not know about a restart deferred by the other. The switcher reads only `entries`/`active`
 * and passes nothing.
 */
export function useChatListModel(pendingLocalMachine?: PendingLocalMachine): ChatListModel {
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  // What each machine was last called, for rows the roster no longer covers; see `nameFor`.
  const machineNames = useSessionState((s) => s.machineNames);
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const transcripts = useSessionState((s) => s.transcripts);
  // Which held events are witnesses to activity, which is what the row order is sorted on; see
  // `lastActivityAt`.
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeKey = useSessionState((s) => s.activeProjectKey);
  // Present only in a relay context, where it - not `projects` - is what names a project; see
  // `buildChatListModel`.
  const org = useSessionState((s) => s.org);
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  /*
    Whether unclaimed session directories are offered as projects. Read from the *context*, not from
    `org` above: see `ChatListInput.contextKind` for why presence-of-tree is the wrong signal.

    A context the store does not have resolves to `local`, matching the pure function's own default
    rather than `useAddProjectTarget`'s `pending`. The two differ because their wrong answers cost
    different things: that hook *dispatches* `project.add`, so guessing local at a relay machine
    sends a command to the wrong place, while this one only decides what to draw, and the worse
    failure here is a machine's sessions vanishing from the list. In practice neither arm is
    reachable - the store is constructed with a local context and sets a relay one before making it
    active - so this is the tie-break, not a case.
  */
  const contextKind = useSessionState((s) =>
    s.contexts.get(s.active.contextId)?.kind === "relay" ? "relay" as const : "local" as const,
  );
  return useMemo(
    () => buildChatListModel({
      machines,
      machineNames,
      sessions,
      projects,
      transcripts,
      liveEventAt,
      activeKey,
      org,
      workspaceId,
      contextKind,
      ...(pendingLocalMachine === undefined ? {} : { pendingLocalMachine }),
    }),
    [machines, machineNames, sessions, projects, transcripts, liveEventAt, activeKey, org, workspaceId, contextKind, pendingLocalMachine],
  );
}
