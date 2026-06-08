import type { SessionSummary } from "@cadre/protocol";
import type { FileSystem } from "./types.js";
import { RemoteUnsupportedError } from "./types.js";
import { createLocalFileSystem } from "./local.js";

export * from "./types.js";
export { assertUnderRoot, isUnderRoot } from "./sandbox.js";

/** Picks the FileSystem impl for a session. v1: local only; remote is deferred. */
export function createFileSystem(session: SessionSummary, localMachineId: string): FileSystem {
  if (session.machineId === localMachineId) {
    return createLocalFileSystem(session.cwd);
  }
  throw new RemoteUnsupportedError(session.machineId);
}
