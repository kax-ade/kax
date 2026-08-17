export { AdapterRegistry } from "./registry.js";
export type { AdapterAdvertisement } from "./registry.js";
export { Session } from "./session.js";
export { SessionManager } from "./manager.js";
export { RelayForwarder } from "./forwarder.js";
export type { RelayForwarderOptions } from "./forwarder.js";
export type { DaemonEventHandler, LocateTranscript, SessionManagerArchiveDeps, SessionManagerDeps } from "./manager.js";
export { SqliteConversationStore } from "./conversation/store.js";
export type { ArtifactRecord, BindingRecord, ConversationRecord, ConversationStore, LiveSessionRecord } from "./conversation/store.js";
export { DEFAULT_PTY_RING_BYTES, PtyRing } from "./pty/ring.js";
export type { PtySnapshotBytes } from "./pty/ring.js";
export {
  DEFAULT_PTY_COALESCE_MS, DEFAULT_PTY_HIGH_WATER_BYTES, DEFAULT_PTY_IDLE_DEBOUNCE_MS,
  DEFAULT_PTY_MAX_PAUSE_MS, DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES, MAX_PENDING_BATCH_BYTES,
  PtyBridge, decodePtyInput,
} from "./pty/bridge.js";
export type { PtyBridgeOptions, PtySubscriber } from "./pty/bridge.js";
export {
  CaptureLoop, DEFAULT_CLEANUP_PERIOD_DAYS, TranscriptVault, cleanupThreat, readCleanupPeriodDays,
} from "./conversation/vault.js";
export type { CaptureResult, CleanupThreat } from "./conversation/vault.js";
export { ClaudeLiveness, defaultProcessProbe } from "./liveness.js";
export { CodexLiveness, VendorLiveness } from "./liveness-codex.js";
export type { ClaudeLivenessOptions, LiveSessionEntry, LivenessProbe, ProcessProbe, RegistrySnapshot } from "./liveness.js";
export { MirrorDiscovery } from "./mirror-discovery.js";
export type { MirrorDiscoveryOptions, MirrorSource } from "./mirror-discovery.js";
export { InMemoryContactChannel } from "./contact-channel.js";
export type { ContactChannel, ApprovalContext, ChannelDecision } from "./contact-channel.js";
export { GitProvider } from "./vcs/git-provider.js";
export { NoneProvider } from "./vcs/none-provider.js";
export { PerforceProvider } from "./vcs/perforce-provider.js";
export { VcsRegistry } from "./vcs/registry.js";
export type { VcsProvider } from "./vcs/provider.js";
export { JsonProjectStore } from "./projects/store.js";
export type { ProjectStore } from "./projects/store.js";
export { ProjectRegistry } from "./projects/project-registry.js";
export { WorktreeManager } from "./projects/worktree-manager.js";
export { WorktreeWatcher } from "./projects/worktree-watcher.js";
export { ProjectManager } from "./projects/project-manager.js";
export { FsManager, FS_COMMAND_TYPES, isFsCommand, fsErrorFrom } from "./fs/fs-manager.js";
export type { FsCommand, FsManagerDeps } from "./fs/fs-manager.js";
export {
  FsAuthorizer, canWrite, fsDenial, fsRootsFrom, isRelayConnection, localOwnerRoleResolver,
} from "./fs/authorizer.js";
export type {
  FsAccess, FsAuthorizerDeps, FsDecision, FsRequester, FsRoleResolver, FsRootGrant, FsRootKind,
} from "./fs/authorizer.js";
export {
  DEFAULT_MAX_SHELLS_GLOBAL, DEFAULT_MAX_SHELLS_PER_PRINCIPAL, DEFAULT_MAX_SHELLS_PER_PROJECT,
  DEFAULT_SHELL_OPEN_BURST, DEFAULT_SHELL_OPEN_WINDOW_MS, ShellManager, isShellCommand,
} from "./shell/manager.js";
export type { ShellLimits, ShellManagerDeps } from "./shell/manager.js";
export { authorizeShell, ownsTerminal, shellDenial } from "./shell/authorizer.js";
export type {
  ShellAuthorizerDeps, ShellDecision, ShellDenialReason, ShellRequester,
} from "./shell/authorizer.js";
export { ShellProcessRegistry, imageMatches } from "./shell/registry.js";
export type { ShellProcessRecord, ShellProcessRegistryDeps } from "./shell/registry.js";
export { RequestRegistry, type RequestHandle } from "./requests.js";
export * from "./archive/index.js";
// The TypeScript adapter layer, which used to be `@cadre/adapter` and now has no consumer outside
// this package and the GUI E2E suites that stand it up. See `src/adapter/index.ts`.
export * from "./adapter/index.js";
