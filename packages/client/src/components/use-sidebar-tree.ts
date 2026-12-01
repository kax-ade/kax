import { useEffect, useMemo } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { useChatListModel } from "./use-chat-list.js";
import { buildSidebarTree, entryKeyForSession, type SidebarTree } from "./sidebar-tree.js";
import { categorizeHosts, machineForWorkspace, type HostGroup } from "./session-list.js";
import { DEFAULT_MACHINE_SESSION_VIEW } from "../store/machineSessionView.js";
import { useMachineSessionView } from "./useMachineSessionView.js";
import { useActiveWorkspace } from "./use-active-workspace.js";
import { selectBoundLocalMachineId } from "../store/context.js";

/**
 * The machine the sidebar is scoped to, resolved.
 *
 * The stored selection wins whenever the roster still has it. Otherwise the **first online machine**
 * stands in, then the first of any -- the same shape of fallback `buildChatListModel` applies when a
 * persisted project key names nothing, and for the same reason: a selection that has gone away
 * should cost the selection, not the list.
 *
 * Deliberately **not** written back to the store. A fallback is what the window shows *because*
 * nothing valid was chosen, and persisting it would silently convert "I have not chosen" into a
 * choice -- so a machine that was merely offline when the app started would lose its place for good.
 */
export function resolveActiveMachine(hosts: HostGroup[], stored: string | undefined): HostGroup | undefined {
  const held = stored === undefined ? undefined : hosts.find((host) => host.machineId === stored);
  if (held) return held;
  const { online, offline } = categorizeHosts(hosts);
  return online[0] ?? offline[0];
}

export interface MachineRoster {
  /** The machine in scope, after the fallback above. `undefined` before any roster lands. */
  machine?: HostGroup;
  /** Every machine the switcher may pick between, online first then offline, each sorted by name. */
  machines: ReturnType<typeof categorizeHosts>;
}

/**
 * The roster and the machine in scope, and **nothing else** — no tree, and no derivation effect.
 *
 * `MachineSwitcher` and `ChatList` live in different parts of the window (the switcher is in the
 * sidebar column, the list is portaled into the workbench's sidebar part), so both need this answer
 * and neither can pass it to the other. Two calls to {@link useSidebarTree} would work but would run
 * the active-project effect twice for one window, which is a write nobody asked for.
 */
export function useMachineRoster(): MachineRoster {
  const rows = useSessionState((s) => s.machines);
  const seededMachines = useSessionState((s) => s.seededMachines);
  const storedMachineId = useSessionState((s) => s.activeMachineId);
  const { workspaceId } = useActiveWorkspace();
  return useMemo(() => {
    // A session or checkout can outlive a registration (or carry an old binding's id).
    // Neither is evidence that the workspace has another selectable machine.
    const hosts: HostGroup[] = [];
    for (const row of rows.values()) {
      if (!machineForWorkspace(row, workspaceId)) continue;
      const seeded = seededMachines.has(row.machineId);
      hosts.push({ machineId: row.machineId, name: row.name, online: row.online && !seeded,
        known: !seeded, seeded, paths: [], sessions: [] });
    }
    return { machine: resolveActiveMachine(hosts, storedMachineId), machines: categorizeHosts(hosts) };
  }, [rows, seededMachines, storedMachineId, workspaceId]);
}

export interface SidebarTreeModel extends SidebarTree, MachineRoster {
  entries: ReturnType<typeof useChatListModel>["entries"];
}

/**
 * The sidebar's whole model: the machine in scope, the roster to switch between, and the display
 * tree for the one that is selected.
 *
 * It also owns the **derived active project** (§2 of the design). `activeProjectKey` is no longer
 * something a control sets; it is read from whichever session tab has focus, and cleared when the
 * focused tab is not a session at all. That sync is an effect here rather than in the store because
 * the derivation needs the chat-list model, and the store has no business building one.
 */
