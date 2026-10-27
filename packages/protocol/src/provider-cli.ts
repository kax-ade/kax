import { z } from "./zod.js";
import { MachineId, RequestId, Vendor } from "./primitives.js";

/**
 * **Updating a vendor's CLI in place**, from its own update command (`claude update`,
 * `codex update`). Two round trips, so the person confirms exactly what will happen first:
 *
 * 1. `machine.providerCli.plan` lists every process on the machine running that vendor's CLI --
 *    CADRE's own sessions *and* everything else (a terminal, an IDE agent) -- and the command the
 *    update will run. Nothing is changed.
 * 2. `machine.providerCli.update` stops CADRE's own sessions for the vendor, ends every running
 *    process of that CLI on the machine, and then runs its update command.
 *
 * Every process is ended, not only CADRE's: a CLI that updates its binary in place leaves any
 * process still running on the old build, and the reader asked for the update to take effect.
 * Owner only, over every transport. A vendor whose descriptor names no `cliUpdate` is refused.
 */
export const MachineProviderCliPlanCmd = z.object({
  type: z.literal("machine.providerCli.plan"),
  machineId: MachineId,
  requestId: RequestId,
  vendor: Vendor,
});
export type MachineProviderCliPlanCmdMsg = z.infer<typeof MachineProviderCliPlanCmd>;

/** One running process of the vendor's CLI, as the OS names it. */
export const ProviderCliProcess = z.object({
  pid: z.number().int().positive(),
  /** The executable's full path, as the OS reports it. */
  executable: z.string(),
  /**
   * The directory the process is working in -- which project a session is in, the thing a person
   * recognises it by. Absent where the OS will not say (Windows, or another user's process).
   */
  cwd: z.string().optional(),
  /**
   * When the OS says the process started, as an opaque token. A pid alone can be reused between the
   * plan and the update; the daemon signals a process only while its pid, executable and this token
   * all still match. Absent where the OS will not say -- and such a process cannot be verified, so it
   * is listed but never closed.
   */
  startToken: z.string().optional(),
});
export type ProviderCliProcess = z.infer<typeof ProviderCliProcess>;

export const MachineProviderCliPlan = z.object({
  type: z.literal("machine.providerCli.planned"),
  machineId: MachineId,
  requestId: RequestId,
  vendor: Vendor,
  /** The update command, argv-split: the resolved executable then its arguments. */
  command: z.array(z.string()),
  /** Every running process of this vendor's CLI the daemon can see, CADRE's own included. */
  processes: z.array(ProviderCliProcess),
  /** How many of CADRE's own sessions on this machine will be stopped first. */
  sessions: z.number().int().nonnegative(),
  /** Which ones: the update stops these and no others, so a chat started later is not stopped unseen. */
  sessionIds: z.array(z.string()),
});
export type MachineProviderCliPlanMsg = z.infer<typeof MachineProviderCliPlan>;

/**
 * Run the update the person confirmed. It carries that plan's `command` and `processes` back, and
 * the daemon acts **only on those**: it refuses when the command has changed since, and it closes a
 * listed process only while its pid, executable and start token still match. A process that started
 * after the confirmation is not closed -- it was never shown -- and is reported in `unconfirmed`.
 */
export const MachineProviderCliUpdateCmd = z.object({
  type: z.literal("machine.providerCli.update"),
  machineId: MachineId,
  requestId: RequestId,
  vendor: Vendor,
  command: z.array(z.string()),
  processes: z.array(ProviderCliProcess),
  sessionIds: z.array(z.string()),
});
export type MachineProviderCliUpdateCmdMsg = z.infer<typeof MachineProviderCliUpdateCmd>;

/**
 * Output from the update command **while it runs**, in the order it was written: a download can take
 * minutes, and a person watching a spinner cannot tell progress from a hang. Correlated by
 * `requestId`; the final `machine.providerCli.updated` (or the refusal) still carries the whole tail.
 */
export const MachineProviderCliOutput = z.object({
  type: z.literal("machine.providerCli.output"),
  machineId: MachineId,
  requestId: RequestId,
  vendor: Vendor,
  /** One or more whole lines, newline-terminated. */
  text: z.string(),
});
export type MachineProviderCliOutputMsg = z.infer<typeof MachineProviderCliOutput>;

/** The update command finished successfully. A failure is the request's ordinary refusal. */
export const MachineProviderCliUpdated = z.object({
  type: z.literal("machine.providerCli.updated"),
  machineId: MachineId,
  requestId: RequestId,
  vendor: Vendor,
  /** CADRE sessions stopped before the update. */
  sessions: z.number().int().nonnegative(),
  /** Processes ended before the update, CADRE's own included. */
  ended: z.number().int().nonnegative(),
  /** Confirmed processes still running when the update started -- another user's, or one that ignored it. */
  survivors: z.array(ProviderCliProcess),
  /** Processes of the CLI that started after the confirmation, left running because nobody saw them. */
  unconfirmed: z.array(ProviderCliProcess),
  /** The update command's own output, bounded. */
  output: z.string(),
});
export type MachineProviderCliUpdatedMsg = z.infer<typeof MachineProviderCliUpdated>;
