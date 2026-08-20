import { useCallback } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";

/**
 * Whether a machine's session list is folded away.
 *
 * Backed by `collapsedMachines` in the store, which rides in `PersistedSettings` beside `dockLayout`
 * and is written through `saveSettings` by the setter -- so a machine folded away stays folded across
 * a restart. See the 2026-08-21 chats design, section 3.5.
 *
 * It is its own module, rather than three lines inside `MachineSection`, so that the component could
 * be written once against this shape -- already rendering the chevron, already gating the list on
 * `collapsed` -- while the persistence landed separately.
 */
export interface MachineCollapse {
  collapsed: boolean;
  toggle: () => void;
}

export function useMachineCollapse(machineId: string): MachineCollapse {
  /*
   * Two narrow selectors rather than one that builds an object, and a *boolean* rather than the
   * record itself. Both matter: selecting `s.collapsedMachines` would re-render every machine row on
   * screen whenever any one machine folds, because the setter replaces the whole record; selecting a
   * boolean means a row only re-renders when its own answer changed. `setMachineCollapsed` is a
   * stable reference on the store, so reading it through a selector costs nothing.
   */
  const collapsed = useSessionState((s) => s.collapsedMachines[machineId] === true);
  const store = useStoreApi();

  /*
   * The target is read from the store at call time rather than from the rendered `collapsed` above,
   * because the setter takes a target state rather than a flip -- it deletes the key when unfolding,
   * so that "never folded" and "unfolded again" are one entry-free state in the persisted document.
   * A closed-over `collapsed` would make two calls that land before a re-render both write the same
   * target, and the setter's own no-op guard would then swallow the second: fold, fold, still folded.
   * Reading `getState()` also keeps this callback stable across a fold, so the button it is attached
   * to does not get a new handler every time its own machine's answer changes.
   */
  const toggle = useCallback(() => {
    const state = store.getState();
    state.setMachineCollapsed(machineId, state.collapsedMachines[machineId] !== true);
  }, [store, machineId]);

  return { collapsed, toggle };
}