export function useSidebarTree(now: number, workspaceProjects?: "all" | "local"): SidebarTreeModel {
  const store = useStoreApi();
  const model = useChatListModel();
  const roster = useMachineRoster();
  const machineId = roster.machine?.machineId;
  // Not `useMachineSessionView(machineId ?? "")`: the hook subscribes per machine, and `""` is a
  // real key nothing ever writes, so the empty case reads the defaults rather than another
  // machine's answer.
  const view = useMachineSessionView(machineId ?? "");
  const worktrees = useSessionState((s) => s.worktrees);
  const transcripts = useSessionState((s) => s.transcripts);
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  /*
    The focused session's own machine, which is half of its identity.

    Not `machineId` above: a session tab can be open on a machine the sidebar is not scoped to, and
    which project the editor is in is a fact about the tab rather than about the list beside it.
    A plain string selector, so this re-renders on the machine changing and not on the roster's map
    identity moving.
  */
  const activeSessionMachineId = useSessionState((s) =>
    (activeSessionId === undefined ? undefined : s.sessions.get(activeSessionId)?.machineId));
  const sessionEditorActive = useSessionState((s) => s.sessionEditorActive);
  const pinnedSessions = useSessionState((s) => s.pinnedSessions);
  const pinnedProjects = useSessionState((s) => s.pinnedProjects);
  const boundLocalMachineId = useSessionState(selectBoundLocalMachineId);

  const tree = useMemo(
    () => buildSidebarTree({
      model,
      machineId,
      view: machineId === undefined
        ? DEFAULT_MACHINE_SESSION_VIEW
        : { sort: view.sort, window: view.window, groupBy: view.groupBy, pageSize: view.pageSize },
      worktrees,
      transcripts,
      liveEventAt,
      now,
      keepSessionId: activeSessionId,
      pinnedSessions,
      pinnedProjects,
      workspaceProjects,
      boundLocalMachineId,
    }),
    [model, machineId, view.sort, view.window, view.groupBy, view.pageSize, worktrees, transcripts,
      liveEventAt, now, activeSessionId, pinnedSessions, pinnedProjects, workspaceProjects, boundLocalMachineId],
  );

  /*
    The derived active project, pushed into the store so everything downstream keeps working
    untouched: the explorer roots (`workbench/roots.ts`), the project-scoped plugin resolver, and
    the session selection memory all read `activeProjectKey` and none of them needs to learn that it
    is now derived rather than chosen.

    Computed from the model's own buckets (`entryKeyForSession`), so the project this reports and
    the heading the session is drawn under cannot disagree.
  */
  const derivedProjectKey = sessionEditorActive === true
    ? entryKeyForSession(model, activeSessionId, activeSessionMachineId)
    : undefined;
  useEffect(() => {
    /*
      **Only a definite answer is written.** Three states, and two of them are silence:

      - `sessionEditorActive === undefined` -- a freshly opened window, before the editor part has
        said what is in it. Not the same claim as "a tab which is not a session is focused":
        writing `undefined` here clears the key the boot restored, and `useRememberedSession` reads
        that key to decide which conversation to put the reader back in.
      - `true` with **no key yet** -- a session editor is focused and the model cannot place it. The
        roster, the sessions and the buckets all arrive over the socket, so this is the ordinary
        state for the first frames after a boot or a workspace switch, and it means "not resolved
        yet", not "no project". Clearing here wrote `undefined` and then wrote the real key a beat
        later: two contradictory writes, with `useRememberedSession` racing between them. Raised by
        an independent review.

      A session that is genuinely in no project the model carries therefore leaves the last key
      standing rather than clearing it. That is the safer of the two errors by a distance: a stale
      scope re-points the explorer, where a spurious clear loses the reader's place *and* their
      restored conversation.
    */
    if (sessionEditorActive === undefined) return;
    if (sessionEditorActive && derivedProjectKey === undefined) return;
    // `setDerivedProjectKey`, never `setActiveProjectKey`: the latter restores the session that
    // project was last left on, which would clear the very session this key was derived from. See
    // its doc comment in the store.
    store.getState().setDerivedProjectKey(derivedProjectKey);
  }, [store, sessionEditorActive, derivedProjectKey]);

  return { ...tree, ...roster, entries: model.entries };
}
