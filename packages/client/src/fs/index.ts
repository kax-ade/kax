/**
 * The filesystem seam.
 *
 * One implementation, for every machine: {@link createDaemonFileSystem} over
 * {@link createDaemonFsClient}. There is no local variant. The Tauri `plugin-fs` seam that used to
 * serve the machine the GUI runs on is gone - it could not express "who is asking", which is the
 * question that decides the answer as soon as a second person drives this machine (decisions doc
 * §2.2, D1).
 */

export * from "./types.js";
export { assertUnderRoot, isUnderRoot, normalize } from "./sandbox.js";
export {
  DaemonFsClient,
  createDaemonFsClient,
  type BinaryFrameIn,
  type DaemonFsClientOptions,
  type FsRequestOptions,
  type FsWire,
  type ReadFileResult,
} from "./daemonClient.js";
export {
  createDaemonFileSystem,
  type CancellableFileSystem,
  type DaemonFileSystemOptions,
} from "./daemon.js";
