export type { AdapterAvailability, AvailabilityProbeDeps } from "./internal/availability.js";
export { createAvailabilityProbe } from "./internal/availability.js";
export {
  claudeAvailability,
  claudeAvailabilityProbe,
  codexAvailability,
  codexAvailabilityProbe,
} from "./availability.js";

export type {
  NormalizedEvent,
  AdapterCapabilities,
  SpawnOptions,
  AgentSession,
  AgentAdapter,
  ApprovalDecider,
  PtyChannel,
} from "./types.js";

export { AsyncEventQueue } from "./internal/queue.js";
export { FakeAdapter } from "./testing/fake.js";

export { ClaudeAdapter } from "./claude/adapter.js";
export { normalizeClaude } from "./claude/normalize.js";

export { CodexSdkAdapter } from "./codex-sdk/adapter.js";
export { normalizeCodexSdk } from "./codex-sdk/normalize.js";

export { CodexAppServerAdapter } from "./codex-app-server/adapter.js";
export { normalizeAppServerNotification } from "./codex-app-server/normalize.js";
export { JsonRpcClient } from "./codex-app-server/client.js";

export { FileTailer } from "./mirror/tail.js";
export type { TranscriptNormalizeOptions } from "./mirror/transcript.js";
export { ClaudeTailAdapter, ReadOnlySessionError } from "./claude-tail/adapter.js";
export { normalizeClaudeTranscriptLine } from "./claude-tail/normalize.js";
export { locateClaude } from "./claude-tail/locate.js";
export type { MirrorLocation } from "./claude-tail/locate.js";

export { ClaudePtyAdapter, STRIPPED_CHILD_ENV, claudePtyArgv, ptyChildEnv } from "./pty/adapter.js";
export type { ClaudePtyDeps } from "./pty/adapter.js";
export {
  APPROVAL_PATH, APPROVAL_TOKEN_HEADER, MAX_APPROVAL_BODY_BYTES, MAX_INFLIGHT_PER_SESSION,
  PtyApprovalGate, hookOutput, readHookPayload,
} from "./pty/approval-gate.js";
export type { ApprovalTarget, HookDecision, HookRequest } from "./pty/approval-gate.js";
export {
  APPROVAL_HOOK_PROGRAM, APPROVAL_TIMEOUT_ENV, APPROVAL_TOKEN_ENV, APPROVAL_URL_ENV,
  DEFAULT_APPROVAL_DEADLINE_MS, DEFAULT_APPROVAL_MATCHER, DEFAULT_HOOK_TIMEOUT_S,
  DEFAULT_SHIM_DEADLINE_MS, approvalHookCommand, approvalHookSettings,
} from "./pty/approval-hook.js";
export type { ApprovalHookSettings } from "./pty/approval-hook.js";
export { MAX_DECIDER_CHARS, SessionApprovals, describeDecider } from "./pty/session-approvals.js";
export { PtyUnavailableError, loadNodePty, setNodePtyForTest, spawnPty } from "./pty/node-pty.js";
export type { PtyHandle, SpawnPtyOptions } from "./pty/node-pty.js";
export {
  SHELL_ENV_ALLOWLIST, SHELL_KILL_GRACE_MS, defaultShellFor, isElevated, killProcessTree,
  shellChildEnv, spawnShell,
} from "./pty/shell.js";
export type { ShellHandle, SpawnShellDeps, SpawnShellOptions } from "./pty/shell.js";

export { CodexTailAdapter } from "./codex-tail/adapter.js";
export { locateCodex } from "./codex-tail/locate.js";
export { normalizeCodexRollout } from "./codex-tail/normalize.js";
