import { z } from "./zod.js";
import { MachineId, RequestId } from "./primitives.js";

/**
 * # Computer use
 *
 * Whether the agents a machine's daemon runs may see and operate that machine's screen, through
 * trycua's MIT-licensed `cua-driver` speaking MCP. CADRE ships no driver: it is found where its
 * own installer puts it, or downloaded once when a person asks for that from Settings -- the shape
 * `machine.node.*` has, and for its reason: nothing here fetches anything a person did not click
 * for.
 *
 * **On by default once a driver is present.** The switch stores only the opt-out, so a machine
 * that has never visited the page gives its sessions computer use as soon as a driver is
 * installed. Every session the owner starts on the machine gets it, whichever vendor runs it; a
 * collaborator's session over a relay does not.
 *
 * Machine-scoped like `machine.node.*`: the answer describes the box the daemon runs on, which is
 * the only screen its sessions could drive.
 */

/** A driver the daemon probed and found to run. */
export const ComputerUseDriver = z.object({
  path: z.string().min(1),
  /** As `cua-driver --version` printed it -- `0.38.0`. */
  version: z.string().min(1),
});
export type ComputerUseDriverMsg = z.infer<typeof ComputerUseDriver>;

/**
 * One operating-system permission the driver needs (macOS: Accessibility and Screen Recording,
 * both granted to `CuaDriver.app`). `unknown` when the driver could not say -- its status command
 * answers through its own background app, which is not running until something starts it.
 */
export const ComputerUsePermissionState = z.enum(["granted", "denied", "unknown"]);
export type ComputerUsePermissionState = z.infer<typeof ComputerUsePermissionState>;

export const ComputerUsePermissions = z.object({
  accessibility: ComputerUsePermissionState,
  screenRecording: ComputerUsePermissionState,
});
export type ComputerUsePermissionsMsg = z.infer<typeof ComputerUsePermissions>;

/** What the daemon knows about computer use on its machine right now. */
export const ComputerUseResolution = z.object({
  /** The driver sessions would be given, or `null` when none is installed or none runs. */
  driver: ComputerUseDriver.nullable(),
  /** Why there is no usable driver -- absent, or what probing the installed one found. */
  error: z.string().nullable(),
  /** The version a download would install -- what the Settings button offers. */
  managedVersion: z.string().min(1),
  /** Where a download installs it. `null` on a platform with no download. */
  installPath: z.string().nullable(),
  /** Why this platform has no download, or `null` when it has one. */
  unsupported: z.string().nullable(),
  /** The driver's permission grants, where the platform has any to ask for (macOS). */
  permissions: ComputerUsePermissions.nullable(),
});
export type ComputerUseResolutionMsg = z.infer<typeof ComputerUseResolution>;

/** Ask what this machine's computer use looks like. */
export const MachineComputerUseReadCmd = z.object({
  type: z.literal("machine.computerUse.read"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineComputerUseReadCmdMsg = z.infer<typeof MachineComputerUseReadCmd>;

/** Turn computer use on or off for the sessions this machine starts from now on. Owner only. */
export const MachineComputerUseWriteCmd = z.object({
  type: z.literal("machine.computerUse.write"),
  machineId: MachineId,
  enabled: z.boolean(),
  requestId: RequestId.optional(),
});
export type MachineComputerUseWriteCmdMsg = z.infer<typeof MachineComputerUseWriteCmd>;

/**
 * Download and install the pinned driver. Answered once the install has finished (or failed) --
 * tens of megabytes, so the caller's deadline has to allow for a download. Owner only.
 */
export const MachineComputerUseInstallCmd = z.object({
  type: z.literal("machine.computerUse.install"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineComputerUseInstallCmdMsg = z.infer<typeof MachineComputerUseInstallCmd>;

/**
 * Ask the operating system for the driver's permissions (macOS): starts `CuaDriver.app`, which
 * explains and requests Accessibility and Screen Recording itself. Answered as soon as the request
 * is made; the grants arrive when the person clicks through System Settings. Owner only.
 */
export const MachineComputerUseGrantCmd = z.object({
  type: z.literal("machine.computerUse.grant"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineComputerUseGrantCmdMsg = z.infer<typeof MachineComputerUseGrantCmd>;

/**
 * The answer to every `machine.computerUse.*` command, and the uncorrelated broadcast after a
 * write or an install so every local window shows the same state.
 */
export const MachineComputerUseResult = z.object({
  type: z.literal("machine.computerUse.result"),
  machineId: MachineId,
  requestId: RequestId.optional(),
  resolution: ComputerUseResolution,
  /** The owner's switch. `true` unless turned off; sessions get it only when a driver runs too. */
  enabled: z.boolean(),
  /** An install is in progress on this daemon. */
  installing: z.boolean(),
  /**
   * Whether a session started now gets computer use: switched on, a driver that runs, and (macOS)
   * set up -- access requested once, or both grants reported by the driver.
   */
  active: z.boolean(),
});
export type MachineComputerUseResultMsg = z.infer<typeof MachineComputerUseResult>;
