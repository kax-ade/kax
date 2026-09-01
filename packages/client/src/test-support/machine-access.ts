import type { MachineAccess, MachinePermission } from "@cadre/protocol";

/**
 * A `machineId -> permission` map as the **rows** `setMachineAccess` takes.
 *
 * The setter takes rows because `GET /machines/access` answers with rows, and one call has to fill
 * both the permission map and the sharing map without them landing out of step (see
 * `RelayContext.machineSharing`). A map is still the readable shape for a case whose subject is one
 * permission per machine, so this is the conversion — in one place rather than in the four `mount`
 * helpers that want it, which is what keeps a change to the row shape from touching all four.
 *
 * It deliberately sets **no `shared` member**. That member is what the relay sends to a machine's
 * *owner* alone, and omitting it is what makes the client draw the permission glyph rather than the
 * sharing padlock — so every case built through this helper is a case about somebody else's machine,
 * which is what the existing permission suites are all about. A case about the switch itself passes
 * its own rows; see `MachineSharingToggle.test.tsx`.
 */
export function accessRows(access: Map<string, MachinePermission>): MachineAccess[] {
  return [...access].map(([machineId, permission]) => ({ machineId, permission }));
}
