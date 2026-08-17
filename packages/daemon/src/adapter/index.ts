/**
 * **The TypeScript adapter layer, in the only package that still uses it.**
 *
 * This was `packages/adapter`. The Rust daemon (`crates/cadre-adapter`) drives every vendor now, so
 * the three SDK drivers — `ClaudeAdapter`, `CodexSdkAdapter`, `CodexAppServerAdapter` — were deleted
 * outright, and what survives here does so only because the **TypeScript** `SessionManager` in this
 * package and the GUI E2E suites that stand it up still call it. It has no other consumer: the
 * pure normalizers the client's in-page archive reader needs stayed behind in `@cadre/adapter`,
 * which is now nothing but those.
 *
 * So this directory is not a home, it is a holding pen. When the GUI E2E suites move onto the
 * out-of-process Rust daemon, `packages/daemon` goes, and every file under `src/adapter/` goes with
 * it. Nothing new should be added here.
 */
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

export { FileTailer } from "./mirror/tail.js";
export { ClaudeTailAdapter, ReadOnlySessionError } from "./claude-tail/adapter.js";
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

/**
 * The Claude *transcript* normalizer, which is owned here rather than by `@cadre/adapter`.
 *
 * It looks like it belongs beside `normalizeCodexRollout` in the browser package, and it would if
 * a caller could use it alone. It cannot: a transcript is a DAG, and rendering one correctly needs
 * `ClaudeThread` (`./claude-tail/thread.ts`) to resolve rewinds and subagent lanes before any line
 * is normalized. Its only caller today is the tail adapter here.
 */
export { normalizeClaudeTranscriptLine } from "./claude-tail/normalize.js";

// Re-exported, not owned: these live in `@cadre/adapter` because the browser calls them.
export { normalizeClaude, normalizeCodexRollout } from "@cadre/adapter/normalize";
export type { TranscriptNormalizeOptions } from "@cadre/adapter/normalize";
