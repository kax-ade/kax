import type { SessionSummary } from "@cadre/protocol";
import type { FileSystem } from "./types.js";
import { RemoteUnsupportedError } from "./types.js";
import { platform as defaultPlatform, type Platform } from "../platform/index.js";

export * from "./types.js";
export { assertUnderRoot, isUnderRoot } from "./sandbox.js";

/** Picks the FileSystem impl for a session. v1: local only; remote is deferred. */
export async function createFileSystem(
  session: SessionSummary,
  localMachineId: string,
  platform: Platform = defaultPlatform,
): Promise<FileSystem> {
  if (session.machineId === localMachineId) {
    const fs = await platform.createLocalFileSystem(session.cwd);
    if (fs) return fs;
  }
  throw new RemoteUnsupportedError(session.machineId);
}
