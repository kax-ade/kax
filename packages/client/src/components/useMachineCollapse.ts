/**
 * Whether a machine's session list is folded away.
 *
 * A stub in the shape the real thing needs. Track B of the 2026-08-21 design fills it in: collapsed
 * machine ids join `PersistedSettings` beside `dockLayout`, written through the existing
 * `saveSettings(currentSettings(get))` one-liner, so a machine folded away stays folded across a
 * restart.
 *
 * It exists now, as its own module, so that `MachineSection` can be written once against its final
 * shape -- already rendering the chevron, already gating the list on `collapsed` -- and track B never
 * has to touch that component.
 */
export interface MachineCollapse {
  collapsed: boolean;
  toggle: () => void;
}

const EXPANDED: MachineCollapse = { collapsed: false, toggle: () => {} };

export function useMachineCollapse(machineId: string): MachineCollapse {
  // `machineId` is unused until the persisted set exists. Taking it now rather than widening the
  // signature later keeps the one call site stable across track B.
  void machineId;
  return EXPANDED;
}
