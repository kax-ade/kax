import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { buildChatListModel, type ChatListModel } from "./session-list.js";
import { inferredFoldersFor } from "./localFolders.js";
import { shownKeptFolders } from "./keptFolders.js";
import { useAutomatedFilter } from "./use-automated-filter.js";

/**
 * The one model both the project switcher and the chat list read, so the dropdown can never offer
 * a project the list below it would not fill.
 *
 * Enrollment is intentionally outside this model. An unregistered box is setup state, not a
 * machine with sessions or liveness, and therefore must not enter a machine roster model.
 */
export function useChatListModel(): ChatListModel {
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  // What each machine was last called, for rows the roster no longer covers; see `nameFor`.
  const machineNames = useSessionState((s) => s.machineNames);
  // Which rows are a cached report rather than live; see `HostGroup.seeded`. A stable `Set`
  // identity per publish, so this does not defeat the memo below.
  const seededMachines = useSessionState((s) => s.seededMachines);
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  /*
    The worktree listing, which is what folds a **sibling** checkout into the project it was cut
    from rather than listing it as a look-alike of its own (`projectIdForCwd`).

    Easy to leave out and impossible to notice from a unit test: every test of the fold calls
    `buildChatListModel` directly and passes the listing itself, so omitting it here is green
    everywhere and inert in the running app. `e2e/sidebar-grouping.spec.ts` is what actually holds
    this line down.
  */
  const worktrees = useSessionState((s) => s.worktrees);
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
  /*
    Which unclaimed folders the local workspace lists (#944): none on a fresh install, the kept ones
    on an upgraded one -- unless its owner turned Auto register off, which lists none. Without this line the app would go on auto-importing every folder, and every
    unit test of the model would still pass, because they call `buildChatListModel` directly.
  */
  const inferredFolders = inferredFoldersFor(useSessionState(shownKeptFolders));
  /*
    The names local projects were given (#914 follow-up). The daemon calls a project after its root
    directory and has no field for anything else, so this is the only place a local project can be
    *called* something. Only the name is read from here; the folders stay the daemon's filing, and an
    empty map means every project is named after its directory -- what the model drew before this
    existed. See `ChatListInput.localProjectNames`.
  */
  const localProjectNames = useSessionState((s) => s.localProjectNames);
  // Sessions scripts and agents started, hidden unless the setting says otherwise (#977).
  const automated = useAutomatedFilter();
  const folders = useSessionState((s) => s.localImportableFolders);
  const model = useMemo(
    () => buildChatListModel({
      machines,
      machineNames,
      seededMachines,
      sessions,
      projects,
      worktrees,
      transcripts,
      liveEventAt,
      activeKey,
      org,
      workspaceId,
      contextKind,
      inferredFolders,
      automated,
      localProjectNames,
    }),
    [machines, machineNames, seededMachines, sessions, projects, worktrees, transcripts, liveEventAt, activeKey, org, workspaceId, contextKind, inferredFolders, automated, localProjectNames],
  );
  return useMemo(() => contextKind === "local" && folders ? { ...model, discovered: folders } : model,
    [model, contextKind, folders]);
}
