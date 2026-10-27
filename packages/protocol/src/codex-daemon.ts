import { z } from "./zod.js";
import { MachineId, RequestId } from "./primitives.js";

/** Restart Codex's shared local app-server daemon on one machine. Owner only. */
export const MachineCodexDaemonRestartCmd = z.object({
  type: z.literal("machine.codexDaemon.restart"),
  machineId: MachineId,
  requestId: RequestId,
});
export type MachineCodexDaemonRestartCmdMsg = z.infer<typeof MachineCodexDaemonRestartCmd>;

/** The configured Codex CLI completed `app-server daemon restart` successfully. */
export const MachineCodexDaemonResult = z.object({
  type: z.literal("machine.codexDaemon.result"),
  machineId: MachineId,
  requestId: RequestId,
});
export type MachineCodexDaemonResultMsg = z.infer<typeof MachineCodexDaemonResult>;
