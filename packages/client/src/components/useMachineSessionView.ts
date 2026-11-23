import { useCallback } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import {
  DEFAULT_MACHINE_SESSION_VIEW,
  type MachineSessionGroupBy,
  type MachineSessionPageSize,
  type MachineSessionSort,
  type MachineSessionWindow,
} from "../store/machineSessionView.js";

/**
 * One machine's session-list grouping, order and horizon, and the three ways to change them.
 *
 * Backed by `machineSessionViews` in the store, which rides in `PersistedSettings` beside
 * `collapsedMachines` -- so a machine narrowed to the last week stays narrowed across a restart.
 *
 * Its own module rather than local state in the switcher, because the controls live in the workspace
 * settings dialog and the rows they filter are built in `ChatList`. Two components reading the same
 * per-machine answer is what a hook over the store is for.
 */
export interface MachineSessionViewControls {
  sort: MachineSessionSort;
  window: MachineSessionWindow;
  groupBy: MachineSessionGroupBy;
  pageSize: MachineSessionPageSize;
  setSort: (sort: MachineSessionSort) => void;
  setWindow: (window: MachineSessionWindow) => void;
  setGroupBy: (groupBy: MachineSessionGroupBy) => void;
  setPageSize: (pageSize: MachineSessionPageSize) => void;
}

export function useMachineSessionView(machineId: string): MachineSessionViewControls {
  /*
   * Three selectors returning *strings*, not one returning the view object, and for the reason
   * `useMachineCollapse` spells out: the setter replaces the whole record, so selecting the record
   * -- or building an object inside the selector, which is a new identity every call -- re-renders
   * every machine on screen whenever any one of them changes. A string only differs when this
   * machine's own answer did.
   */
  const sort = useSessionState((s) => s.machineSessionViews[machineId]?.sort ?? DEFAULT_MACHINE_SESSION_VIEW.sort);
  const window = useSessionState((s) => s.machineSessionViews[machineId]?.window ?? DEFAULT_MACHINE_SESSION_VIEW.window);
  const groupBy = useSessionState((s) => s.machineSessionViews[machineId]?.groupBy ?? DEFAULT_MACHINE_SESSION_VIEW.groupBy);
  // A number rather than a string, and selected the same way for the same reason: it differs only
  // when this machine's own answer did, so one machine's change re-renders one machine's list.
  const pageSize = useSessionState((s) => s.machineSessionViews[machineId]?.pageSize ?? DEFAULT_MACHINE_SESSION_VIEW.pageSize);
  const store = useStoreApi();

  /*
   * Every half is read from the store at call time rather than closed over from the render above.
   * The setter takes a whole view, so writing one field means supplying the others, and a stale
   * closure would quietly revert them -- pick a window, then pick a sort before the re-render, and
   * the window snaps back. Reading `getState()` also keeps these callbacks stable across a change,
   * so a menu does not get a new handler every time its own machine's answer moves.
   */
  const update = useCallback((patch: Partial<MachineSessionViewControls>) => {
    const state = store.getState();
    const held = state.machineSessionViews[machineId] ?? DEFAULT_MACHINE_SESSION_VIEW;
    state.setMachineSessionView(machineId, {
      sort: patch.sort ?? held.sort,
      window: patch.window ?? held.window,
      groupBy: patch.groupBy ?? held.groupBy,
      pageSize: patch.pageSize ?? held.pageSize,
    });
  }, [store, machineId]);

  const setSort = useCallback((next: MachineSessionSort) => update({ sort: next }), [update]);
  const setWindow = useCallback((next: MachineSessionWindow) => update({ window: next }), [update]);
  const setGroupBy = useCallback((next: MachineSessionGroupBy) => update({ groupBy: next }), [update]);
  const setPageSize = useCallback((next: MachineSessionPageSize) => update({ pageSize: next }), [update]);

  return { sort, window, groupBy, pageSize, setSort, setWindow, setGroupBy, setPageSize };
}
