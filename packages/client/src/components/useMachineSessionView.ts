import { useCallback } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import {
  DEFAULT_MACHINE_SESSION_VIEW,
  type MachineSessionSort,
  type MachineSessionWindow,
} from "../store/machineSessionView.js";

/**
 * One machine's session-list order and horizon, and the two ways to change them.
 *
 * Backed by `machineSessionViews` in the store, which rides in `PersistedSettings` beside
 * `collapsedMachines` -- so a machine narrowed to the last week stays narrowed across a restart.
 *
 * Its own module rather than local state in `MachineSection`, because the controls live on the
 * machine's header line and the rows they filter are built one component up in `ChatList`. Two
 * components reading the same per-machine answer is what a hook over the store is for; lifting the
 * state into `ChatList` would put the machine's own preference in a component that draws all of them.
 */
export interface MachineSessionViewControls {
  sort: MachineSessionSort;
  window: MachineSessionWindow;
  setSort: (sort: MachineSessionSort) => void;
  setWindow: (window: MachineSessionWindow) => void;
}

export function useMachineSessionView(machineId: string): MachineSessionViewControls {
  /*
   * Two selectors returning *strings*, not one returning the view object, and for the reason
   * `useMachineCollapse` spells out: the setter replaces the whole record, so selecting the record
   * -- or building an object inside the selector, which is a new identity every call -- re-renders
   * every machine on screen whenever any one of them changes. A string only differs when this
   * machine's own answer did.
   */
  const sort = useSessionState((s) => s.machineSessionViews[machineId]?.sort ?? DEFAULT_MACHINE_SESSION_VIEW.sort);
  const window = useSessionState((s) => s.machineSessionViews[machineId]?.window ?? DEFAULT_MACHINE_SESSION_VIEW.window);
  const store = useStoreApi();

  /*
   * Both halves are read from the store at call time rather than closed over from the render above.
   * The setter takes a whole view, so writing one field means supplying the other, and a stale
   * closure would quietly revert it -- pick a window, then pick a sort before the re-render, and the
   * window snaps back. Reading `getState()` also keeps these callbacks stable across a change, so a
   * menu does not get a new handler every time its own machine's answer moves.
   */
  const setSort = useCallback((next: MachineSessionSort) => {
    const state = store.getState();
    const held = state.machineSessionViews[machineId] ?? DEFAULT_MACHINE_SESSION_VIEW;
    state.setMachineSessionView(machineId, { sort: next, window: held.window });
  }, [store, machineId]);

  const setWindow = useCallback((next: MachineSessionWindow) => {
    const state = store.getState();
    const held = state.machineSessionViews[machineId] ?? DEFAULT_MACHINE_SESSION_VIEW;
    state.setMachineSessionView(machineId, { sort: held.sort, window: next });
  }, [store, machineId]);

  return { sort, window, setSort, setWindow };
}
