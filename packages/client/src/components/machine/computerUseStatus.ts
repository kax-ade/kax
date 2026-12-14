import type { MachineComputerUseResultMsg } from "@kax/protocol";

type Snapshot = Pick<MachineComputerUseResultMsg, "resolution" | "enabled" | "installing" | "active">;

/** What the status line says, from the snapshot alone. */
export function computerUseStatus(snapshot: Snapshot) {
  const { resolution } = snapshot;
  if (resolution.unsupported !== null) return "machine.computerUse.statusUnsupported";
  if (snapshot.installing) return "machine.computerUse.statusInstalling";
  if (resolution.driver === null) return "machine.computerUse.statusNotInstalled";
  if (!snapshot.enabled) return "machine.computerUse.statusOff";
  if (!snapshot.active) return "machine.computerUse.statusNeedsAccess";
  return "machine.computerUse.statusReady";
}
