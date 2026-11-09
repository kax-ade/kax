import { z } from "./zod.js";
import { MachineId, RequestId } from "./primitives.js";

/**
 * # Node runtime
 *
 * Which Node.js a machine's daemon runs a plugin's background service with. CADRE ships none:
 * the runtime is found on the machine (an explicit path from settings, else `node` on `PATH`),
 * or downloaded once into the state directory when a person asks for that from Settings. The
 * shape follows Zed's `NodeRuntime`, minus the automatic download -- nothing here fetches
 * anything a person did not click for.
 *
 * Machine-scoped and local-only, like `machine.name.*`: the answer describes the box the daemon
 * runs on, which is the only box that matters for a service that daemon spawns.
 */

/** Where an acceptable Node came from, in the order the daemon prefers them. */
export const NodeRuntimeSource = z.enum(["configured", "system", "managed"]);
export type NodeRuntimeSource = z.infer<typeof NodeRuntimeSource>;

/** A Node the daemon probed and found acceptable: it ran, and its version meets the minimum. */
export const NodeRuntimeLocated = z.object({
  path: z.string().min(1),
  /** As `node --version` printed it, without the leading `v` -- `22.12.0`. */
  version: z.string().min(1),
  source: NodeRuntimeSource,
});
export type NodeRuntimeLocatedMsg = z.infer<typeof NodeRuntimeLocated>;

/**
 * What the daemon knows about Node on its machine right now.
 *
 * `node` is what the next service spawn would run; the three candidates under it are reported
 * separately so Settings can say *why* -- a configured path that does not run is a different
 * sentence from a system Node that is too old, and neither should be mistaken for "not found".
 */
export const NodeRuntimeResolution = z.object({
  node: NodeRuntimeLocated.nullable(),
  /** The `node.path` in `config.json`, with what probing it found. `null` when none is set. */
  configured: z
    .object({
      path: z.string().min(1),
      /** Its version when it is acceptable, else `null` with `error` saying why. */
      version: z.string().nullable(),
      error: z.string().nullable(),
    })
    .nullable(),
  /** `node` on the daemon's `PATH`, when one runs and is new enough. */
  system: NodeRuntimeLocated.nullable(),
  /** Why the system Node was not acceptable: absent, or the version it reported. `null` when it is. */
  systemError: z.string().nullable(),
  /** The runtime CADRE downloaded into its state directory, when one is installed and runs. */
  managed: NodeRuntimeLocated.nullable(),
  /** The version a download would install -- what the Settings button offers. */
  managedVersion: z.string().min(1),
  /** The oldest major the daemon accepts. */
  minimumMajor: z.number().int().positive(),
});
export type NodeRuntimeResolutionMsg = z.infer<typeof NodeRuntimeResolution>;

/** Ask which Node this machine would run a service with, and what else it can see. */
export const MachineNodeReadCmd = z.object({
  type: z.literal("machine.node.read"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineNodeReadCmdMsg = z.infer<typeof MachineNodeReadCmd>;

/**
 * Set or clear the explicit Node path. `null` clears it and resolution falls back to `PATH`
 * and the managed install; an empty string is refused, as `machine.name.write` refuses one, so
 * a cleared box and a deliberate reset stay different requests.
 */
export const MachineNodeWriteCmd = z.object({
  type: z.literal("machine.node.write"),
  machineId: MachineId,
  path: z.string().min(1).nullable(),
  /** The `version` the value on screen came with; semantics as `MachineNameWriteCmd.expectedVersion`. */
  expectedVersion: z.string().min(1).optional(),
  requestId: RequestId.optional(),
});
export type MachineNodeWriteCmdMsg = z.infer<typeof MachineNodeWriteCmd>;

/**
 * Download and install the managed Node into the daemon's state directory. Answered once the
 * install has finished (or failed) with the resolution as it stands then -- tens of seconds on a
 * slow link, so the caller's deadline has to allow for a download, not a file read.
 */
export const MachineNodeInstallCmd = z.object({
  type: z.literal("machine.node.install"),
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineNodeInstallCmdMsg = z.infer<typeof MachineNodeInstallCmd>;

/**
 * The answer to every `machine.node.*` command, and the uncorrelated broadcast after a write or
 * an install so every local window shows the same runtime.
 */
export const MachineNodeResult = z.object({
  type: z.literal("machine.node.result"),
  machineId: MachineId,
  requestId: RequestId.optional(),
  resolution: NodeRuntimeResolution,
  /** What to send back as `expectedVersion` on the next write. */
  version: z.string(),
  /** A managed install is in progress on this daemon. */
  installing: z.boolean(),
});
export type MachineNodeResultMsg = z.infer<typeof MachineNodeResult>;
