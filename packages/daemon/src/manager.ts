import { randomUUID } from "node:crypto";
import { uptime as osUptime } from "node:os";
import { basename } from "node:path";
import type { AgentAdapter, AgentSession } from "@cadre/adapter";
import type { ArchiveVendor, BindingSpec, ClientCommandMsg, DaemonEventMsg, McpServerConfig, ModeRefusal, PermissionWithdrawalCause, PresenceMsg, PresenceViewer, RebindTarget, RebindTier, Role, SessionErrorData, SessionOccupant, SessionEventMsg, SessionForkEvent, SessionMode, SessionRotateKeyEvent, SessionState, SessionSummary, ShareRole, SpawnArgs, SpawnTargetMsg, Vendor, Viewer } from "@cadre/protocol";
import { endpointEnv, isTerminalReportOnly, mcpNames, modeRefusal, OUT_OF_BAND_SEQ, rebindTier, redactEndpoint, reservedCliFlag, reservedCliFlagRefusal, reservedSpawnArg, reservedSpawnArgRefusal, tierExceeds } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { decodePtyInput, PtyBridge } from "./pty/bridge.js";
import type { ConversationStore, LiveSessionRecord } from "./conversation/store.js";
import { CaptureLoop, TranscriptVault } from "./conversation/vault.js";
import type { ContactChannel, ApprovalContext } from "./contact-channel.js";
import { Session } from "./session.js";
import { SessionKeyStore } from "./archive/key-store.js";
import { type ArchiveClientLike, readBytes, SessionArchiver, statSize } from "./archive/archiver.js";
import { restoreForkTranscript as defaultRestoreForkTranscript, type RestoreForkTranscript } from "./archive/fork.js";
import type { LivenessProbe } from "./liveness.js";

export type DaemonEventHandler = (event: DaemonEventMsg) => void;
export type ResolveSpawnTargetResult = { cwd: string; projectId: string; worktreeId?: string; ref?: string };

export interface SessionManagerArchiveDeps {
  client: ArchiveClientLike;
  /**
   * Resolves the archive client for a specific binding. A daemon paired to more than
   * one machine or relay needs one client per binding, since each carries its own
   * base URL and token. Falls back to `client` when absent or when it returns null.
   */
  clientFor?(machineId: string, bindingId?: string): ArchiveClientLike | null;
  locateTranscript(vendor: ArchiveVendor, sessionId: string, vendorSessionId?: string): Promise<string | null>;
  ownerUserIdFor(machineId: string, bindingId?: string): Promise<string | null>;
  workspaceIdFor(machineId: string, bindingId?: string): Promise<string | null>;
}

/** Creates the tailer for a deferred mirror. startOffset resumes an evicted tailer
 * exactly, so a re-attach does not re-emit lines the client already saw. */
export type MirrorFactory = (startOffset?: number) => Promise<AgentSession>;

interface DeferredMirror {
  factory: MirrorFactory;
  /** Continues seq numbering across evict / re-materialise. */
  startSeq: number;
  startOffset?: number;
  lastAttachedTick: number;
}

/** Live tailers across ALL vendors, not per source: MirrorDiscovery takes an
 * array of sources each with an array of roots, so a per-source cap would
 * multiply the ceiling by the number of vendors. See design D6. */
const DEFAULT_MAX_LIVE_MIRRORS = 8;

/**
 * The engine half of the conversation/binding split (§2), per live session.
 *
 * `conversationId` is durable and survives every rebind; everything else describes the *current*
 * binding and the ingredients needed to build the next one. Note the naming hazard: `bindingId`
 * elsewhere in this file is a **relay** binding (which daemon-to-relay connection a session belongs
 * to) and is unrelated to a {@link BindingSpec}.
 */
interface LiveConversation {
  conversationId: string;
  binding: BindingSpec;
  machineId: string;
  cwd: string;
  /** Passthrough adapter args: everything except the typed binding keys. */
  args: Record<string, unknown>;
  env?: Record<string, string>;
  mcpServers?: Record<string, McpServerConfig>;
  ownerUserId?: string;
  /** The vendor transcript this conversation resumes from. Known late for Codex. */
  nativeSessionId?: string;
}

/** Locates a vendor transcript on disk. Shared with archival, but durability does not require it. */
export type LocateTranscript = (vendor: ArchiveVendor, sessionId: string, vendorSessionId?: string) => Promise<string | null>;

/** How often owned transcripts are mirrored to `~/.cadre/transcripts` (§2.2 layer 2). */
const DEFAULT_CAPTURE_INTERVAL_MS = 10_000;

/** Daemon-side deadline on a {@link ContactChannel} answer. See `channelTimeoutMs`. */
const DEFAULT_CHANNEL_TIMEOUT_MS = 15 * 60_000;

/**
 * Composite key for the escalation map: requestIds are unique per session, not globally.
 *
 * NUL as the separator rather than a dash or a colon: both of those occur inside real sessionIds
 * and requestIds, and a separator that can appear in a component lets two different pairs collide
 * on one key - which is the bug this composite exists to prevent.
 */
function escalationKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

export interface SessionManagerDeps {
  registry: AdapterRegistry;
  newId?: () => string;
  /**
   * Ids for durable conversations (§2).
   *
   * A *separate* generator from {@link newId} on purpose: a conversation id and a session id name
   * different things with different lifetimes, and drawing both from one counter would make them
   * look like the same sequence to anyone reading a log.
   */
  newConversationId?: () => string;
  now?: () => string;
  /** Max mirrors holding a live tailer, across all vendors combined. Default 8. */
  maxLiveMirrors?: number;
  turnTimeoutMs?: number;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
  contactChannel?: ContactChannel;
  escalationGraceMs?: number;
  /**
   * How long the daemon waits for a {@link ContactChannel} to answer before giving up on it.
   *
   * The interface documents that a channel resolves `undefined` on its own timeout, but a daemon
   * that trusts that is trusting third-party code with its liveness: a channel that never settles
   * leaves the prompt unanswered forever *and* holds the pending promise. Default 15 minutes —
   * long enough for a person to read a Slack message, short enough to be a bound.
   */
  channelTimeoutMs?: number;
  resolveTarget?: (target: SpawnTargetMsg) => Promise<ResolveSpawnTargetResult>;
  sessionKeyStore?: SessionKeyStore;
  archive?: SessionManagerArchiveDeps;
  restoreForkTranscript?: RestoreForkTranscript;
  onSessionKeyRotated?: (sessionId: string, newKey: string) => void | Promise<void>;
  /** Attempts to locate a transcript before giving up (Codex ids arrive late). */
  archiveLocateAttempts?: number;
  archiveLocateDelayMs?: number;
  /**
   * Durable conversation/binding metadata (§2.2). Optional: without it the split still works
   * in-memory for the life of the daemon, it simply does not survive a restart.
   */
  conversations?: ConversationStore;
  /**
   * Local transcript durability (§2.2 layers 2 and 3). Requires {@link locateTranscript} to know
   * where the vendor keeps the file; absent, nothing is copied and nothing is restored.
   */
  vault?: TranscriptVault;
  locateTranscript?: LocateTranscript;
  captureIntervalMs?: number;
  /**
   * Where a vendor transcript *would* live for a native id and cwd.
   *
   * Needed only to restore one the vendor has already deleted — which is exactly the case
   * {@link locateTranscript} cannot answer, because there is no file to find. Injected rather than
   * derived here: the directory layout is the host's knowledge (`cli/src/host.ts` already owns
   * `claudeProjectsRoot` and `claudeProjectHashFor`).
   */
  vendorTranscriptPath?: (vendor: Vendor, nativeSessionId: string, cwd: string) => string | undefined;
  /** Retained terminal bytes per PTY binding, for late-joiner snapshots (§7.4). Default 256 KiB. */
  ptyRingBytes?: number;
  /** Trailing coalescing window for `pty.output`. Default 8 ms; 0 sends every chunk immediately. */
  ptyCoalesceMs?: number;
  /** Quiet time before `pty.activity { idle: true }`. Default 750 ms. */
  ptyIdleDebounceMs?: number;
  /** Aggregate subscriber backlog at which the PTY is paused for backpressure. Default 1 MiB. */
  ptyHighWaterBytes?: number;
  /** Per-subscriber backlog at which its terminal subscription is cut. Default 8 MiB. */
  ptySubscriberLimitBytes?: number;
  /**
   * Is this pid still running? Injected so {@link SessionManager.reconcileLiveSessions} is testable
   * without spawning processes; defaults to a signal-0 probe.
   */
  isProcessAlive?: (pid: number) => boolean;
  /**
   * When this machine last booted, in epoch ms. Injected for the same reason as the clock: a test
   * that has to reboot a machine to exercise a branch cannot exercise it.
   */
  bootedAt?: () => number;
  /**
   * What tells `controlled` from `dead` for a conversation this daemon does not execute.
   *
   * **Absent means every such conversation reads `controlled`**, which is the cautious branch and
   * the correct default: a daemon with no way to look must not conclude that nothing is running.
   */
  liveness?: LivenessProbe;
}

/**
 * Does a pid still name a running process?
 *
 * `kill(pid, 0)` performs the permission check and the existence check and sends nothing. `EPERM`
 * counts as **alive**: the process exists and belongs to somebody else, which is precisely the case
 * where deleting the row would be wrong.
 *
 * The caveat §3.3 states applies and is why this is a reaper rather than an enforcement gate: pids
 * are reused, and `live_session` carries no `procStart` to defeat that, so "alive" is really "a
 * process with that number exists".
 */
/** Reads of `live_session` at startup before the guard gives up. See `reconcileLiveSessions`. */
const LIVE_SESSION_READ_ATTEMPTS = 3;
/** Base delay between those reads; multiplied by the attempt number. */
const LIVE_SESSION_READ_RETRY_MS = 50;

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface SessionForkContext {
  machineId: string;
  machineSecretKey: string;
  bindingId?: string;
}

export class SessionManager {
  private readonly registry: AdapterRegistry;
  private readonly newId: () => string;
  private readonly newConversationId: () => string;
  private readonly now: () => string;
  private readonly turnTimeoutMs: number;
  private readonly scheduleTimeout: (cb: () => void, ms: number) => () => void;
  // sessionId → current turn holder. Advisory: never gates input. cancel() stops the
  // idle lease; expiresAt is cosmetic (client countdown). See spec §4.
  private readonly turns = new Map<string, { holder: Viewer; connectionId: string; cancel: () => void; expiresAt: string }>();
  private readonly sessions = new Map<string, Session>();
  private readonly summaries = new Map<string, SessionSummary>();
  // Mirrors discovered but not tailed: the summary is registered eagerly (so session.list
  // and the relay roster are unchanged) while the tailer costs nothing until the first
  // session.attach. Re-populated on eviction with the offset to resume from. See design D1/D6.
  private readonly deferredMirrors = new Map<string, DeferredMirror>();
  private readonly materialising = new Map<string, Promise<void>>();
  // Mirrors with a live tailer, LRU-ordered by lastAttachedTick (a monotonic counter,
  // so ordering needs no clock). The cap lives here because this is the only place that
  // sees mirrors from every source.
  private readonly liveMirrors = new Map<string, { factory: MirrorFactory; lastAttachedTick: number }>();
  // Sessions being evicted back to deferred: their close is an internal cache decision,
  // not an end, so it must not emit a lifecycle change. The promise lets an attach that
  // races the eviction wait for the deferred entry instead of failing.
  private readonly evicting = new Map<string, Promise<void>>();
  private mirrorTick = 0;
  private liveMirrorCapWarned = false;
  private readonly maxLiveMirrors: number;
  private readonly sessionBindings = new Map<string, string>();
  private readonly handlers = new Set<DaemonEventHandler>();
  /**
   * How this daemon came to know about a session — **internal bookkeeping, never on the wire**.
   *
   * This is what is left of `SessionClass` after the liveness model replaced it, and the reduction
   * is the point: origin answers exactly two questions, both of them about *files on disk* rather
   * than about what a user may do. `spawned` means CADRE launched the process, so its transcript is
   * CADRE's to claim from discovery and to copy into the vault; `discovered` means discovery found
   * the transcript, so evicting it from the roster is a cache decision rather than ending anything.
   *
   * Every other consumer of the old class was asking who controls the session now, and those all
   * moved to {@link stateOf}. Keeping origin *here* rather than on `SessionSummary` is what stops it
   * being read as a permission again.
   */
  private readonly origins = new Map<string, "spawned" | "discovered">();
  /**
   * Conversations awakened or taken over in place, keyed by vendor-native id.
   *
   * Named for what it does rather than for the fork it used to manage: discovery must not re-adopt a
   * transcript CADRE is now writing. Never cleared, because the transcript outlives the session.
   */
  private readonly takenOver = new Set<string>();
  private readonly mirrorResumeIds = new Map<string, string>();
  // Vendor-native session ids (e.g. Codex thread ids) of sessions CADRE spawned, so
  // discovery skips cadred's own rollouts (filename ULID == thread id). Like takenOver,
  // intentionally never cleared: the rollout file outlives the session. See isClaimed / spec §5.
  private readonly claimedNativeIds = new Set<string>();
  // sessionId → requestId → who decided + outcome. First decision wins; later decisions for
  // the same requestId are dropped. This map IS the in-memory audit. Cleared in stop(). See spec §3.
  private readonly resolved = new Map<string, Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>>();
  private readonly contactChannel?: ContactChannel;
  private readonly escalationGraceMs: number;
  private readonly channelTimeoutMs: number;
  private readonly resolveTarget?: (target: SpawnTargetMsg) => Promise<ResolveSpawnTargetResult>;
  private readonly sessionKeyStore: SessionKeyStore;
  private readonly archive?: SessionManagerArchiveDeps;
  private readonly restoreForkTranscript: RestoreForkTranscript;
  private readonly onSessionKeyRotated?: (sessionId: string, newKey: string) => void | Promise<void>;
  private readonly archiveLocateAttempts: number;
  private readonly archiveLocateDelayMs: number;
  private readonly archivers = new Map<string, SessionArchiver>();
  private readonly archiverStarts = new Map<string, Promise<void>>();
  private readonly archiverFinalizes = new Map<string, Promise<void>>();
  private stoppingAll = false;
  // `${sessionId}\0${requestId}` -> pending escalation. Cleared on resolution (cancelEscalation) or
  // session stop. Keyed by the *pair* because adapter requestIds are only unique within a session:
  // a collision across sessions would make scheduleEscalation's dedup drop the second session's
  // prompt, or cancelEscalation stop the wrong session's timer. See spec §3.
  private readonly escalations = new Map<string, { sessionId: string; cancelTimer: () => void }>();
  // sessionId -> requestIds the agent has asked about and nobody has answered yet. This is what
  // makes a decision auditable: without it `permission.decision` records an attributed audit entry
  // for any id at all, including one the agent never raised. Populated from the event stream (the
  // same place a client learns of a prompt), drained on resolution, dropped in stop().
  private readonly pendingRequests = new Map<string, Set<string>>();
  // connectionId -> { identity, sessions it is attached to }. Drives presence; cleared on
  // detach/disconnect. Identity is client-asserted (client.hello), unauthenticated — see spec.
  private readonly connections = new Map<string, { identity: Viewer; sessions: Set<string> }>();
  // sessionId -> userId -> role. Only explicit grants are stored; absence = collaborator
  // (the default). The spawner/taker-over is recorded as owner. Per-session, in-memory,
  // dropped in stop(). Advisory guardrail only — userId is self-asserted. See spec.
  private readonly roles = new Map<string, Map<string, Role>>();
  // 3R: machine-level default roles (from relay shares). Consulted beneath per-session
  // grants; relay-verified userIds make this enforceable, not advisory.
  //
  // `null` is an *explicit revocation* and is not the same as an absent key (issue #103). Absence
  // means "never shared", and `effectiveRole` turns absence into the `collaborator` default — so a
  // revocation implemented as `delete` would promote a revoked observer to a writer. The value
  // stays, saying no.
  private readonly defaultRoles = new Map<string, Role | null>();
  // sessionId -> the durable conversation it executes, plus the ingredients for the next binding.
  private readonly conversationOf = new Map<string, LiveConversation>();
  /**
   * sessionId -> the `session.spawn` `requestId` that is still waiting for its answer.
   *
   * The id is minted at the top of {@link spawn}, before any refusal can be raised, so a spawn has
   * an identity from its first instruction rather than only once it succeeds. Whichever answer goes
   * out first — a refusal through {@link emitError}, or the `created` lifecycle from
   * {@link register} — stamps itself with the request and **removes the entry**, so exactly one
   * answer retires one request and nothing later on that session (a refused send, a rebind's own
   * `created`) can claim to answer a spawn that was answered long ago.
   *
   * Only populated for a caller that sent a `requestId`, so an older client costs nothing here.
   */
  private readonly spawnRequests = new Map<string, string>();
  // Sessions whose agent is being torn down for a rebind. Like `evicting`, this suppresses the
  // "ended" lifecycle that onClose would otherwise broadcast: the conversation is not ending, it is
  // changing how it runs.
  private readonly rebinding = new Set<string>();
  // One in-flight rebind per session, chained. This is invariant I1: concurrent requests are
  // serialized, so they can never produce two live bindings for one conversation.
  private readonly rebindGates = new Map<string, Promise<unknown>>();
  // Exactly one capture loop per binding (§2.2). Replaced, never doubled, on rebind.
  private readonly captures = new Map<string, CaptureLoop>();
  // sessionId -> the terminal channel of a `pty` binding (§7.2). Present exactly while a PTY-backed
  // agent is live, so its presence is what `pty.attach` and `pty.input` test against: a session with
  // no entry has no terminal, whatever its recorded mode claims.
  private readonly ptyBridges = new Map<string, PtyBridge>();
  private readonly ptyRingBytes?: number;
  private readonly ptyCoalesceMs?: number;
  private readonly ptyIdleDebounceMs?: number;
  private readonly ptyHighWaterBytes?: number;
  private readonly ptySubscriberLimitBytes?: number;
  private readonly conversations?: ConversationStore;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly bootedAt: () => number;
  private readonly liveness?: LivenessProbe;
  /**
   * Last state **and occupant** broadcast per session, so a liveness refresh emits what changed.
   *
   * Keyed on both because `occupied -> occupied` with a different process is a real change: a
   * client holding the old pid would offer to stop something that no longer exists.
   */
  private readonly lastBroadcastState = new Map<string, string>();
  /**
   * sessionId -> does the conversation store already hold a row for this transcript.
   *
   * The second axis (see `isTracked`), cached because the roster is published synchronously while
   * the answer lives in SQLite. Absent means "not established yet", which publishes as `false`.
   */
  private readonly trackedSessions = new Map<string, boolean>();
  /**
   * Awakenings in flight, keyed by session.
   *
   * Invariant I1 at the one entry that is triggered *implicitly*: two messages typed into a dead
   * conversation in quick succession must not start two agents against one transcript. The second
   * waits for the first and then delivers, which is also why the map holds the promise rather than
   * a boolean.
   */
  private readonly awakening = new Map<string, Promise<void>>();
  // Native session ids whose PTY belonged to a *previous* daemon life and is still running
  // (see reconcileLiveSessions). Never adopted, and refused as a rebind/resume target: launching a
  // second CLI against a transcript one is already writing is invariant I1's failure case.
  private readonly foreignLivePtys = new Map<string, LiveSessionRecord>();
  private readonly vault?: TranscriptVault;
  private readonly locateTranscript?: LocateTranscript;
  private readonly captureIntervalMs: number;
  private readonly vendorTranscriptPath?: (vendor: Vendor, nativeSessionId: string, cwd: string) => string | undefined;

  constructor(deps: SessionManagerDeps) {
    this.registry = deps.registry;
    this.newId = deps.newId ?? (() => randomUUID());
    this.newConversationId = deps.newConversationId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
    this.maxLiveMirrors = deps.maxLiveMirrors ?? DEFAULT_MAX_LIVE_MIRRORS;
    this.turnTimeoutMs = deps.turnTimeoutMs ?? 60_000;
    this.scheduleTimeout =
      deps.scheduleTimeout ??
      ((cb, ms) => {
        const t = setTimeout(cb, ms);
        return () => clearTimeout(t);
      });
    this.contactChannel = deps.contactChannel;
    this.escalationGraceMs = deps.escalationGraceMs ?? 30_000;
    this.channelTimeoutMs = deps.channelTimeoutMs ?? DEFAULT_CHANNEL_TIMEOUT_MS;
    this.resolveTarget = deps.resolveTarget;
    this.sessionKeyStore = deps.sessionKeyStore ?? new SessionKeyStore();
    this.archive = deps.archive;
    this.restoreForkTranscript = deps.restoreForkTranscript ?? defaultRestoreForkTranscript;
    this.onSessionKeyRotated = deps.onSessionKeyRotated;
    this.archiveLocateAttempts = deps.archiveLocateAttempts ?? 6;
    this.archiveLocateDelayMs = deps.archiveLocateDelayMs ?? 500;
    this.conversations = deps.conversations;
    this.isProcessAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
    // `os.uptime()` is seconds of uptime, so boot time is "now minus that". Recomputed per call
    // rather than cached: it drifts by a second either way, and every comparison against it has a
    // margin far larger than that.
    this.bootedAt = deps.bootedAt ?? (() => Date.now() - osUptime() * 1000);
    this.liveness = deps.liveness;
    this.vault = deps.vault;
    this.locateTranscript = deps.locateTranscript ?? deps.archive?.locateTranscript;
    this.captureIntervalMs = deps.captureIntervalMs ?? DEFAULT_CAPTURE_INTERVAL_MS;
    this.vendorTranscriptPath = deps.vendorTranscriptPath;
    this.ptyRingBytes = deps.ptyRingBytes;
    this.ptyCoalesceMs = deps.ptyCoalesceMs;
    this.ptyIdleDebounceMs = deps.ptyIdleDebounceMs;
    this.ptyHighWaterBytes = deps.ptyHighWaterBytes;
    this.ptySubscriberLimitBytes = deps.ptySubscriberLimitBytes;
  }

  /**
   * Marks a session as epoch 0 so the forwarder stops withholding its key grants. Used
   * for every session no archiver will take over: grants are held back until an epoch
   * is known, since a resumed archive claims a fresh one.
   */
  private allowSessionGrantsAtEpochZero(sessionId: string): void {
    if (this.sessionKeyStore.hasKeyId(sessionId)) return;
    this.sessionKeyStore.setKeyId(sessionId, 0);
    const key = this.sessionKeyStore.get(sessionId);
    if (key !== undefined) void this.onSessionKeyRotated?.(sessionId, key);
  }

  /** Archive client for a binding, falling back to the single-binding client. */
  private archiveClientFor(machineId: string, bindingId?: string): ArchiveClientLike {
    const archive = this.archive!;
    return archive.clientFor?.(machineId, bindingId) ?? archive.client;
  }

  onEvent(handler: DaemonEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  handle(command: ClientCommandMsg, ctx: ReplyContext = { connectionId: "direct", reply: () => {} }): void {
    switch (command.type) {
      case "session.spawn":
        this.spawn(command, ctx);
        return;
      case "session.input":
        this.input(command, ctx);
        return;
      case "session.setModel":
        // The narrow T0 front door: same machinery, with the tier ceiling pinned at "no restart".
        // An adapter that cannot do it in place therefore produces a *reported* T1 rather than a
        // silent process restart. See §4.2.
        void this.enqueueRebind(command.sessionId, { model: command.model }, "T0", false, ctx);
        return;
      case "session.rebind":
        void this.enqueueRebind(command.sessionId, command.to, command.acceptTier, command.interrupt, ctx);
        return;
      case "permission.decision":
        this.decision(command, ctx);
        return;
      case "session.list":
        ctx.reply({ type: "session.list.result", sessions: this.publishableAll() });
        return;
      case "session.attach":
        this.attach(command, ctx);
        return;
      case "session.detach":
        this.detach(command, ctx);
        return;
      case "session.rename":
        this.rename(command, ctx);
        return;
      case "session.takeover":
        void this.takeover(command, ctx);
        return;
      case "role.grant":
        this.roleGrant(command, ctx);
        return;
      case "client.hello":
        // The transport has already written the identity onto ctx by the time this arrives; what is
        // left is the copy this manager cached at attach time, which presence reads from.
        this.refreshIdentity(ctx);
        return;
      case "turn.acquire":
        this.acquireTurn(command, ctx);
        return;
      case "turn.release":
        this.releaseTurn(command, ctx);
        return;
      case "pty.attach":
        this.ptyAttach(command, ctx);
        return;
      case "pty.detach":
        this.ptyBridges.get(command.sessionId)?.detach(ctx.connectionId);
        return;
      case "pty.input":
        this.ptyInput(command, ctx);
        return;
      case "pty.resize":
        this.ptyResize(command, ctx);
        return;
    }
  }

  listSessions(): string[] {
    return [...this.sessions.keys()];
  }

  listSessionSummaries(): SessionSummary[] {
    return this.publishableAll();
  }

  listSessionSummariesFor(bindingId: string): SessionSummary[] {
    return this.publishableAll().filter((summary) => this.sessionBindings.get(summary.sessionId) === bindingId);
  }

  async stop(sessionId: string): Promise<void> {
    // A rebind in flight owns this session's agent; retiring it underneath would leave the
    // replacement running with no summary. It aborts itself once this returns (see rebindT1).
    if (!this.rebinding.has(sessionId)) await this.settleRebind(sessionId);
    const session = this.sessions.get(sessionId);
    // A never-materialised mirror has no Session to stop, but its summary must still
    // be retired (takeover relies on this) — otherwise the roster keeps a phantom.
    const deferred = this.deferredMirrors.delete(sessionId);
    // A conversation whose T1 rebind failed has neither: no Session, no deferred mirror, and a
    // summary that must still be retired. Returning early there left it unreachable forever.
    if (!session && !deferred && !this.summaries.has(sessionId)) return;
    // While the Session still exists: the final capture pass runs after it is gone, and a vendor
    // whose native id arrives late (Codex) would otherwise mirror the transcript under the wrong name.
    const conversation = this.conversationOf.get(sessionId);
    if (conversation !== undefined) conversation.nativeSessionId ??= session?.vendorSessionId;
    this.retirePty(sessionId, conversation?.nativeSessionId);
    this.liveMirrors.delete(sessionId);
    this.sessions.delete(sessionId);
    if (session) await session.stop(); // its onClose emits the ended lifecycle
    else {
      const summary = this.summaries.get(sessionId);
      if (summary) {
        summary.status = "ended";
        this.emit({ type: "session.lifecycle", sessionId, change: "ended", summary: this.publishable(sessionId) ?? summary });
      }
    }
    // After the agent is gone, so the final pass copies whatever it flushed on the way out.
    await this.stopCapture(sessionId);
    const live = this.conversationOf.get(sessionId);
    if (live !== undefined) {
      this.conversationOf.delete(sessionId);
      await this.conversations?.closeBinding(live.conversationId, this.now());
    }
    await this.finalizeArchiver(sessionId);
    this.summaries.delete(sessionId);
    this.sessionBindings.delete(sessionId);
    this.mirrorResumeIds.delete(sessionId);
    // The derived axes go with the summary they described. `origins` in particular: leaving
    // "spawned" behind would make a later rediscovery of the same transcript read `alive` on the
    // strength of a session that has ended.
    this.origins.delete(sessionId);
    this.trackedSessions.delete(sessionId);
    this.lastBroadcastState.delete(sessionId);
    this.resolved.delete(sessionId);
    this.pendingRequests.delete(sessionId);
    for (const [key, pending] of this.escalations) {
      if (pending.sessionId !== sessionId) continue;
      pending.cancelTimer();
      this.escalations.delete(key);
    }
    this.roles.delete(sessionId);
    this.turns.get(sessionId)?.cancel();
    this.turns.delete(sessionId);
  }

  async stopAll(): Promise<void> {
    this.stoppingAll = true;
    // Set before awaiting: a rebind queued behind this sees stoppingAll and declines to start an
    // agent that would outlive the daemon.
    for (const sessionId of [...this.rebindGates.keys()]) await this.settleRebind(sessionId);
    this.stopArchiversForShutdown();
    const captures = [...this.captures.values()];
    this.captures.clear();
    const closing = [...this.conversationOf.values()].map((live) => live.conversationId);
    // Awaited, unlike in `stop()`: the store is closed at the end of this method, and a delete still in
    // flight then leaves a row claiming a PTY this daemon no longer runs.
    const retiring = [...this.ptyBridges.keys()].map((sessionId) =>
      this.retirePty(sessionId, this.conversationOf.get(sessionId)?.nativeSessionId));
    const all = [...this.sessions.values()];
    this.sessions.clear();
    this.deferredMirrors.clear();
    this.liveMirrors.clear();
    this.materialising.clear();
    await Promise.all(all.map((session) => session.stop()));
    // A final capture pass each, *before* conversationOf is cleared — the pass reads it to know
    // which conversation and native id it is copying, so clearing first silently skips every copy.
    // Then the binding rows are closed: a daemon restart must not find a conversation still
    // claiming a live binding it no longer has (invariant I1 across restarts).
    await Promise.all(captures.map((loop) => loop.stop()));
    await Promise.all(retiring);
    this.conversationOf.clear();
    for (const conversationId of closing) await this.conversations?.closeBinding(conversationId, this.now());
    this.summaries.clear();
    this.sessionBindings.clear();
    for (const turn of this.turns.values()) turn.cancel();
    this.turns.clear();
    for (const pending of this.escalations.values()) pending.cancelTimer();
    this.escalations.clear();
    this.resolved.clear();
    this.spawnRequests.clear();
    this.pendingRequests.clear();
    this.roles.clear();
    this.connections.clear();
    // Releases the SQLite file handle. Safe to do here even for an injected store: the store
    // re-opens lazily on its next call, and on Windows an open handle makes the state directory
    // undeletable — which is how a leak here surfaces, as a failure somewhere else entirely.
    await this.conversations?.close();
  }

  private emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  /**
   * Broadcast an error that is not part of the session's event stream.
   *
   * Stamped {@link OUT_OF_BAND_SEQ}, not 0. These never enter the replay ring and are never
   * archived, so they have no position among the numbered events — and claiming seq 0 asserted a
   * position they do not have, which put a refusal at the top of the transcript next to the spawn
   * banner instead of after the send it refused, and made any two of them collide as one
   * (seq, kind) pair.
   */
  private emitError(sessionId: string, message: string, answers?: string): void {
    // Correlated when this session is a spawn still waiting for its answer, which is exactly the
    // case the id alone cannot cover: a pre-session refusal names a session nobody has ever heard
    // of. Consumed, so the next error on a session that *did* start is not mistaken for its spawn's.
    // An explicit `answers` (the `clientMsgId` of the command being refused) wins: it names the
    // command outright, where the spawn correlation is inferred from what is outstanding.
    const requestId = answers ?? this.takeSpawnRequest(sessionId);
    this.emit({
      type: "session.event",
      sessionId,
      seq: OUT_OF_BAND_SEQ,
      ts: this.now(),
      event: { kind: "error", data: { message } },
      ...(requestId === undefined ? {} : { requestId }),
    });
  }

  /** The pending `session.spawn` request for this session, removed as it is answered. */
  private takeSpawnRequest(sessionId: string): string | undefined {
    const requestId = this.spawnRequests.get(sessionId);
    if (requestId !== undefined) this.spawnRequests.delete(sessionId);
    return requestId;
  }

  private spawn(command: Extract<ClientCommandMsg, { type: "session.spawn" }>, ctx: ReplyContext): void {
    const adapterId = typeof command.args.adapterId === "string" ? command.args.adapterId : undefined;
    const mode = command.args.mode;
    // Minted before the first refusal, not after the last one. Every answer this method can give —
    // including "no adapter", which used to invent a throwaway id inline — has to be able to carry
    // the correlation below, and a refusal stamped with an id that was never associated with the
    // request is precisely the unattributable answer `requestId` exists to end.
    const sessionId = this.newId();
    if (command.requestId !== undefined) this.spawnRequests.set(sessionId, command.requestId);
    // The reserved vendor-flag namespace (§3.1), enforced here because *here* is where every caller
    // arrives. `cadre run` refuses these in its own passthrough, which binds only `cadre run`; the
    // desktop app, a script or a relay peer sending `session.spawn` directly went straight past it.
    // First of the checks on purpose: it is a statement about the request itself, true whether or
    // not this daemon happens to have an adapter for the vendor.
    //
    // **Two gates cover every command line this daemon builds**, and the list is short enough to
    // state: `adapter.start` is reached from exactly `startManaged` and `rebindT1`. `startManaged`
    // is called by this method, by `takeover` and by `handleSessionFork` — and the last two build
    // `args` themselves out of daemon-owned fields (`resume`, `forkSession`, `sessionId`,
    // `resumeThreadId`), so no caller `cliArgs` reaches them. `rebindT1` relaunches the stored
    // `live.args`, which is checked where the tier is decided. **A new caller of `startManaged` that
    // forwards caller args must add a check, or move both to `startManaged`.**
    const reserved = reservedCliFlag(command.vendor, command.args);
    if (reserved !== undefined) {
      this.emitError(sessionId, reservedCliFlagRefusal(reserved, command.vendor));
      return;
    }
    // The other escape hatch, checked in the same breath and for the same reason. `cliArgs` is raw
    // argv; `args` itself is a passthrough record that every adapter spreads into the vendor's own
    // option intake, so a key there reaches the vendor just as directly. `persistSession: false` is
    // the one that matters today: it switches off the transcript durability layers 2 and 3 are built
    // on, and unlike the PTY spelling of the same capability it fails as silence.
    const reservedArg = reservedSpawnArg(command.vendor, command.args);
    if (reservedArg !== undefined) {
      this.emitError(sessionId, reservedSpawnArgRefusal(reservedArg, command.vendor));
      return;
    }
    // Resolved by mode when the caller named one. P1 read `mode` straight into the recorded binding
    // while resolving the adapter by vendor alone, so `session.spawn` with `mode: "pty"` started the
    // *sdk* adapter and then recorded `pty` — the same summary-versus-process lie the rebind path
    // refuses. The two must agree at spawn for the same reason they must agree at rebind.
    const adapter = mode === undefined
      ? this.registry.resolve(command.vendor, adapterId)
      : this.registry.resolveForMode(command.vendor, mode, adapterId);
    if (!adapter) {
      const resolvedId = adapterId ?? defaultIdHint(command.vendor);
      this.emitError(
        sessionId,
        mode === undefined
          ? `no adapter for vendor ${command.vendor} (id ${resolvedId})`
          : `no adapter for vendor ${command.vendor} in mode ${mode} `
            + `(this daemon has: ${this.registry.modesFor(command.vendor).join(", ") || "none"})`,
      );
      return;
    }
    // Invariant I1 across a daemon restart. `conversationOf` enforces one live binding per
    // conversation only for conversations *this* process started; a PTY that outlived the daemon
    // that owned it is recorded in `live_session` and in nothing else, so without this check the
    // first spawn after a crash happily starts a second CLI on the same transcript.
    const pinned = this.pinnedNativeId(command.args);
    const foreign = pinned === undefined ? undefined : this.foreignPtyStillRunning(pinned);
    if (foreign !== undefined) {
      this.emitError(
        sessionId,
        `${pinned} is still being run by pid ${foreign.pid} (a terminal from an earlier daemon, in `
        + `${foreign.cwd}). End it, or fork instead — two CLIs on one transcript branch it.`,
      );
      return;
    }
    // Pass our own id to the Claude SDK so the persisted transcript stem is a known id
    // (lets discovery skip cadred's own sessions via isClaimed). See spec §5.
    const args = command.vendor === "claude" ? { ...command.args, sessionId } : command.args;
    void this.resolveAndStart(sessionId, command, ctx, adapter, args, bindingIdOf(ctx));
  }

  /**
   * Split `session.spawn` args into the binding (§2) and the adapter passthrough.
   *
   * `endpoint` materialises into `env` **last** so it wins over a hand-written `ANTHROPIC_BASE_URL`.
   * The alternative — letting the raw escape hatch win — would let the recorded binding disagree
   * with the process actually running, and the whole point of recording it is that it does not.
   */
  private bindingFrom(vendor: Vendor, args: SpawnArgs, adapterMode: SessionMode = "sdk"): {
    binding: BindingSpec;
    env?: Record<string, string>;
    mcpServers?: Record<string, McpServerConfig>;
    rest: Record<string, unknown>;
  } {
    const { model, env, mcpServers, endpoint, mode, cols, rows, ...rest } = args;
    const merged = { ...(env ?? {}), ...(endpoint === undefined ? {} : endpointEnv(vendor, endpoint)) };
    const names = mcpNames(mcpServers);
    // The *adapter's* mode is the default, not `sdk`. A caller naming `adapterId: "claude-pty"` and no
    // mode gets the pty adapter from `resolve`, and defaulting the binding to `sdk` there would record
    // a binding that disagrees with the process — the same lie the rebind path refuses, arrived at
    // through the other door.
    const resolvedMode = (mode as SessionMode | undefined) ?? adapterMode;
    return {
      binding: {
        vendor,
        mode: resolvedMode,
        ...(model === undefined ? {} : { model }),
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(names === undefined ? {} : { mcp: names }),
        // Only for a terminal-backed binding: recording a size on an `sdk` binding would make a
        // later `{ cols }` rebind compute a restart for a process that has no screen (§7.3).
        ...(resolvedMode === "pty" && cols !== undefined ? { cols } : {}),
        ...(resolvedMode === "pty" && rows !== undefined ? { rows } : {}),
      },
      ...(Object.keys(merged).length === 0 ? {} : { env: merged }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      rest: rest as Record<string, unknown>,
    };
  }

  private async resolveAndStart(
    sessionId: string,
    command: Extract<ClientCommandMsg, { type: "session.spawn" }>,
    ctx: ReplyContext,
    adapter: AgentAdapter,
    args: SpawnArgs,
    bindingId?: string,
  ): Promise<void> {
    try {
      let cwd = command.cwd;
      let projectId: string | undefined;
      let worktreeId: string | undefined;
      let ref: string | undefined;
      if (command.target && this.resolveTarget) {
        const resolved = await this.resolveTarget(command.target);
        cwd = resolved.cwd;
        projectId = resolved.projectId;
        worktreeId = resolved.worktreeId;
        ref = resolved.ref;
      }
      if (!cwd) {
        this.emitError(sessionId, "spawn requires cwd or target");
        return;
      }
      if (command.conversationId !== undefined) {
        // Invariant I1 (§2.1): a caller may continue a conversation, but not run a second agent for
        // one this daemon is already executing. The store's partial unique index cannot catch this
        // — `openBinding` would dutifully close the row of a process that is still running.
        const busy = [...this.conversationOf.entries()]
          .find(([, live]) => live.conversationId === command.conversationId);
        if (busy !== undefined) {
          this.emitError(sessionId, `conversation ${command.conversationId} already has a live binding (session ${busy[0]})`);
          return;
        }
      }
      this.setRole(sessionId, identityOf(ctx).userId, "owner");
      const conversationId = command.conversationId ?? this.newConversationId();
      await this.conversations?.createConversation({
        id: conversationId,
        ...(projectId === undefined ? {} : { projectId }),
        cwd,
        at: this.now(),
      });
      await this.startManaged(sessionId, adapter, {
        machineId: command.machineId,
        vendor: command.vendor,
        cwd,
        args,
        projectId,
        worktreeId,
        name: ref ?? basename(cwd),
        bindingId,
        ownerUserId: identityOf(ctx).userId,
        conversationId,
      });
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }

  private async startManaged(
    sessionId: string,
    adapter: AgentAdapter,
    p: {
      machineId: string;
      vendor: Vendor;
      cwd: string;
      args?: SpawnArgs;
      projectId?: string;
      worktreeId?: string;
      name?: string;
      bindingId?: string;
      ownerUserId?: string;
      parentSessionId?: string;
      conversationId?: string;
    },
  ): Promise<void> {
    const split = this.bindingFrom(p.vendor, p.args ?? {}, adapter.capabilities.mode ?? "sdk");
    try {
      const agentSession = await adapter.start({
        cwd: p.cwd,
        // A `pty` binding tails the transcript for its structured events (§3.1), and the daemon is
        // the only party that knows where the vendor keeps it — the adapter would have to duplicate
        // the host's directory-layout knowledge to find it. For Claude that path is derivable
        // because the daemon supplied `--session-id` itself.
        args: this.withTranscriptPath(split.binding, split.rest, p.vendor, sessionId, p.cwd),
        ...(split.binding.model === undefined ? {} : { model: split.binding.model }),
        ...(split.binding.cols === undefined ? {} : { cols: split.binding.cols }),
        ...(split.binding.rows === undefined ? {} : { rows: split.binding.rows }),
        ...(split.env === undefined ? {} : { env: split.env }),
        ...(split.mcpServers === undefined ? {} : { mcpServers: split.mcpServers }),
      });
      // The size the PTY actually allocated, not the one that was asked for. Recording the request
      // would let a later rebind that names the *running* size compute a restart, and the point of
      // recording a binding is that it describes the process.
      if (agentSession.pty !== undefined && split.binding.mode === "pty") {
        split.binding.cols = agentSession.pty.cols;
        split.binding.rows = agentSession.pty.rows;
      }
      // Claim the vendor-native id so discovery skips cadred's own rollouts
      // (e.g. a Codex thread id == its rollout filename ULID). See spec §5.
      if (agentSession.vendorSessionId) {
        this.claimedNativeIds.add(agentSession.vendorSessionId);
        // Race fix: for vendors whose native id is only known after start (Codex), discovery
        // may have already registered our own fresh session as a discovered transcript before we
        // could claim the id. Evict that bogus mirror now (frees its tailer, emits ended).
        // The new sessionId is newId() (app-N), never the vendorSessionId/ULID, so
        // this only ever matches a pre-existing mirror — never the session we're about to register.
        if (this.sessions.has(agentSession.vendorSessionId)) {
          void this.stop(agentSession.vendorSessionId);
        }
      }
      const startedAt = this.now();
      const summary: SessionSummary = {
        sessionId, machineId: p.machineId, vendor: p.vendor, cwd: p.cwd,
        // Spawning is work: a session with no events yet was last touched when it started. The
        // first status event overwrites this a moment later anyway.
        status: "running", startedAt, modifiedAt: startedAt, lastSeq: -1, tracked: true,
        // `state` is derived on every emit (see `publishable`), so the stored row carries the
        // schema default and never a claim of its own. This one is `alive` for exactly as long as
        // the process this method just started keeps running.
        state: "alive",
        name: p.name ?? basename(p.cwd),
        projectId: p.projectId,
        worktreeId: p.worktreeId,
      };
      // CADRE launched this process, so its transcript is CADRE's to claim from discovery and to
      // capture. Set before `register`, because the `created` lifecycle it emits derives the state
      // from exactly this. See `origins`.
      this.origins.set(sessionId, "spawned");
      const conversationId = p.conversationId ?? this.conversationOf.get(sessionId)?.conversationId ?? this.newConversationId();
      this.conversationOf.set(sessionId, {
        conversationId,
        binding: split.binding,
        machineId: p.machineId,
        cwd: p.cwd,
        args: split.rest,
        ...(split.env === undefined ? {} : { env: split.env }),
        ...(split.mcpServers === undefined ? {} : { mcpServers: split.mcpServers }),
        ...(p.ownerUserId === undefined ? {} : { ownerUserId: p.ownerUserId }),
        // Snapshot now when the adapter already knows it (Claude). Codex learns its thread id only
        // once the thread starts, so a capture pass fills this in later — but by then the session
        // may be stopping, and `stop()` deletes the Session before the final pass runs.
        ...(agentSession.vendorSessionId === undefined ? {} : { nativeSessionId: agentSession.vendorSessionId }),
      });
      applyBinding(summary, conversationId, split.binding);
      this.register(sessionId, summary, agentSession, p.bindingId);
      await this.conversations?.openBinding(conversationId, split.binding, startedAt);
      await this.recordLivePty(sessionId, agentSession, p.cwd, startedAt);
      // Read lazily: for Codex the native thread id only appears once the thread
      // starts, so a snapshot taken here is often still undefined.
      this.launchArchiverFor(summary, () => agentSession.vendorSessionId, p.ownerUserId, p.parentSessionId);
      this.startCapture(sessionId);
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }

  /** Register an externally-created AgentSession (e.g. a read-only mirror) under
   * a caller-supplied sessionId. Reuses the full Session pipeline. */
  adopt(params: {
    sessionId: string;
    machineId: string;
    vendor: Vendor;
    cwd: string;
    agent: AgentSession;
    resumeId?: string;
    bindingId?: string;
  }): void {
    if (this.sessions.has(params.sessionId)) return;
    if (params.resumeId) this.mirrorResumeIds.set(params.sessionId, params.resumeId);
    this.origins.set(params.sessionId, "discovered");
    this.register(params.sessionId, discoveredSummary(params, this.now()), params.agent, params.bindingId);
    this.resolveTracked(params.sessionId, params.resumeId ?? params.sessionId);
  }

  /** Register a discovered mirror by summary alone: everything the roster, takeover
   * and status paths need, with no Session, AgentSession or tailer. The factory runs
   * on the first session.attach. Emits the same created lifecycle as adopt(). */
  registerDeferredMirror(params: {
    sessionId: string;
    machineId: string;
    vendor: Vendor;
    cwd: string;
    factory: MirrorFactory;
    resumeId?: string;
    bindingId?: string;
    /** The transcript file's mtime. Defaults to now, i.e. "first seen". */
    modifiedAt?: string;
  }): void {
    if (this.sessions.has(params.sessionId) || this.deferredMirrors.has(params.sessionId)) return;
    if (params.resumeId) this.mirrorResumeIds.set(params.sessionId, params.resumeId);
    this.origins.set(params.sessionId, "discovered");
    const summary = discoveredSummary(params, this.now());
    this.summaries.set(params.sessionId, summary);
    if (params.bindingId) this.sessionBindings.set(params.sessionId, params.bindingId);
    this.deferredMirrors.set(params.sessionId, {
      factory: params.factory,
      startSeq: 0,
      lastAttachedTick: 0,
    });
    this.emit({ type: "session.lifecycle", sessionId: params.sessionId, change: "created", summary: this.publishable(params.sessionId) ?? summary });
    // Asked *after* the row is on the roster, and re-published if the answer is yes: a conversation
    // CADRE ran before is indistinguishable from a stranger's until the store says otherwise, and
    // waiting on SQLite before listing it would put a database read in front of the roster.
    this.resolveTracked(params.sessionId, params.resumeId ?? params.sessionId);
  }

  /** True while a mirror is registered but has no tailer (deferred or evicted). */
  isDeferredMirror(sessionId: string): boolean {
    return this.deferredMirrors.has(sessionId);
  }

  /** Retire a mirror completely: emits ended, then drops the summary and any tailer.
   * Used by discovery to bound the listed set over long uptime (design D6). */
  async dropMirror(sessionId: string): Promise<void> {
    // An **origin** question: evicting a row discovery created is a cache decision, where
    // retiring one CADRE spawned would end a session somebody is using.
    if (this.origins.get(sessionId) !== "discovered") return;
    await this.stop(sessionId);
  }

  /** Create the tailer for a deferred mirror and register it as a live Session.
   * De-duplicated, so N concurrent attaches produce exactly one tailer. */
  private materialiseMirror(sessionId: string): Promise<void> {
    const inFlight = this.materialising.get(sessionId);
    if (inFlight) return inFlight;
    const started = this.startDeferredMirror(sessionId).finally(() => {
      this.materialising.delete(sessionId);
    });
    this.materialising.set(sessionId, started);
    return started;
  }

  private async startDeferredMirror(sessionId: string): Promise<void> {
    const deferred = this.deferredMirrors.get(sessionId);
    const summary = this.summaries.get(sessionId);
    if (!deferred || !summary) {
      this.deferredMirrors.delete(sessionId);
      return;
    }
    await this.evictLiveMirrors();
    // A factory that throws leaves the mirror deferred: the error goes to the
    // requester and a later attach can retry, rather than stranding a listed
    // summary whose every attach answers `unknown session`.
    const agent = await deferred.factory(deferred.startOffset);
    this.deferredMirrors.delete(sessionId);
    this.mirrorTick += 1;
    this.liveMirrors.set(sessionId, { factory: deferred.factory, lastAttachedTick: this.mirrorTick });
    this.register(sessionId, summary, agent, this.sessionBindings.get(sessionId), { startSeq: deferred.startSeq });
  }

  /** Free live tailers until one more fits under maxLiveMirrors. Only mirrors with
   * zero attached connections are candidates; if every one is attached the cap is
   * exceeded rather than enforced, because concurrency there is user-driven. */
  private async evictLiveMirrors(): Promise<void> {
    while (this.liveMirrors.size >= this.maxLiveMirrors) {
      const victim = this.leastRecentlyAttachedMirror();
      if (victim === undefined) {
        if (!this.liveMirrorCapWarned) {
          this.liveMirrorCapWarned = true;
          console.warn(`[daemon] all ${this.liveMirrors.size} live mirrors are attached; exceeding maxLiveMirrors`);
        }
        return;
      }
      await this.evictMirror(victim);
    }
  }

  private leastRecentlyAttachedMirror(): string | undefined {
    let oldest: string | undefined;
    let oldestTick = Number.POSITIVE_INFINITY;
    for (const [sessionId, live] of this.liveMirrors) {
      if (this.hasViewers(sessionId)) continue;
      if (live.lastAttachedTick >= oldestTick) continue;
      oldest = sessionId;
      oldestTick = live.lastAttachedTick;
    }
    return oldest;
  }

  /** Stop a mirror's tailer and put it back in deferredMirrors at the byte offset and
   * seq it reached. Emits nothing: the mirror is not ended, merely not being watched. */
  private async evictMirror(sessionId: string): Promise<void> {
    const live = this.liveMirrors.get(sessionId);
    const session = this.sessions.get(sessionId);
    this.liveMirrors.delete(sessionId);
    if (!live || !session) return;
    this.sessions.delete(sessionId);
    // Marked before stopping, for two reasons: onClose fires during stop() and must
    // not broadcast "ended", and an attach arriving mid-eviction must wait for the
    // deferred entry rather than see `unknown session`.
    let settle = (): void => {};
    this.evicting.set(sessionId, new Promise<void>((resolve) => { settle = resolve; }));
    try {
      await session.stop();
    } finally {
      // Snapshot AFTER stopping: stop() drains lines already read from the file, and
      // those consume seqs and are covered by the tailer's offset. Restored even if
      // stop() rejected, or the mirror would be in neither map and unreachable.
      const startOffset = session.tailOffset();
      this.deferredMirrors.set(sessionId, {
        factory: live.factory,
        startSeq: session.lastSeq + 1,
        lastAttachedTick: live.lastAttachedTick,
        ...(startOffset !== undefined ? { startOffset } : {}),
      });
      this.evicting.delete(sessionId);
      settle();
    }
  }

  /** Update a session's status and broadcast a lifecycle change. Used by
   * discovery to flip mirrors between running and ended on idle. */
  markStatus(sessionId: string, status: "running" | "ended" | "error"): void {
    const s = this.summaries.get(sessionId);
    if (!s || s.status === status) return;
    s.status = status;
    if (status !== "running") this.sessionBindings.delete(sessionId);
    const change = status === "running" ? "created" : status;
    this.emit({ type: "session.lifecycle", sessionId, change, summary: this.publishable(sessionId) ?? s });
  }

  /**
   * Record when a session's underlying transcript was last written. Used by discovery, which is
   * the only thing that can see a session being worked on by something other than this daemon.
   *
   * Deliberately silent: no lifecycle event, no roster push. The value rides the messages the
   * daemon already sends - every `session.list.result`, and the `session.lifecycle` that a status
   * flip emits - because a broadcast per write would put the whole roster on the wire at the rate
   * an agent appends to a file. Monotonic, so a stat racing a newer one cannot walk it backwards.
   */
  markModified(sessionId: string, modifiedAt: string): void {
    const summary = this.summaries.get(sessionId);
    if (summary) advanceModified(summary, modifiedAt);
  }

  private rename(command: Extract<ClientCommandMsg, { type: "session.rename" }>, ctx: ReplyContext): void {
    const summary = this.summaries.get(command.sessionId);
    if (!summary) {
      this.replyError(ctx, command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    summary.name = command.name;
    this.emit({ type: "session.lifecycle", sessionId: command.sessionId, change: "created", summary: this.publishable(command.sessionId) ?? summary });
  }

  /** True if a transcript with this id should NOT be discovered: CADRE spawned the process writing
   * it, or it was awakened/taken over in place. An **origin** question, not a state one — a session
   * CADRE spawned and which has since died still owns its transcript path. See spec §5. */
  isClaimed(id: string): boolean {
    if (this.origins.get(id) === "spawned") return true;
    if (this.claimedNativeIds.has(id)) return true;
    return this.takenOver.has(id);
  }

  /**
   * What is executing this conversation right now (design §2/§3). Derived on every read.
   *
   * The order of the two questions is the model:
   *
   * 1. **Does a binding of this daemon's execute it?** That is `alive`, and the daemon knows it
   *    directly. When the process it names exits, `status` leaves `running` and the same
   *    conversation becomes `dead` — precisely the transition the old `app-managed` class could not
   *    express, where a corpse read writable.
   * 2. **Otherwise, is somebody else executing it?** That is the probe's question, and its answer
   *    defaults to *yes*. `dead` is only ever returned when a probe positively looked and found
   *    nothing, and it is safe only because divergence detection is watching (§6).
   *
   * Note what is **not** here: whether another person holds the keyboard. That is the turn lease,
   * and it is a property of *(viewer, session)* rather than of the session — the same summary would
   * have to say two different things to two viewers. `alive` plus `takeoverKind` is where that
   * question is answered.
   */
  stateOf(sessionId: string): SessionState {
    const summary = this.summaries.get(sessionId);
    if (summary === undefined) return "dead";
    if (this.origins.get(sessionId) === "spawned" || this.conversationOf.has(sessionId)) {
      // A conversation whose binding is ours, for exactly as long as that binding runs.
      return summary.status === "running" ? "alive" : "dead";
    }
    return this.occupantOf(sessionId) === null ? "dead" : "occupied";
  }

  /**
   * What occupies a session this daemon does not execute, or `null` for "nothing I can see".
   *
   * Consulted in two places that disagree about cost, so both are answered here: a summary stamps
   * it on every emit (synchronous, cached), and take-over reads it to name the process it is about
   * to stop (design §5b).
   */
  occupantOf(sessionId: string): SessionOccupant | null {
    const summary = this.summaries.get(sessionId);
    if (summary === undefined) return null;
    if (this.origins.get(sessionId) === "spawned" || this.conversationOf.has(sessionId)) return null;
    const nativeId = this.mirrorResumeIds.get(sessionId) ?? sessionId;
    // A PTY from a *previous* life of this daemon, still running. This is a `process` occupant and
    // not some third "another CADRE" category: its parent cadred is gone, so nothing is reading
    // that terminal and there is no counterparty to hand the right to write to. A PTY master cannot
    // be inherited by a process that did not create it, so the only way to reclaim the conversation
    // is to stop the orphan — which is exactly what a `process` occupant means.
    const foreign = this.foreignPtyStillRunning(nativeId);
    if (foreign) {
      return { kind: "process", pid: foreign.pid, cwd: foreign.cwd, detail: "a terminal orphaned by an earlier cadred is still running it" };
    }
    // No probe configured is no signal, so `dead` — see `SessionOccupant`. What makes that safe is
    // not the probe but §6's divergence detection, which is watching either way.
    return this.liveness?.occupantOf(summary.vendor, nativeId) ?? null;
  }

  /**
   * Does this daemon hold a conversation row for the session — the second, independent axis.
   *
   * Not derivable from anything in memory for the case that matters. `stop()` deletes the summary
   * and the `conversationOf` entry outright, so a conversation CADRE ran yesterday comes back
   * through discovery indistinguishable from a stranger's transcript: `origins` says `discovered`,
   * `conversationOf` is empty, and the store is the only witness. Resolved once when a session is
   * registered (see `resolveTracked`) and cached, so this stays synchronous.
   */
  private isTracked(sessionId: string): boolean {
    if (this.origins.get(sessionId) === "spawned") return true;
    return this.trackedSessions.get(sessionId) === true;
  }

  /**
   * Ask the store whether it already knows this transcript, then re-publish if the answer changed.
   *
   * Fire-and-forget from registration: a roster row must not wait on SQLite, and the honest initial
   * value is `false` — "this daemon has not claimed it" — which is also what an absent answer means.
   */
  private resolveTracked(sessionId: string, nativeId: string): void {
    const store = this.conversations;
    if (store === undefined) return;
    void store.conversationForNativeId(nativeId).then(
      (conversationId) => {
        const known = conversationId !== null;
        if (known === (this.trackedSessions.get(sessionId) === true)) return;
        if (!this.summaries.has(sessionId)) return; // retired while the read was in flight
        this.trackedSessions.set(sessionId, known);
        const summary = this.publishable(sessionId);
        if (summary) this.emit({ type: "session.lifecycle", sessionId, change: "created", summary });
      },
      () => {
        // A metadata read must not affect a live roster; `false` stands, which claims nothing.
      },
    );
  }

  /**
   * A summary as it goes on the wire: the stored row plus the two axes derived *now*.
   *
   * State is derived and never stored, so it exists only at the boundary. Every `session.lifecycle`
   * and every `session.list.result` goes through here; a caller that clones `this.summaries`
   * directly would publish a row with the schema default instead.
   */
  private publishable(sessionId: string): SessionSummary | undefined {
    const summary = this.summaries.get(sessionId);
    if (summary === undefined) return undefined;
    const state = this.stateOf(sessionId);
    const occupant = state === "occupied" ? this.occupantOf(sessionId) : null;
    this.lastBroadcastState.set(sessionId, stateKey(state, occupant));
    return {
      ...summary,
      state,
      tracked: this.isTracked(sessionId),
      ...(occupant === null ? {} : { occupant }),
      // **`mode` is stripped unless the conversation is `alive`**, which makes the rule structural
      // rather than documentary: a mode describes a binding, and a `dead` or `occupied`
      // conversation has none. Leaving the last one on the row would let a client read a stale
      // `pty` as "there is a terminal here" for a process that is gone.
      ...(state === "alive" ? {} : { mode: undefined }),
    };
  }

  /** Every summary, stamped with its derived state. The roster's answer. */
  private publishableAll(): SessionSummary[] {
    const out: SessionSummary[] = [];
    for (const sessionId of this.summaries.keys()) {
      const row = this.publishable(sessionId);
      if (row !== undefined) out.push(row);
    }
    return out;
  }

  /**
   * Re-read liveness and broadcast the sessions whose state changed.
   *
   * State is derived, which would make it *silent* without this: the process occupying a discovered
   * conversation exits and nothing tells anybody, so a roster keeps offering to stop a process that
   * is already gone instead of letting the user simply type. Driven by discovery's sweep, which is
   * the same cadence the transcript watcher already runs at.
   */
  async refreshLiveness(): Promise<void> {
    if (this.liveness === undefined) return;
    await this.liveness.refresh();
    for (const sessionId of [...this.summaries.keys()]) {
      const previous = this.lastBroadcastState.get(sessionId);
      const state = this.stateOf(sessionId);
      // Compared *with the occupant*, not by state alone. One `claude` exiting and another taking
      // the same conversation leaves the state `occupied` throughout, and a client that never heard
      // about the change would offer to stop a pid that no longer exists — naming a different
      // process from the one take-over would actually act on.
      if (stateKey(state, state === "occupied" ? this.occupantOf(sessionId) : null) === previous) continue;
      const summary = this.publishable(sessionId);
      // `created` rather than a state-specific change: the roster's contract is that a `created`
      // carries the current summary, and inventing a new `change` value would break every client
      // that switches on the three it knows.
      if (summary) this.emit({ type: "session.lifecycle", sessionId, change: "created", summary });
    }
  }

  private register(
    sessionId: string,
    summary: SessionSummary,
    agentSession: AgentSession,
    bindingId?: string,
    /** Set when a deferred mirror materialises, or when a T1 rebind replaces the agent under a
     * live conversation: continue its seq numbering, carry the replay ring, and skip the created
     * lifecycle (registerDeferredMirror already emitted one; a rebind emits its own afterwards). */
    resumed?: { startSeq: number; seed?: { event: SessionEventMsg; bytes: number }[] },
  ): void {
    this.summaries.set(sessionId, summary);
    if (bindingId) this.sessionBindings.set(sessionId, bindingId);
    // Assigned immediately below, and read only from `onClose`, which cannot run before `begin()` at
    // the end of this method. Held as a binding rather than looked up in `this.sessions` because the
    // teardown paths remove it from that map before the agent has finished closing.
    let created: Session | undefined;
    const session = new Session(
      sessionId,
      agentSession,
      (e) => {
        if (e.type === "session.event" && e.sessionId === sessionId) {
          summary.lastSeq = e.seq;
          // `alive` only. A tailed transcript's events are stamped with the clock at the moment
          // the tailer *reads* the line, so backfilling a week-old file on first attach would date
          // it "just now". The file's mtime is the honest witness there, and discovery feeds it
          // through markModified(). Asked of the *state* rather than of the mode, because "is a
          // binding of ours producing these events" is exactly what the state answers.
          if (this.stateOf(sessionId) === "alive") advanceModified(summary, e.ts);
          // `alive` only, and independent of whether a ContactChannel is configured: what makes a
          // decision auditable must not depend on an optional dependency. A session nothing of ours
          // is executing cannot answer a prompt — `decision` refuses it — so tracking one would only
          // accumulate ids nothing can ever drain, a slow leak over a long-lived tail.
          if (e.event.kind === "permission_request" && this.stateOf(sessionId) === "alive") {
            const data = (e.event.data ?? {}) as { requestId?: string; tool?: string };
            if (data.requestId) {
              this.trackPendingRequest(sessionId, data.requestId);
              if (this.contactChannel) {
                this.scheduleEscalation(sessionId, data.requestId, data.tool, summary.cwd, summary.vendor);
              }
            }
          }
          // The other end of the same ledger. An agent that withdraws a question — its gate's
          // deadline refused the call, the CLI it belonged to is gone — has to be able to *retire*
          // the id, or the two halves disagree: `pendingRequests` would keep accepting a decision
          // for a request nothing can answer, and an escalation would still go out to a human's
          // phone for it. The event is already in the stream (the adapter emitted it and `Session`
          // stamped it), so nothing is re-emitted here; this only drains what it names.
          if (e.event.kind === "permission_withdrawn") {
            const data = (e.event.data ?? {}) as { requestId?: string };
            if (data.requestId) this.retirePendingRequest(sessionId, data.requestId);
          }
        }
        this.emit(e);
      },
      this.now,
      {
        ...(resumed !== undefined ? { startSeq: resumed.startSeq } : {}),
        ...(resumed?.seed === undefined ? {} : { seed: resumed.seed }),
        onClose: (id, status) => {
          // An evicted mirror is being re-deferred, not ended: no lifecycle change.
          if (this.evicting.has(id)) return;
          // Nor is a rebound conversation ending — the process is being replaced under it (§4.1 T1).
          // Its open questions are withdrawn by `rebindT1`, which can say `rebound` rather than the
          // `session_ended` this branch would.
          if (this.rebinding.has(id)) return;
          // Every question this agent was still holding. The CLI died mid-prompt, or somebody
          // stopped the session; either way nothing can answer them now, and a client left showing
          // an actionable Allow / Deny would be offering a decision that cannot land.
          //
          // The `Session` is passed rather than looked up: `stop()` removes it from `this.sessions`
          // *before* awaiting the agent, and `stopAll()` clears the whole map first, so a lookup
          // here finds nothing on exactly the two paths that need this most.
          this.withdrawPending(id, created, "session_ended", "the session ended before anyone answered");
          // The CLI exited on its own — a human typing `/exit`, or a crash. Nothing else will retire
          // its terminal: `stop()` is what disposes bridges and clears `live_session`, and a client
          // that never calls it would leave a dead pid recorded as live and a bridge holding
          // subscribers for a process that is gone.
          void this.retirePty(id, this.conversationOf.get(id)?.nativeSessionId);
          // s is set before sessions in register(), so it is present here; guard is defensive
          const s = this.summaries.get(id);
          if (s) {
            s.status = status;
            this.sessionBindings.delete(id);
            this.emit({ type: "session.lifecycle", sessionId: id, change: status, summary: this.publishable(id) ?? s });
          }
          void this.finalizeArchiver(id);
        },
      },
    );
    created = session;
    this.sessions.set(sessionId, session);
    // The terminal channel, if this agent has one. Replaced rather than added to on a rebind: the
    // previous binding's PTY is gone, and its retained bytes describe a screen that no longer exists.
    // Subscribers are not carried across either — a client learns of the restart from
    // `binding_changed` and re-attaches, which is what gets it a snapshot of the *new* terminal.
    this.ptyBridges.get(sessionId)?.dispose();
    if (agentSession.pty !== undefined) {
      this.ptyBridges.set(sessionId, new PtyBridge(sessionId, agentSession.pty, {
        ...(this.ptyRingBytes === undefined ? {} : { ringBytes: this.ptyRingBytes }),
        ...(this.ptyCoalesceMs === undefined ? {} : { coalesceMs: this.ptyCoalesceMs }),
        ...(this.ptyIdleDebounceMs === undefined ? {} : { idleDebounceMs: this.ptyIdleDebounceMs }),
        ...(this.ptyHighWaterBytes === undefined ? {} : { highWaterBytes: this.ptyHighWaterBytes }),
        ...(this.ptySubscriberLimitBytes === undefined ? {} : { subscriberLimitBytes: this.ptySubscriberLimitBytes }),
        scheduleTimeout: this.scheduleTimeout,
        now: this.now,
        // Broadcast, unlike `pty.output`: §7.2 R1's affordance is for the view that did *not*
        // subscribe to the byte stream, so it rides the same channel as `session.lifecycle`.
        onActivity: (activity) => this.emit(activity),
      }));
    } else {
      this.ptyBridges.delete(sessionId);
    }
    if (resumed === undefined) {
      // The success half of the correlation. Consumed here for the same reason a refusal consumes
      // it: a rebind emits its own `created` for this session later, and that one answers a
      // `session.rebind`, not the spawn that started the conversation.
      const requestId = this.takeSpawnRequest(sessionId);
      this.emit({
        type: "session.lifecycle",
        sessionId,
        change: "created",
        summary: this.publishable(sessionId) ?? summary,
        ...(requestId === undefined ? {} : { requestId }),
      });
    }
    session.begin();
  }

  /**
   * Subscribe a connection to a session's terminal bytes (§7.4).
   *
   * Deliberately open to observers: watching is exactly what a read-only role is allowed to do, and
   * the terminal is a view of the same conversation an observer can already read. `pty.input` is
   * where the role matters.
   *
   * **The encoding is negotiated here, and all three conditions are required.** The client has to ask
   * (`binary: true`, which it answers from `canReceiveBinaryFrames` — a pool exposes `onBinary` and
   * may still have nothing behind it), the reply channel has to have a byte path at all
   * (`replyBinary`), and that path has to be genuinely raw (`rawBinary`). The third is what keeps the
   * relay on the text path: there a binary frame is re-encoded as base64 inside the sealed envelope,
   * so choosing bytes would buy a second wrapper around the same base64. Any condition missing means
   * base64 `pty.output`, which is what every client shipped so far speaks.
   */
  private ptyAttach(command: Extract<ClientCommandMsg, { type: "pty.attach" }>, ctx: ReplyContext): void {
    const bridge = this.ptyBridges.get(command.sessionId);
    if (bridge === undefined) {
      this.replyError(ctx, command.sessionId, `session ${command.sessionId} has no terminal`);
      return;
    }
    const raw = command.binary === true && ctx.rawBinary === true ? ctx.replyBinary : undefined;
    bridge.attach(ctx.connectionId, {
      send: ctx.reply,
      ...(raw === undefined ? {} : { sendBinary: raw.bind(ctx) }),
      ...(ctx.bufferedBytes === undefined ? {} : { bufferedBytes: ctx.bufferedBytes.bind(ctx) }),
    });
  }

  /**
   * A keystroke for the terminal — §7.2 R3, enforced **here** and never in a client.
   *
   * Three gates, in the order that makes the refusal informative: a terminal has to exist, the role
   * has to permit writing, and the writer has to hold the turn. The last one is what closes the
   * unarbitrated-second-writer hole: when the write channel is raw bytes there is no message boundary
   * to attribute, so two people typing at once produce one interleaved line that neither of them
   * wrote. It is also what makes a Phase 3R observer role enforceable at all in this mode.
   */
  private ptyInput(command: Extract<ClientCommandMsg, { type: "pty.input" }>, ctx: ReplyContext): void {
    const bridge = this.ptyBridges.get(command.sessionId);
    if (bridge === undefined) {
      this.replyError(ctx, command.sessionId, `session ${command.sessionId} has no terminal`);
      return;
    }
    const bytes = decodePtyInput(command.dataB64);
    /**
     * **A terminal answering the program is not a person typing**, and the difference has to be made
     * here rather than in a client (§7.2 R3 puts enforcement in `cadred`).
     *
     * A terminal view opened to *read* still answers what the TUI asks it: measured against a real
     * `claude` 2.1.218 in the shipping client, opening one sends two `ESC [ I` focus reports and
     * nothing else. Every gate below then fired on them — the reader took the 70-second turn lease
     * without touching a key, every other participant was refused, and the status bar announced "You
     * hold the keyboard" about an act that never happened. That defeats the rule it was enforcing:
     * R3 exists to arbitrate *writers*.
     *
     * Fixed here and not in `TerminalView` for the reason R3 is a daemon rule at all. A client-side
     * filter fixes the client that ships with it and no other — `cadre attach`, an older build, a
     * third-party viewer all keep stealing the lease — and it would have to *drop* the reply, which
     * is the one thing a terminal must not do: the program asked for it. This path still delivers
     * every byte; what it declines to infer is intent.
     *
     * Forgery buys nothing. `isTerminalReportOnly` admits a grammar no keyboard can produce and no
     * text can hide inside (whole-chunk, ≤256 bytes), so a lying client can make the daemon deliver
     * an answer the program was already going to be given, and cannot type a character or press
     * Return. The role check is *not* skipped: an observer is read-only whatever the bytes are, and
     * relaxing that would be a change to who may write, not to what counts as writing.
     */
    const report = isTerminalReportOnly(bytes);
    // Resolved once and used for both the gate and the lease. `pty.input` carries no asserted
    // `userId`, so the two were already the same person here — resolving it once keeps them so.
    const who = identityOf(ctx);
    if (this.effectiveRole(command.sessionId, who.userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    if (!report) {
      const denied = this.claimTurn(command.sessionId, who, ctx.connectionId);
      if (denied !== null) {
        this.replyError(ctx, command.sessionId, denied);
        return;
      }
    }
    bridge.write(bytes);
  }

  /**
   * Fit the terminal to the pane of whoever is driving it (§7.3, as amended by `pty.resize`).
   *
   * **Two gates, and the second one is the whole multi-viewer answer.** An observer is refused for
   * the reason they are refused a keystroke — reflowing a TUI is writing to it, and a read-only role
   * that can change what the program draws is not read-only. Beyond that, the resize is applied when
   * the turn lease is *free* or *this caller's*, which is deliberately the same rule that decides
   * who may type: a person working in a terminal shapes the screen they are working in, and a viewer
   * who is only watching must never reflow a TUI under somebody mid-sentence. Since typing claims
   * the lease, "the person typing" and "the person who may resize" are the same person by
   * construction, and a session nobody is typing in is shaped by whoever is looking at it.
   *
   * **It does not claim the lease**, and that is not an oversight. Claiming on resize would make
   * *opening a pane* take the keyboard from everyone else — the exact defect
   * {@link isTerminalReportOnly} exists to prevent one layer up, arriving by another door. Fitting a
   * terminal is not an act of typing.
   *
   * **A refusal raises no error, but it is not silent: the caller is handed the screen as it
   * actually is.** No notice, because a client only sends this when it believes the rule holds, so a
   * refusal means it lost a race, and an error per refused resize would put a sentence on the pane
   * every time a `ResizeObserver` fired during somebody else's turn. See `refuse` below for why
   * silence alone would not do.
   */
  private ptyResize(command: Extract<ClientCommandMsg, { type: "pty.resize" }>, ctx: ReplyContext): void {
    const bridge = this.ptyBridges.get(command.sessionId);
    if (bridge === undefined) return;
    const who = identityOf(ctx);
    /**
     * A refusal, answered with the screen as it actually is.
     *
     * Not an error - see the header - but not silence either, and this is the correction that
     * matters: a client resizes its **own** renderer before asking, so a refused resize leaves that
     * renderer on a grid the child never adopted, and every byte after it is drawn into the wrong
     * shape until something else re-snapshots. A snapshot is exactly the sentence "the screen did
     * not move", in the one language this channel already speaks, and it repairs the caller without
     * telling anybody else anything.
     */
    const refuse = (): void => { ctx.reply(bridge.snapshot()); };
    if (this.effectiveRole(command.sessionId, who.userId) === "observer") {
      refuse();
      return;
    }
    const turn = this.turns.get(command.sessionId);
    if (turn !== undefined && turn.holder.userId !== who.userId) {
      refuse();
      return;
    }
    // `resize` answers whether the channel had a size to change, so a bridge over a channel that
    // does not resize is told no rather than left believing it happened - and no snapshot is
    // broadcast claiming a geometry nothing moved to. The caller is corrected all the same, because
    // it has already resized its own renderer for a change that did not happen.
    if (!bridge.resize(command.cols, command.rows)) {
      refuse();
      return;
    }
    /**
     * Keep the recorded binding describing the process.
     *
     * Read back from the bridge rather than echoed from the request, exactly as spawn and rebind do
     * ("the size the PTY actually allocated, not the one that was asked for"): the channel is the
     * authority. Left stale, `bindingOf` would report the geometry the process was *born* at, and
     * `rebindTier` would then charge a T1 restart for a `{ cols }` that names the size the terminal
     * is already running at - a restart to change nothing.
     */
    const binding = this.conversationOf.get(command.sessionId)?.binding;
    if (binding !== undefined) {
      binding.cols = bridge.cols;
      binding.rows = bridge.rows;
    }
    // Everyone watching is told, because the screen they are letterboxing against just changed
    // shape and nothing else on this channel would say so. Same answer `shell.resize` gives.
    bridge.broadcastSnapshot();
  }

  /**
   * Take or renew the turn lease for this writer, or say who is holding it.
   *
   * Renewing without a broadcast is deliberate: a `turn` event per keystroke would put the roster on
   * the wire at typing speed. The holder is announced when it *changes*, which is the only thing a
   * viewer's "keyboard" indicator reflects; the expiry it counts down from is refreshed silently and
   * re-read on the next attach.
   *
   * **Takes the writer, not the connection.** It used to resolve the identity itself, which meant
   * `session.input` — whose role gate resolves the *asserted* id — authorised one person and leased
   * for another: a caller that never sent `client.hello` wrote as `alice` and held the keyboard as
   * `anon-<conn>`. A caller passes in the identity it was checked against, so the two cannot drift.
   */
  private claimTurn(sessionId: string, who: Viewer, connectionId: string): string | null {
    const existing = this.turns.get(sessionId);
    if (existing !== undefined && existing.holder.userId !== who.userId) {
      return `${existing.holder.name} holds the turn; acquire it before writing to this session`;
    }
    this.armTurn(sessionId, who, connectionId);
    if (existing === undefined) this.emitTurn(sessionId);
    return null;
  }

  /** Tear down a session's terminal channel. Idempotent. */
  private disposePty(sessionId: string): void {
    this.ptyBridges.get(sessionId)?.dispose();
    this.ptyBridges.delete(sessionId);
  }

  /**
   * Record a PTY-backed process in `live_session` (§2.2).
   *
   * This is the one table P1 left empty on purpose: §2.2 specified it from a `SessionStart` hook and
   * §3.3 then measured the hook unnecessary, because `~/.claude/sessions/<pid>.json` is already an
   * accurate registry of the vendor's *own* processes. A PTY this daemon launched is not in that
   * registry, and nothing else can answer for it — so its liveness is CADRE's to record.
   *
   * Written, not enforced against. The schema carries `pid` but no `procStart`, and §3.3 names
   * `procStart` as the field that defeats pid reuse; refusing a spawn on a bare pid check would
   * eventually block a user because an unrelated process inherited the number. In-process, invariant
   * I1 is already enforced by `conversationOf`.
   */
  private async recordLivePty(
    sessionId: string,
    agentSession: AgentSession,
    cwd: string,
    startedAt: string,
    /** True when the binding being replaced had a PTY, so its row must go even if this one has none. */
    replacedPty = false,
  ): Promise<void> {
    const pty = agentSession.pty;
    const nativeSessionId = agentSession.vendorSessionId ?? sessionId;
    try {
      if (pty === undefined) {
        // A pty -> sdk rebind: the process the row describes is gone. `register` replaced the bridge
        // without going through `retirePty`, so nothing else will ever clear it — a row left here
        // claims a live PTY for a conversation that has none.
        if (replacedPty) await this.conversations?.clearLiveSession?.(nativeSessionId);
        return;
      }
      await this.conversations?.recordLiveSession?.({ nativeSessionId, pid: pty.pid, cwd, startedAt });
    } catch (err) {
      // Metadata must not affect a live session.
      console.warn(`[daemon] recording live pty for ${sessionId} failed:`, err);
    }
  }

  /**
   * Read `live_session` back, and reconcile it with what is actually running.
   *
   * **This is the table's reader.** P2 filled it and nothing consumed it, which made it a claim
   * nobody checked: rows are cleared by `retirePty` and by `stopAll`, so the only way one survives is
   * a daemon that *died* — a crash, a `taskkill`, a power loss — and after that every row in the table
   * asserts a PTY this process has no handle for. Left unread the table grows monotonically and lies
   * with increasing confidence.
   *
   * Called once at startup. Three outcomes per row:
   *
   * - **pid gone** → delete it. The ordinary case, because §3.4's lifetime rule means the child
   *   normally dies with the daemon that held its PTY master.
   * - **pid alive** → keep the row and remember it as *foreign*. It is not adopted, and that is not a
   *   missing feature: a PTY master cannot be inherited by a process that did not create it, so this
   *   daemon can neither read that terminal's bytes nor write to it. What it can do is refuse to
   *   launch a second CLI against the same vendor transcript, which is invariant I1 surviving a
   *   restart instead of dying with the in-memory map that enforces it.
   * - **no store, or a store without the table** → nothing to do; the split still works in-memory.
   *
   * Returns the foreign survivors, so a caller can say something about them.
   *
   * The pid check is `procStart`-less, exactly as §3.3 warns: a reused pid makes a dead process look
   * alive. The consequence is bounded on purpose — a stale row survives one more daemon life and
   * blocks *resuming that one transcript*, which is recoverable and legible, whereas the opposite
   * default (assume dead) would let a second writer loose on a live transcript.
   */
  async reconcileLiveSessions(): Promise<LiveSessionRecord[]> {
    this.foreignLivePtys.clear();
    const store = this.conversations;
    if (store?.liveSessions === undefined) return [];
    let rows: LiveSessionRecord[] | undefined;
    // Retried, because the realistic failure is `SQLITE_BUSY` from another process touching
    // `cadre.db` at the same moment — and giving up on the first one would leave the guard empty for
    // this daemon's whole life, silently, which is the failure mode with no symptom until two CLIs
    // are writing one transcript. Still fail-*open* after the last attempt: a metadata problem must
    // not lock a user out of resuming their own conversations, and the in-process I1 check
    // (`conversationOf`) is unaffected either way.
    for (let attemptNo = 1; attemptNo <= LIVE_SESSION_READ_ATTEMPTS; attemptNo += 1) {
      try {
        rows = await store.liveSessions();
        break;
      } catch (err) {
        if (attemptNo === LIVE_SESSION_READ_ATTEMPTS) {
          console.warn(
            `[daemon] reading live_session failed ${attemptNo} times; a terminal surviving from an `
            + `earlier daemon cannot be detected this run:`,
            err,
          );
          return [];
        }
        await new Promise((resolve) => { setTimeout(resolve, LIVE_SESSION_READ_RETRY_MS * attemptNo); });
      }
    }
    for (const row of rows ?? []) {
      if (this.isLiveSessionRunning(row)) {
        this.foreignLivePtys.set(row.nativeSessionId, row);
        continue;
      }
      try {
        await store.clearLiveSession?.(row.nativeSessionId);
      } catch (err) {
        console.warn(`[daemon] clearing stale live_session ${row.nativeSessionId} failed:`, err);
      }
    }
    return [...this.foreignLivePtys.values()];
  }

  /**
   * Is the process this row describes still the process it describes?
   *
   * Two tests, because the pid alone cannot answer it. **`startedAt` before this machine last
   * booted** settles it outright: whatever holds that pid now, it is not a process that started
   * before the kernel did. That is what stops pid reuse from locking a conversation *indefinitely* —
   * without it, an unrelated long-lived process inheriting the number keeps the row alive across
   * every future daemon restart, and the user is told to end a process that has nothing to do with
   * them. It is not a substitute for the `procStart` §3.3 names — a pid reused *within* the same boot
   * still reads as alive — but it bounds the damage to one uptime instead of forever.
   */
  private isLiveSessionRunning(row: LiveSessionRecord): boolean {
    if (!this.isProcessAlive(row.pid)) return false;
    const startedAt = Date.parse(row.startedAt);
    // An unparseable timestamp is not evidence of anything; fall back to the pid alone.
    if (Number.isNaN(startedAt)) return true;
    return startedAt >= this.bootedAt();
  }

  /**
   * The native session id a spawn would bind, when it names one at all.
   *
   * A fresh `cadre run` never names one — the daemon mints it — so this is only ever non-empty for a
   * resume, take-over or rebind, which are exactly the paths that can collide with a CLI that is
   * still running.
   */
  private pinnedNativeId(args: SpawnArgs): string | undefined {
    for (const key of ["resume", "resumeThreadId"] as const) {
      const value = (args as Record<string, unknown>)[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
    return undefined;
  }

  /**
   * A foreign PTY for this native id, **re-probed now** rather than trusted from boot.
   *
   * Without the re-probe the refusal outlives its reason: the previous daemon's CLI exits five
   * minutes in, and this one keeps refusing to resume that conversation until it is itself restarted.
   * A row whose process has since gone is dropped here, so the refusal lasts exactly as long as the
   * process does.
   */
  private foreignPtyStillRunning(nativeSessionId: string): LiveSessionRecord | undefined {
    const row = this.foreignLivePtys.get(nativeSessionId);
    if (row === undefined) return undefined;
    if (this.isLiveSessionRunning(row)) return row;
    this.foreignLivePtys.delete(nativeSessionId);
    // Not awaited: this runs on a synchronous command path, and a metadata delete must not decide
    // whether a spawn proceeds.
    void Promise.resolve(this.conversations?.clearLiveSession?.(nativeSessionId)).catch(() => {});
    return undefined;
  }

  /**
   * Retire a session's terminal: drop the channel, then forget the process.
   *
   * The channel goes synchronously and the row is cleared *without being awaited*, deliberately:
   * `stop()` runs between a lifecycle broadcast and a summary deletion, and inserting a database round
   * trip in the middle of that would give a re-entrant `stop` (or an eviction racing it) a window it
   * does not have today — for a metadata write that must not affect a live session either way.
   *
   * The promise is returned rather than dropped so `stopAll` can wait for it. Without that, shutdown
   * closes the store while the delete is still in flight and the row survives as a claim that this
   * daemon is running a PTY it no longer has.
   */
  private retirePty(sessionId: string, nativeSessionId: string | undefined): Promise<void> {
    const hadPty = this.ptyBridges.has(sessionId);
    this.disposePty(sessionId);
    if (!hadPty) return Promise.resolve();
    return Promise.resolve(this.conversations?.clearLiveSession?.(nativeSessionId ?? sessionId)).then(
      () => {},
      () => {
        // Metadata must not affect a session that is already ending.
      },
    );
  }

  private attach(
    command: Extract<ClientCommandMsg, { type: "session.attach" }>,
    ctx: ReplyContext,
  ): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      // Mid-eviction: the deferred entry lands when it settles, so retry then.
      const eviction = this.evicting.get(command.sessionId);
      if (eviction) {
        void eviction.then(() => this.attach(command, ctx));
        return;
      }
      // First attach to a discovered mirror: build its tailer now, then attach for real.
      if (this.deferredMirrors.has(command.sessionId)) {
        void this.materialiseMirror(command.sessionId)
          .catch((err) => {
            this.replyError(ctx, command.sessionId, err instanceof Error ? err.message : String(err));
          })
          .then(() => {
            if (this.sessions.has(command.sessionId)) this.attach(command, ctx);
          });
        return;
      }
      // reply to the requester only (not this.emit broadcast) — emitError would broadcast
      this.replyError(ctx, command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    const live = this.liveMirrors.get(command.sessionId);
    if (live) {
      this.mirrorTick += 1;
      live.lastAttachedTick = this.mirrorTick;
    }
    const conn = this.connections.get(ctx.connectionId) ?? { identity: identityOf(ctx), sessions: new Set<string>() };
    conn.identity = identityOf(ctx);
    conn.sessions.add(command.sessionId);
    this.connections.set(ctx.connectionId, conn);
    for (const event of session.buffered(command.fromSeq)) ctx.reply(event);
    this.emitPresence(command.sessionId);
    // The `turn` event is ephemeral (not in the replay buffer), so an attaching client
    // would otherwise render "Keyboard free" until the next turn change. Replay the
    // current holder to this connection only (not a broadcast). See spec §4.
    const turn = this.turns.get(command.sessionId);
    if (turn) {
      ctx.reply({ type: "turn", sessionId: command.sessionId, holder: turn.holder, expiresAt: turn.expiresAt });
    }
    // `pty.activity` is edge-triggered and not in the replay buffer either, and this is the attach a
    // chat-only view performs — the whole reason the signal exists is so that view never has to
    // subscribe to the byte stream. Without this replay it would render "idle" for a terminal that has
    // been working since before it connected, until the next transition contradicted it.
    const bridge = this.ptyBridges.get(command.sessionId);
    if (bridge) ctx.reply(bridge.activity());
  }

  /**
   * Re-read a connection's identity and re-announce it (a mid-connection `client.hello`).
   *
   * The identity presence renders is a *copy*, taken when the connection attached. A client that
   * renames itself later — the whole point of an editable display name — therefore kept showing its
   * old name to everybody else until it next attached. Nothing is emitted for a connection that is
   * not attached anywhere, or whose identity did not actually change: a hello arrives on every
   * connect, and re-broadcasting the roster for each of them would be pure noise.
   */
  private refreshIdentity(ctx: ReplyContext): void {
    const conn = this.connections.get(ctx.connectionId);
    if (!conn) return;
    const next = identityOf(ctx);
    if (conn.identity.userId === next.userId && conn.identity.name === next.name) return;
    conn.identity = next;
    for (const sessionId of conn.sessions) this.emitPresence(sessionId);
  }

  private detach(
    command: Extract<ClientCommandMsg, { type: "session.detach" }>,
    ctx: ReplyContext,
  ): void {
    const conn = this.connections.get(ctx.connectionId);
    if (!conn || !conn.sessions.delete(command.sessionId)) return;
    this.emitPresence(command.sessionId);
  }

  /** Called by the transport when a connection closes; drop its attachments. */
  onDisconnect(connectionId: string): void {
    // Terminal subscriptions first: a bridge holding a dead socket's `reply` would keep base64
    // chunks flowing into a closed connection for the life of the session.
    for (const bridge of this.ptyBridges.values()) bridge.detach(connectionId);
    for (const [sessionId, turn] of this.turns) {
      if (turn.connectionId !== connectionId) continue;
      turn.cancel();
      this.turns.delete(sessionId);
      this.emitTurn(sessionId);
    }
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    this.connections.delete(connectionId);
    for (const sessionId of conn.sessions) this.emitPresence(sessionId);
  }

  /**
   * A relay-attached viewer left (3R). Retires exactly what a local socket close retires.
   *
   * Called by the RelayForwarder from the relay's `relay.viewer.left` signal, because nothing local
   * can observe it: `onDisconnect` fires for WebSocket clients only, so a relay viewer's connection
   * entry outlived them and resurfaced forever as an unverified presence ghost — and, worse, kept
   * {@link hasViewers} true, which is the test that decides whether an unanswered prompt escalates
   * out of band.
   */
  releaseRelayViewer(connectionId: string, sessionId: string): void {
    const conn = this.connections.get(connectionId);
    if (!conn || !conn.sessions.delete(sessionId)) return;
    // Drop the whole entry once nothing is attached: an empty one is invisible to presence but keeps
    // a name and a userId alive for a connection that no longer exists.
    if (conn.sessions.size === 0) this.connections.delete(connectionId);
    for (const [heldSessionId, turn] of this.turns) {
      if (heldSessionId !== sessionId || turn.connectionId !== connectionId) continue;
      turn.cancel();
      this.turns.delete(heldSessionId);
      this.emitTurn(heldSessionId);
    }
    this.emitPresence(sessionId);
  }

  /** 0c: relay-merged presence injected by the RelayForwarder; rebroadcast to local clients. */
  emitExternalPresence(msg: PresenceMsg): void {
    this.emit(msg);
  }

  async handleSessionFork(event: SessionForkEvent, ctx: SessionForkContext): Promise<void> {
    if (this.sessions.has(event.newSessionId) || this.summaries.has(event.newSessionId)) return;
    if (this.archive === undefined) {
      this.emitError(event.newSessionId, "archive fork requires archive client");
      return;
    }
    if (!event.cwd) {
      this.emitError(event.newSessionId, "fork restore requires cwd");
      return;
    }
    const adapter = this.registry.resolve(event.vendor);
    if (!adapter) {
      this.emitError(event.newSessionId, `no ${event.vendor} adapter available`);
      return;
    }
    try {
      await this.restoreForkTranscript(event, {
        client: this.archiveClientFor(ctx.machineId, ctx.bindingId),
        machineId: ctx.machineId,
        machineSecretKey: ctx.machineSecretKey,
      });
      const args: Record<string, unknown> = event.vendor === "claude"
        ? { resume: event.newSessionId, forkSession: true, sessionId: event.newSessionId }
        : { resumeThreadId: event.newSessionId };
      await this.startManaged(event.newSessionId, adapter, {
        machineId: ctx.machineId,
        vendor: event.vendor,
        cwd: event.cwd,
        args,
        bindingId: ctx.bindingId,
        parentSessionId: event.parentSessionId,
      });
    } catch (err) {
      this.emitError(event.newSessionId, err instanceof Error ? err.message : String(err));
    }
  }

  async handleSessionRotateKey(event: SessionRotateKeyEvent): Promise<void> {
    const archiver = this.archivers.get(event.sessionId);
    if (archiver === undefined) return;
    await archiver.rotateKey(event.newKeyId);
  }

  /** 0c: current local viewer lists (the same data the 3a presence events carry). */
  listLocalPresence(): PresenceMsg[] {
    const sessionIds = new Set<string>();
    for (const conn of this.connections.values()) {
      for (const sessionId of conn.sessions) sessionIds.add(sessionId);
    }
    return [...sessionIds].map((sessionId) => this.presenceFor(sessionId));
  }

  private presenceFor(sessionId: string): PresenceMsg {
    const seen = new Set<string>();
    const viewers: PresenceViewer[] = [];
    for (const conn of this.connections.values()) {
      if (!conn.sessions.has(sessionId)) continue;
      if (seen.has(conn.identity.userId)) continue;
      seen.add(conn.identity.userId);
      viewers.push({ ...conn.identity, role: this.effectiveRole(sessionId, conn.identity.userId) });
    }
    return { type: "presence", sessionId, viewers };
  }

  private emitPresence(sessionId: string): void {
    this.emit(this.presenceFor(sessionId));
  }

  /** 3R: set a user's machine-level default role (relay share role — never "owner"). */
  setDefaultRole(userId: string, role: ShareRole): void {
    // Lifting an explicit revocation starts this user from a clean slate. Nothing refuses a
    // `role.grant` naming a revoked user — that command's guard checks the *granter* — so a grant
    // can be written while the revocation stands, where `effectiveRole`'s short-circuit renders it
    // inert. Without this, the moment the revocation is lifted ordinary precedence resumes and that
    // grant outranks the role the user was actually re-given.
    if (this.defaultRoles.get(userId) === null) {
      for (const perSession of this.roles.values()) perSession.delete(userId);
    }
    this.defaultRoles.set(userId, role);
  }

  /**
   * Issue #103: this user has no machine-level role here any more — the relay's `share.revoked`.
   *
   * The entry is set to `null` rather than deleted, and that is the whole trick. Deleting would
   * make `effectiveRole` fall through to its `"collaborator"` default and *promote* a revoked
   * observer, because every session-scoped guard is written as `effectiveRole(...) === "observer"`.
   * `null` short-circuits that lookup instead, so per-session grants — which normally outrank the
   * machine-level role, and which record a session's spawner as `owner` — cannot apply either.
   * They are cleared when the revocation is lifted; see {@link setDefaultRole}.
   *
   * `machineRoleFor` answers `undefined`, which is what makes `FsAuthorizer` deny.
   */
  revokeDefaultRole(userId: string): void {
    this.defaultRoles.set(userId, null);
  }

  /**
   * 3R: the machine-level role a user holds, or `undefined` when this machine has never been
   * shared with them — or no longer is (issue #103).
   *
   * The session-scoped `effectiveRole` cannot answer for a filesystem request, which names no
   * session — and its `?? "collaborator"` fallback would be exactly the wrong default there, since
   * D2 denies by default. This returns the share verbatim so the caller decides what absence
   * means. It is the accessor `FsAuthorizer`'s role resolver reads.
   *
   * A revoked user and an unknown one are deliberately indistinguishable here: both are "no role",
   * and D2's deny-by-default wants one answer, not two.
   */
  machineRoleFor(userId: string): Role | undefined {
    return this.defaultRoles.get(userId) ?? undefined;
  }

  private effectiveRole(sessionId: string, userId: string): Role {
    const machineRole = this.defaultRoles.get(userId);
    // An explicit revocation short-circuits: no per-session grant survives it (they are dropped by
    // `revokeDefaultRole`) and the `collaborator` default must not resurrect access. `observer` is
    // the most restrictive role this enum has; reachability itself is the relay's job, which stops
    // routing a revoked user's frames here at all.
    if (machineRole === null) return "observer";
    return this.roles.get(sessionId)?.get(userId) ?? machineRole ?? "collaborator";
  }

  private setRole(sessionId: string, userId: string, role: Role): void {
    const m = this.roles.get(sessionId) ?? new Map<string, Role>();
    m.set(userId, role);
    this.roles.set(sessionId, m);
  }

  /** Reply an error to the originating connection only (does NOT broadcast). See {@link emitError}
   *  for why the seq is a sentinel. */
  /**
   * `answers` is the `clientMsgId` of the command this refuses, echoed as `SessionEvent.requestId`.
   *
   * Without it a refusal is a sentence with no subject. `session.input` is the case that hurt: the
   * daemon says "Alice holds the turn", the client shows it — and the message the reader typed is
   * gone, because assistant-ui cleared the composer on send and nothing on this path knew *which*
   * send failed, so no draft could be handed back. `SessionEvent.requestId` already exists for
   * exactly this shape of correlation (it carries a spawn's `requestId` on a spawn refusal); this
   * extends it to the commands that carry a `clientMsgId`.
   */
  private replyError(ctx: ReplyContext, sessionId: string, message: string, answers?: string): void {
    ctx.reply({
      type: "session.event",
      sessionId,
      seq: OUT_OF_BAND_SEQ,
      ts: this.now(),
      event: { kind: "error", data: { message } satisfies SessionErrorData },
      ...(answers === undefined ? {} : { requestId: answers }),
    });
  }

  /**
   * A refusal that carries its reason as data as well as prose (`SessionErrorData.denied`).
   *
   * Separate from {@link replyError} because most refusals are *failures* — a git command that
   * returned non-zero, a session id nobody knows — and inventing a reason code for those would put a
   * vocabulary on the wire that means nothing. This is for the ones where the daemon knows *which
   * kind* of no it is saying, and where a client must be able to tell a permanent boundary from a
   * transient one without matching on English.
   */
  private replyRefusal(ctx: ReplyContext, sessionId: string, refusal: { reason: string; message: string }): void {
    ctx.reply({
      type: "session.event",
      sessionId,
      seq: OUT_OF_BAND_SEQ,
      ts: this.now(),
      event: {
        kind: "error",
        data: { message: refusal.message, denied: refusal.reason } satisfies SessionErrorData,
      },
    });
  }

  private roleGrant(command: Extract<ClientCommandMsg, { type: "role.grant" }>, ctx: ReplyContext): void {
    if (!this.sessions.has(command.sessionId)) {
      this.replyError(ctx, command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) !== "owner") {
      this.replyError(ctx, command.sessionId, "only the owner may grant roles");
      return;
    }
    this.setRole(command.sessionId, command.userId, command.role);
    this.emitPresence(command.sessionId);
  }

  /**
   * **Write intent** — the trigger that replaced the take-over ritual (design §4).
   *
   * Sending the first message to a `dead` conversation *awakens* it and then delivers the message,
   * in that order, with no prompt. No button, no ceremony: the user asked to talk to a session, and
   * they get to talk to it. Awakening is a resume in place at the same id, so there is one entry and
   * one history — never a fork.
   *
   * The silence here is not a claim that awakening is safe. It is justified by divergence detection
   * (§6) being the thing that protects the data, and by the alternative — a refusal, or a ritual —
   * standing in front of the overwhelmingly common case where nothing is competing.
   */
  private input(
    command: Extract<ClientCommandMsg, { type: "session.input" }>,
    ctx: ReplyContext,
    /**
     * True when this call is the retry an awakening was performed *for*.
     *
     * **Exactly one awakening per message, and this is what enforces it.** Without it the retry can
     * find the conversation `dead` again — a resumed agent that exits immediately, or a status
     * change racing the retry — and awaken a second time, which awakens a third, unbounded.
     * Measured: it exhausted a test worker's heap in `turn.e2e.test.ts`. One attempt, then an
     * honest refusal.
     */
    awakened = false,
  ): void {
    // An id nobody has heard of is **unknown**, not dead — checked first so it keeps answering with
    // the `clientMsgId` echo that lets a client hand the typed message back, rather than being
    // routed into an awakening that has nothing to awaken.
    if (!this.summaries.has(command.sessionId)) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`, command.clientMsgId);
      return;
    }
    // State next, and before `sessions.has`: a conversation nothing of ours executes is
    // unwritable whether or not its tailer has been materialised.
    const state = this.stateOf(command.sessionId);
    if (state === "occupied") {
      this.emitError(command.sessionId, this.occupiedRefusal(command.sessionId), command.clientMsgId);
      return;
    }
    if (state === "dead" && !awakened) {
      void this.awaken(command.sessionId, ctx, { then: () => this.input(command, ctx, true) });
      return;
    }
    if (state === "dead") {
      this.emitError(
        command.sessionId,
        "the session was resumed but is no longer running, so your message was not delivered",
        command.clientMsgId,
      );
      return;
    }
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`, command.clientMsgId);
      return;
    }
    const who = identityOf(ctx, command.userId);
    if (this.effectiveRole(command.sessionId, who.userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only", command.clientMsgId);
      return;
    }
    // In `pty` mode `send()` is a byte write to the terminal, so it goes through the same lease every
    // keystroke does (§7.2 R3). Deliberately *not* extended to `sdk` mode, where the lease has always
    // been advisory: R3 is about arbitrating a channel that has no message boundaries to attribute,
    // and tightening the sdk path would change behaviour this increment has no evidence about.
    if (this.ptyBridges.has(command.sessionId)) {
      // `who`, not `ctx`: the lease must record the person the role gate above admitted.
      const denied = this.claimTurn(command.sessionId, who, ctx.connectionId);
      if (denied !== null) {
        this.replyError(ctx, command.sessionId, denied, command.clientMsgId);
        return;
      }
      // §7.2 R2: no optimistic rendering in PTY mode. The PTY echoes the keystrokes to every terminal
      // view and the CLI then writes the user turn to the transcript, which the tail normalizes — so
      // emitting one here would put the same turn in the log twice, and `clientMsgId` cannot reconcile
      // them because the transcript does not carry it. The tail is the sole writer (I4).
      //
      // **But who typed it is not the tail's to know, and was being thrown away here.** The vendor
      // transcript records no identity, so the `user_message` that comes back carries only text, and
      // every reader — including the person who typed it — saw their own turn drawn as somebody
      // else's: left, outlined, "Another person" to a screen reader. R2 forbids *emitting* a turn
      // here; it does not forbid remembering who sent one. So the sender is parked and stamped onto
      // the tail's own event when it arrives (`Session.expectUserMessage`). The tail stays the sole
      // writer — nothing is added to the log, one field is filled in on the way past — and because
      // the daemon does it rather than the sending client, a *second* participant sees "Alice" and
      // not a turn that looks unattributed to them and mine to her.
      session.expectUserMessage(who.userId, who.name, command.text);
      // Failures are reported, not dropped. `send()` in this mode types into a PTY and can refuse -
      // the terminal has stopped taking writes, too many messages are already queued behind the
      // submit delay - and a `void`ed rejection would leave the sender with an empty composer and no
      // reason, which is the exact shape of the defect the refusal path exists to close. Stamped with
      // the `clientMsgId` so the client hands the words back.
      void session.send(command.text).catch((err: unknown) => {
        this.replyError(
          ctx,
          command.sessionId,
          err instanceof Error ? err.message : String(err),
          command.clientMsgId,
        );
      });
      return;
    }
    session.emitUserMessage(who.userId, who.name, command.text);
    void session.send(command.text);
    const turn = this.turns.get(command.sessionId);
    if (turn && turn.holder.userId === who.userId) {
      this.armTurn(command.sessionId, turn.holder, turn.connectionId);
      this.emitTurn(command.sessionId);
    }
  }

  private emitTurn(sessionId: string, takenFrom?: Viewer): void {
    const t = this.turns.get(sessionId);
    this.emit({
      type: "turn",
      sessionId,
      holder: t ? t.holder : null,
      expiresAt: t ? t.expiresAt : null,
      // Only ever set by a forced hand-over. Broadcast rather than sent to the loser alone, so every
      // viewer sees an attributed take rather than a lease that looks like it lapsed on its own.
      ...(takenFrom === undefined ? {} : { takenFrom }),
    });
  }

  private armTurn(sessionId: string, holder: Viewer, connectionId: string): void {
    this.turns.get(sessionId)?.cancel();
    // Derived from the injected clock, so the countdown a client renders and the lease the injected
    // scheduler enforces are measured against the same time. Falls back to wall-clock when `now()`
    // yields something Date cannot parse — several tests inject a placeholder stamp, and a display-only
    // field must not be able to throw out of an acquire.
    const base = Date.parse(this.now());
    const expiresAt = new Date((Number.isFinite(base) ? base : Date.now()) + this.turnTimeoutMs).toISOString();
    const cancel = this.scheduleTimeout(() => {
      this.turns.delete(sessionId);
      this.emitTurn(sessionId);
    }, this.turnTimeoutMs);
    this.turns.set(sessionId, { holder, connectionId, cancel, expiresAt });
  }

  /**
   * Take the turn token — subject to the same two gates every other write path enforces.
   *
   * Both gates were missing while `session.input`, `pty.input` and the decision path all had them,
   * which made this the one unarbitrated entry to the write path. That the token is advisory in
   * `sdk` mode is not a defence: §7.2 R3 makes holding it a *precondition* for writing to a PTY, so
   * an observer or a mirror viewer who can acquire it can block the people who are allowed to write
   * — and nothing in the daemon would refuse them, because every later check asks whether they hold
   * the turn, not whether they should have been given it.
   */
  private acquireTurn(
    command: Extract<ClientCommandMsg, { type: "turn.acquire" }>,
    ctx: ReplyContext,
  ): void {
    // State first, matching `input`, and before `sessions.has`. Only `occupied` is refused: a
    // `dead` conversation has nothing to arbitrate, and taking its lease before typing into it is
    // how a client reserves the keyboard for the awakening it is about to trigger.
    if (this.stateOf(command.sessionId) === "occupied") {
      this.replyError(ctx, command.sessionId, this.occupiedRefusal(command.sessionId));
      return;
    }
    if (!this.sessions.has(command.sessionId)) return;
    const who = identityOf(ctx);
    if (this.effectiveRole(command.sessionId, who.userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    const existing = this.turns.get(command.sessionId);
    if (existing && existing.holder.userId !== who.userId) {
      // Contested: no stealing. Re-emit so the requester learns who holds it.
      this.emitTurn(command.sessionId);
      return;
    }
    this.armTurn(command.sessionId, who, ctx.connectionId);
    this.emitTurn(command.sessionId);
  }

  private releaseTurn(
    command: Extract<ClientCommandMsg, { type: "turn.release" }>,
    ctx: ReplyContext,
  ): void {
    const existing = this.turns.get(command.sessionId);
    if (!existing || existing.holder.userId !== identityOf(ctx).userId) return;
    existing.cancel();
    this.turns.delete(command.sessionId);
    this.emitTurn(command.sessionId);
  }

  /**
   * How a session that is not writable becomes writable — **two different operations** (design §5).
   *
   * They share a name in the UI and nothing else, which is why the state says which one is about to
   * happen rather than making a caller work it out:
   *
   * - **`occupied`** — a process CADRE does not manage is executing it. This **stops that process**
   *   and then awakens the conversation under CADRE. It ends a process.
   * - **`alive`, lease held by somebody else** — a binding of ours is already executing it and
   *   another person has the keyboard. Nothing is stopped and nothing restarts: the **right to
   *   write** transfers, which the turn lease already models. It interrupts a person, so an
   *   unexpired lease is refused unless the caller says it means it (`force`).
   * - **`dead`** — nothing to take over. Awaken it, which is what typing into it would have done.
   */
  private async takeover(command: Extract<ClientCommandMsg, { type: "session.takeover" }>, ctx: ReplyContext): Promise<void> {
    const summary = this.summaries.get(command.sessionId);
    if (!summary) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    // `command.userId`, matching `takeLease` below. Checking `identityOf(ctx)` here while the lease
    // was written under `identityOf(ctx, command.userId)` meant a caller that never sent
    // `client.hello` was authorised as `anon-<conn>` — an id no grant names, so a default
    // collaborator — and then recorded as whoever they said they were. An observer took the
    // keyboard by omitting a hello.
    if (this.effectiveRole(command.sessionId, identityOf(ctx, command.userId).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    switch (this.stateOf(command.sessionId)) {
      case "alive":
        this.takeLease(command, ctx);
        return;
      case "dead":
        await this.awaken(command.sessionId, ctx, {});
        return;
      case "occupied":
        await this.stopAndAwaken(command, ctx);
        return;
    }
  }

  /**
   * §5(a): take the write lease from whoever holds it. Nothing is stopped.
   *
   * `acquireTurn` refuses to steal, and that refusal is right for an ordinary acquire — the whole
   * value of an advisory lease is that it is not silently reassignable. Take-over is the deliberate
   * override, and it stays deliberate in three ways: an **unexpired** lease is refused without
   * `force`, the refusal **names the holder** so a client can ask about a person rather than about a
   * session, and the resulting `turn` event carries `takenFrom` so the person who lost it is told at
   * the moment it happens instead of noticing a name change in a status line.
   */
  private takeLease(command: Extract<ClientCommandMsg, { type: "session.takeover" }>, ctx: ReplyContext): void {
    const who = identityOf(ctx, command.userId);
    const existing = this.turns.get(command.sessionId);
    if (existing === undefined || existing.holder.userId === who.userId) {
      // Free, or already this caller's. Arm it and say so; there is nothing to take.
      this.armTurn(command.sessionId, who, ctx.connectionId);
      this.emitTurn(command.sessionId);
      return;
    }
    const expired = Date.parse(existing.expiresAt) <= Date.parse(this.now());
    if (!expired && !command.force) {
      this.replyError(
        ctx,
        command.sessionId,
        `${existing.holder.name} is writing to this session and their turn has not expired; `
        + "taking it will interrupt them mid-message",
      );
      return;
    }
    const takenFrom = existing.holder;
    this.armTurn(command.sessionId, who, ctx.connectionId);
    this.emitTurn(command.sessionId, takenFrom);
  }

  /**
   * §5(b): stop the process occupying this conversation, then awaken it here.
   *
   * The stop is not a kill. It asks, it **waits** — a CLI mid-write has to finish its line or the
   * transcript is truncated, which is the corruption this design exists to avoid — it verifies by
   * `pid` and by a start token read either side, and **if the process will not stop it refuses**.
   * An unkillable process is a reason to stop rather than an obstacle to route around, and `force`
   * does not override this: it exists for interrupting a person, not for escalating to a kill.
   */
  private async stopAndAwaken(command: Extract<ClientCommandMsg, { type: "session.takeover" }>, ctx: ReplyContext): Promise<void> {
    const summary = this.summaries.get(command.sessionId);
    const occupant = this.occupantOf(command.sessionId);
    // Reaching here means a signal was *found* — `occupied` is only ever derived from one — so
    // there is always something to ask to stop, and its answer is honoured. An `unnamed` occupant
    // refuses here rather than being killed on a guess about which process it is.
    if (summary !== undefined && occupant !== null) {
      if (this.liveness === undefined) {
        this.replyError(ctx, command.sessionId, "this daemon cannot stop the process running this session");
        return;
      }
      const refusal = await this.liveness.stop(summary.vendor, occupant);
      if (refusal !== null) {
        this.replyError(ctx, command.sessionId, `take-over refused: ${refusal}`);
        return;
      }
    }
    await this.awaken(command.sessionId, ctx, {});
  }

  /**
   * Bring a conversation nothing is executing under a binding of this daemon's — **in place**.
   *
   * The single most important property is what it is not: `--resume <id>` at the *same* id, never a
   * fork. The old take-over minted a new session id and forked the transcript, which left two roster
   * entries and split one conversation's history across two files. One entry, one history.
   *
   * Ordering is staged, and deliberately so. `claude --resume` may append to or migrate the
   * transcript before failing, so "the conversation is unchanged" is not knowable on failure — the
   * tailer is retired and the conversation enrolled only once the child is known to be running.
   */
  private async awaken(
    sessionId: string,
    ctx: ReplyContext,
    opts: { mode?: SessionMode; then?: () => void },
  ): Promise<void> {
    const summary = this.summaries.get(sessionId);
    if (!summary) {
      this.emitError(sessionId, `unknown session ${sessionId}`);
      return;
    }
    if (this.effectiveRole(sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, sessionId, "observer role is read-only");
      return;
    }
    /**
     * The id the vendor will resume, which is **not always the CADRE session id**.
     *
     * For Claude the transcript's stem *is* the session id, so the fallback is exact. Codex names
     * its rollout after a runtime thread id, and a session CADRE spawned carries a CADRE id
     * (`app-N`) that names nothing the vendor has heard of — so resuming a dead spawned Codex
     * conversation on the session id would resume nothing, and would enrol a conversation row under
     * a native key that is not the thread's. The live binding remembers the real one.
     */
    const resumeId = this.mirrorResumeIds.get(sessionId)
      ?? this.conversationOf.get(sessionId)?.nativeSessionId
      ?? this.sessions.get(sessionId)?.vendorSessionId
      ?? sessionId;
    if (summary.vendor !== "claude" && resumeId === sessionId && this.origins.get(sessionId) === "spawned") {
      // Better a refusal that says why than a resume of the wrong thread, or of none.
      this.replyError(ctx, sessionId, `cannot resume this ${summary.vendor} conversation: its native thread id is not known`);
      return;
    }
    if (this.awakening.has(sessionId)) {
      // A double-click, or a second message arriving behind the first. Queue the follow-up onto the
      // awakening already in flight rather than starting a second agent for one conversation (I1).
      await this.awakening.get(sessionId);
      this.resume(sessionId, opts.then);
      return;
    }
    const mode = opts.mode ?? "sdk";
    /**
     * Codex has no PTY adapter, so a Codex conversation cannot be awakened into a terminal — the
     * per-vendor gap the liveness design §7 requires to "be reported, not hidden".
     *
     * **Reported as a boundary, and reported by the same words the rebind path uses.** The sentence
     * that stood here was hand-written and said "on this daemon", which is the one thing that is not
     * true of it: no daemon anywhere has a codex terminal adapter, so a reader who acts on it retries
     * or moves machines and gets the identical refusal. {@link modeRefusal} carries the distinction,
     * and `replyRefusal` carries the reason as data so a client can state the limitation up front
     * instead of discovering it after opening a terminal pane that will never fill in.
     *
     * It stays a refusal of *this mode* rather than of the awakening: the conversation can still be
     * woken into an SDK binding, which is what typing into it does.
     */
    const adapter = this.registry.resolveForMode(summary.vendor, mode)
      ?? (mode === "sdk" ? this.registry.resolve(summary.vendor) : undefined);
    if (!adapter) {
      this.replyRefusal(ctx, sessionId, modeRefusal(summary.vendor, mode, this.registry.modesFor(summary.vendor)));
      return;
    }
    const bindingId = bindingIdOf(ctx) ?? this.sessionBindings.get(sessionId);
    const ownerUserId = identityOf(ctx).userId;
    const args: Record<string, unknown> =
      summary.vendor === "claude"
        // No `forkSession`, and no fresh `sessionId`: both are what made the old take-over a fork.
        ? { resume: resumeId, ...(mode === "pty" ? { mode } : {}) }
        // Codex resume continues the same thread, which is what "in place" means for it.
        : { resumeThreadId: resumeId };
    const run = (async () => {
      // Claim before stopping: discovery must not re-adopt the transcript in the window between the
      // tailer going away and the new binding registering.
      this.takenOver.add(resumeId);
      const conversationId = await this.enrol(sessionId, summary, resumeId);
      await this.stop(sessionId);
      this.origins.set(sessionId, "spawned");
      this.setRole(sessionId, ownerUserId, "owner");
      await this.startManaged(sessionId, adapter, {
        machineId: summary.machineId, vendor: summary.vendor, cwd: summary.cwd, args, bindingId,
        ownerUserId,
        name: summary.name,
        ...(conversationId === undefined ? {} : { conversationId }),
      });
      /**
       * **Release the claim if the awakening did not take.**
       *
       * `stop()` retired the row before the resume was known to work, so a failure leaves the
       * conversation with no summary — and a `takenOver` entry, which is never cleared by design,
       * would then stop discovery ever listing it again. The conversation would disappear from the
       * roster permanently, for a resume that failed once. Releasing it puts the transcript back in
       * discovery's reach, so the next sweep restores the row and the user can try again.
       */
      if (!this.summaries.has(sessionId)) {
        this.takenOver.delete(resumeId);
        this.origins.delete(sessionId);
      }
    })().finally(() => { this.awakening.delete(sessionId); });
    this.awakening.set(sessionId, run);
    await run;
    this.resume(sessionId, opts.then);
  }

  /**
   * Run the action an awakening was performed *for*, but only if the awakening actually took.
   *
   * **This guard is load-bearing, not defensive.** The action that triggers an awakening is the same
   * one that gets retried after it, so a conversation that is still `dead` — the resume failed, or
   * the process exited the instant it started — would awaken, retry, awaken, retry, without bound.
   * Measured: it exhausted a test worker's heap. A failed awakening has already reported its own
   * error; what this adds is that the request which prompted it does not silently disappear either.
   */
  private resume(sessionId: string, then: (() => void) | undefined): void {
    if (then === undefined) return;
    if (this.stateOf(sessionId) === "alive") { then(); return; }
    this.emitError(sessionId, "the session could not be resumed, so your message was not delivered");
  }

  /**
   * Give an untracked conversation a row in this daemon's store, so awakening it is a *create* and
   * not only a spawn — the second axis (`tracked`) changing value.
   *
   * Safe to do implicitly, which is worth stating because it looks like it should need consent. A
   * `conversation` row is inert: an id, a cwd, timestamps. It authorises nothing on its own. What
   * carries commitments is the `artifact` row's `owned` flag — §2.2's guard against CADRE copying or
   * GC'ing a human's own files — and that is written by the capture loop *after* this daemon has
   * become the transcript's writer, which is exactly when it stops being somebody else's file.
   *
   * Idempotent for free: `conversationForNativeId` is the documented dedup key (§3.3), so a
   * conversation already known keeps its id, its lineage and its archive rather than gaining a
   * second row.
   */
  private async enrol(sessionId: string, summary: SessionSummary, nativeId: string): Promise<string | undefined> {
    const store = this.conversations;
    if (store === undefined) return undefined;
    try {
      const existing = await store.conversationForNativeId(nativeId);
      if (existing !== null) {
        this.trackedSessions.set(sessionId, true);
        return existing;
      }
      const conversationId = this.newConversationId();
      await store.createConversation({ id: conversationId, cwd: summary.cwd, title: summary.name, at: this.now() });
      this.trackedSessions.set(sessionId, true);
      return conversationId;
    } catch (err) {
      // Metadata must not decide whether a user can talk to their own session. The awakening
      // proceeds untracked, and the next capture pass will record what it can.
      console.warn(`[daemon] enrolling ${sessionId} failed:`, err);
      return undefined;
    }
  }

  /** Why a session cannot be written to, naming the process where one is nameable. */
  private occupiedRefusal(sessionId: string): string {
    const occupant = this.occupantOf(sessionId);
    if (occupant?.kind === "process" && occupant.pid !== undefined) {
      return `another process is running this session (pid ${occupant.pid}`
        + (occupant.cwd === undefined ? "" : ` in ${occupant.cwd}`)
        + "); taking it over will stop that process";
    }
    // `unnamed`: something was **found**, not merely suspected. The wording says so, because the
    // one thing this must not sound like is a guess.
    return "another process is running this session"
      + (occupant?.detail === undefined ? "" : ` — ${occupant.detail}`)
      + "; close it to write to this conversation here";
  }

  /** The durable conversation a live session executes, or undefined for one outside the split. */
  conversationIdOf(sessionId: string): string | undefined {
    return this.conversationOf.get(sessionId)?.conversationId;
  }

  /** The live binding of a session (§2). Undefined for mirrors and for sessions adopted raw. */
  bindingOf(sessionId: string): BindingSpec | undefined {
    return this.conversationOf.get(sessionId)?.binding;
  }

  /**
   * Serialize rebinds per session — **invariant I1**.
   *
   * Two concurrent requests must not both start an agent: that would be two processes with the same
   * `--session-id` writing the same transcript in the same cwd, which §2.1 calls corruption rather
   * than a tunable race. Chaining them means the second recomputes its tier against the binding the
   * first produced, so a request that has become a no-op resolves as one.
   */
  private enqueueRebind(
    sessionId: string,
    to: RebindTarget,
    acceptTier: RebindTier,
    interrupt: boolean,
    ctx: ReplyContext,
  ): Promise<void> {
    const previous = this.rebindGates.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => this.doRebind(sessionId, to, acceptTier, interrupt, ctx))
      // Settled, never rejected. Callers `void` this promise, and `stop`/`stopAll` await it: a
      // rejection escaping here is an unhandled rejection that can take down a daemon started with
      // strict rejection handling, for a metadata write that must not affect a live session.
      .catch((err: unknown) => {
        this.replyError(ctx, sessionId, `rebind failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (this.rebindGates.get(sessionId) === next) this.rebindGates.delete(sessionId);
      });
    this.rebindGates.set(sessionId, next);
    return next;
  }

  /** Wait for any in-flight rebind of this session to settle. Never rejects. */
  private async settleRebind(sessionId: string): Promise<void> {
    await this.rebindGates.get(sessionId)?.catch(() => {});
  }

  private async doRebind(
    sessionId: string,
    to: RebindTarget,
    acceptTier: RebindTier,
    interrupt: boolean,
    ctx: ReplyContext,
  ): Promise<void> {
    // A rebind queued behind another one can arrive after shutdown began; starting an agent then
    // would outlive the daemon's own teardown.
    if (this.stoppingAll) return;
    const session = this.sessions.get(sessionId);
    const summary = this.summaries.get(sessionId);
    // State first, and before the conversation lookup: a conversation nothing of ours executes has
    // a summary but no binding, so checking the binding first would answer "unknown session" about
    // one that plainly exists.
    const state = this.stateOf(sessionId);
    if (state === "occupied") {
      this.replyError(ctx, sessionId, this.occupiedRefusal(sessionId));
      return;
    }
    if (state === "dead" && this.origins.get(sessionId) === "discovered") {
      // The second write intent (§4): switching a discovered conversation to the terminal view is a
      // rebind request against something with no binding to rebind. Awaken it *into the mode asked
      // for* rather than refusing, which is the whole point — the user asked for a terminal.
      await this.awaken(sessionId, ctx, { mode: to.mode });
      return;
    }
    const live = this.conversationOf.get(sessionId);
    if (!session || !summary || !live) {
      this.replyError(ctx, sessionId, `unknown session ${sessionId}`);
      return;
    }
    if (this.effectiveRole(sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, sessionId, "observer role is read-only");
      return;
    }
    const tier = rebindTier(live.binding, to, session.canSetModel(), live.mcpServers);
    if (tier === null) return; // nothing changed; a no-op is not an error
    if (tier === "T2" || tier === "T3") {
      this.replyError(ctx, sessionId, `rebind tier ${tier} (vendor change) is not implemented yet`);
      return;
    }
    // A mode is only a destination if something can execute it. `mirror` never is — §3 calls it a
    // staging state, never a destination — and `pty`/`acp` have no adapter until P2/§6 register one.
    // Recording a mode the running process does not implement would make the summary and the durable
    // binding row lie about how the conversation is being executed, which is the whole point of
    // recording them.
    const modeError = this.modeUnavailable(to.mode, live.binding.vendor, live.args);
    if (modeError !== null) {
      this.replyRefusal(ctx, sessionId, modeError);
      return;
    }
    // The reserved vendor-flag namespace again, at the other surface that builds a command line.
    // `session.rebind` carries no args of its own — a T1 relaunches the conversation's stored
    // `live.args` with the daemon's `resume` added — so this re-checks what a spawn accepted rather
    // than anything the rebinding caller sent. It is here because the rule is about *launching*, not
    // about one command: a conversation whose args predate the reservation, or one that reached
    // `conversationOf` through a path other than `spawn`, must not have its identity flags reach the
    // CLI on the next restart, where `--resume <nativeId>` and a smuggled `--resume <other>` would
    // be on the same command line with the smuggled one last and therefore winning.
    //
    // T1 only. A T0 changes the model in place and starts no process, so refusing one would be a
    // rule about command lines applied where there is no command line. Refused before the running
    // agent is stopped, so the refusal costs the conversation nothing.
    if (tier === "T1") {
      const vendor = to.vendor ?? live.binding.vendor;
      const reserved = reservedCliFlag(vendor, live.args);
      if (reserved !== undefined) {
        this.replyError(ctx, sessionId, reservedCliFlagRefusal(reserved, vendor));
        return;
      }
      // And the args-key half, re-checked here for the reason the flag half is: a T1 relaunches the
      // conversation's *stored* args, which may predate this reservation or have reached
      // `conversationOf` through a path other than `spawn`. A rebind is also the operation that most
      // needs the transcript to exist — `restoreTranscript` puts the vault's copy back and the vendor
      // is then asked to resume from it — so relaunching with persistence off would restart the agent
      // into a conversation it cannot resume next time.
      const reservedArg = reservedSpawnArg(vendor, live.args);
      if (reservedArg !== undefined) {
        this.replyError(ctx, sessionId, reservedSpawnArgRefusal(reservedArg, vendor));
        return;
      }
    }
    if (tierExceeds(tier, acceptTier)) {
      // The rule that a restart is never a silent toggle (§4.2), enforced server-side rather than
      // left to the UI: the caller is told the real cost and must ask again having accepted it.
      this.replyError(
        ctx,
        sessionId,
        `rebind costs ${tier}${tier === "T1" ? " (restarts the agent process)" : ""}, `
        + `above the accepted ${acceptTier}; resend session.rebind with acceptTier "${tier}"`,
      );
      return;
    }
    // §4.2: rebind requires idle. The daemon's only witness to "a turn is under way" is the turn
    // lease, which `session.input` arms — so a held lease is treated as busy. `interrupt` is the
    // explicit confirmation the rule calls for.
    const turn = this.turns.get(sessionId);
    if (turn !== undefined) {
      if (!interrupt) {
        this.replyError(ctx, sessionId, `rebind requires an idle conversation; ${turn.holder.name} holds the turn`);
        return;
      }
      turn.cancel();
      this.turns.delete(sessionId);
      this.emitTurn(sessionId);
    }

    const from = live.binding;
    const nextMode = to.mode ?? from.mode;
    const next: BindingSpec = {
      vendor: to.vendor ?? from.vendor,
      mode: nextMode,
      ...pick("model", to.model ?? from.model),
      ...pick("endpoint", to.endpoint ?? from.endpoint),
      ...pick("mcp", to.mcpServers === undefined ? from.mcp : mcpNames(to.mcpServers)),
      // Carried only into a terminal-backed binding: leaving a size on an `sdk` binding would make
      // the roster describe a screen that does not exist, and would price the next rebind wrongly.
      ...(nextMode === "pty" ? pick("cols", to.cols ?? from.cols) : {}),
      ...(nextMode === "pty" ? pick("rows", to.rows ?? from.rows) : {}),
    };

    if (tier === "T0") {
      // §4.2's "or explicitly interrupts". T1 gets this for free — `session.stop()` interrupts the
      // query on its way out — but a T0 leaves the process running, so without this the flag would
      // release the lease and let the model change land mid-turn against a turn nobody stopped.
      if (turn !== undefined) await session.interrupt();
      try {
        await session.setModel(next.model!);
      } catch (err) {
        this.replyError(ctx, sessionId, `model change failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      live.binding = next;
      applyBinding(summary, live.conversationId, next);
      session.emitBindingChanged({
        conversationId: live.conversationId, tier, from: redactBinding(from), to: redactBinding(next),
        restarted: false, lost: [],
      });
      await this.conversations?.openBinding(live.conversationId, redactBinding(next), this.now());
      this.emit({ type: "session.lifecycle", sessionId, change: "created", summary: this.publishable(sessionId) ?? summary });
      return;
    }

    await this.rebindT1(sessionId, session, summary, live, from, next, to, ctx);
  }

  /**
   * T1 — native resume (§4.1). Stops the agent, resumes the same vendor session in place, and keeps
   * the conversation's `sessionId`, seq stream and replay buffer continuous across the restart.
   *
   * Resume **in place**, never `forkSession`: §3.3 measured that forking discards the session's
   * file-history/undo state, and a rebind is not a branch.
   */
  private async rebindT1(
    sessionId: string,
    session: Session,
    summary: SessionSummary,
    live: LiveConversation,
    from: BindingSpec,
    next: BindingSpec,
    to: RebindTarget,
    ctx: ReplyContext,
  ): Promise<void> {
    // By mode, not by vendor alone: this is the seam P2 opens. A conversation bound in `sdk` mode
    // carries no `adapterId`, so resolving by vendor would hand back the sdk adapter and restart it
    // while recording `pty`. `modeUnavailable` has already confirmed one exists.
    const adapter = this.registry.resolveForMode(
      next.vendor,
      next.mode,
      typeof live.args.adapterId === "string" ? live.args.adapterId : undefined,
    );
    if (!adapter) {
      this.replyError(ctx, sessionId, `no ${next.vendor} adapter available for mode ${next.mode}`);
      return;
    }
    // For Claude the daemon supplied its own session id at spawn, so the transcript stem *is* the
    // CADRE session id and the fallback is exact. Codex names its rollout after a thread id it only
    // learns at runtime; resuming a guess there would attach to nothing, or to something else.
    const nativeId = session.vendorSessionId ?? live.nativeSessionId
      ?? (next.vendor === "claude" ? sessionId : undefined);
    if (nativeId === undefined) {
      this.replyError(ctx, sessionId, `cannot resume: no ${next.vendor} session id is known yet`);
      return;
    }

    this.rebinding.add(sessionId);
    await this.stopCapture(sessionId);
    try {
      await session.stop();
      // The process that was holding these questions no longer exists, and the one replacing it has
      // never heard of them: a `tool_use_id` belongs to the CLI invocation that minted it, so no
      // decision made after this point can reach anything. Emitted on the **outgoing** session,
      // before its seq stream is handed on, so the withdrawal lands where the request did.
      //
      // A `pty` binding's own gate has usually withdrawn these already, on its way down and with a
      // reason only it can give; `withdrawPending` then finds nothing and adds nothing. What is left
      // for this call is every adapter that has no gate — an `sdk` binding's `canUseTool` promise
      // vanishes with its query and says nothing at all.
      this.withdrawPending(sessionId, session, "rebound",
        "the conversation was rebound, so the process holding this call was replaced");
      this.sessions.delete(sessionId);
      // Durability layer 3 (§2.2): if the vendor swept the transcript, put it back before asking the
      // vendor to resume from it. Native resume is then invoked unchanged.
      await this.restoreTranscript(next.vendor, sessionId, nativeId);
      const env = { ...(live.env ?? {}), ...(next.endpoint === undefined ? {} : endpointEnv(next.vendor, next.endpoint)) };
      const mcpServers = to.mcpServers ?? live.mcpServers;
      const args: Record<string, unknown> = {
        ...live.args,
        ...(next.vendor === "claude" ? { resume: nativeId } : { resumeThreadId: nativeId }),
      };
      const agent = await adapter.start({
        cwd: live.cwd,
        args: this.withTranscriptPath(next, args, next.vendor, nativeId, live.cwd),
        ...pick("model", next.model),
        ...pick("cols", next.cols),
        ...pick("rows", next.rows),
        ...(Object.keys(env).length === 0 ? {} : { env }),
        ...(mcpServers === undefined ? {} : { mcpServers }),
      });
      // The conversation was torn down while the new process was starting (`stop`, `stopAll`). Two
      // live agents is the corruption I1 exists to prevent, so the newcomer loses.
      if (this.stoppingAll || this.conversationOf.get(sessionId) !== live) {
        await agent.stop();
        return;
      }
      // As at spawn: record the size the PTY allocated, not the one that was requested.
      if (agent.pty !== undefined) {
        next.cols = agent.pty.cols;
        next.rows = agent.pty.rows;
      }
      live.binding = next;
      live.nativeSessionId = nativeId;
      live.env = Object.keys(env).length === 0 ? undefined : env;
      live.mcpServers = mcpServers;
      applyBinding(summary, live.conversationId, next);
      // The replay buffer moves with the conversation. Without this, a client attaching after a
      // rebind replays nothing that happened before it — including the `binding_changed` below,
      // which §4.2 requires to survive replay rather than only reaching whoever was watching.
      this.register(sessionId, summary, agent, this.sessionBindings.get(sessionId), {
        startSeq: session.lastSeq + 1,
        seed: session.snapshot(),
      });
      // Emitted *after* the restart succeeded, as the new session's first event: a `binding_changed`
      // written before the fact would claim `restarted: true` for a transition that may then fail,
      // and — emitted on the outgoing session — would consume the sequence number the replacement
      // is about to start from.
      this.sessions.get(sessionId)?.emitBindingChanged({
        conversationId: live.conversationId, tier: "T1", from: redactBinding(from),
        to: redactBinding(next), restarted: true, lost: [],
      });
      await this.recordLivePty(sessionId, agent, live.cwd, this.now(), from.mode === "pty");
    } catch (err) {
      // The conversation has no binding now. Retire it rather than leaving a summary that claims to
      // be running a process that does not exist — and retire it through the normal path, so the
      // binding row, capture loop, roles and turn lease go with it.
      this.replyError(ctx, sessionId, `rebind failed: ${err instanceof Error ? err.message : String(err)}`);
      // `rebinding` stays set across this call: it is what tells `stop` not to wait on the very
      // rebind that is calling it. The finally below clears it.
      await this.stop(sessionId);
      return;
    } finally {
      this.rebinding.delete(sessionId);
    }
    await this.conversations?.openBinding(live.conversationId, redactBinding(next), this.now());
    this.emit({ type: "session.lifecycle", sessionId, change: "created", summary: this.publishable(sessionId) ?? summary });
    this.startCapture(sessionId);
  }

  /**
   * Why a mode cannot be a rebind destination on this daemon, or null when it can.
   *
   * The question is whether anything registered here can *execute* the mode, which is a lookup by
   * `(vendor, mode)`:
   * resolving by `(vendor, adapterId)` and then checking the mode afterwards answers "no" for a
   * daemon that has a pty adapter, because a conversation bound in `sdk` mode names no adapter at all.
   *
   * **The refusal is built in the protocol, not here**, so that this and {@link awaken} — the two
   * paths one "Terminal" click can take, depending only on whether anything is currently executing
   * the conversation — cannot answer the same question two different ways. It is also what separates
   * "no adapter loaded on this machine" from "CADRE has none for this vendor at all", which used to
   * be one sentence covering both: a Codex conversation was told `mode pty has no adapter on this
   * daemon`, which reads as a broken install and sends the reader to retry on another machine.
   */
  private modeUnavailable(mode: SessionMode | undefined, vendor: Vendor, args: Record<string, unknown>): ModeRefusal | null {
    if (mode === undefined) return null;
    const adapterId = typeof args.adapterId === "string" ? args.adapterId : undefined;
    if (this.registry.resolveForMode(vendor, mode, adapterId) !== undefined) return null;
    return modeRefusal(vendor, mode, this.registry.modesFor(vendor));
  }

  /**
   * Tell a `pty` binding where the vendor keeps its transcript (§3.1's structure channel).
   *
   * The daemon answers this rather than the adapter because the directory layout is the *host's*
   * knowledge — `vendorTranscriptPath` is already injected for durability layer 3 — and duplicating
   * it in the adapter would give two places to be wrong about one path. Absent the injection the
   * adapter says so in a `status` event rather than silently producing no structured log.
   */
  private withTranscriptPath(
    binding: BindingSpec,
    args: Record<string, unknown>,
    vendor: Vendor,
    nativeId: string,
    cwd: string,
  ): Record<string, unknown> {
    if (binding.mode !== "pty" || args.transcriptPath !== undefined) return args;
    const transcriptPath = this.vendorTranscriptPath?.(vendor, nativeId, cwd);
    return transcriptPath === undefined ? args : { ...args, transcriptPath };
  }

  /** Durability layer 2 (§2.2): mirror this binding's owned transcript locally, one writer only. */
  private startCapture(sessionId: string): void {
    if (this.vault === undefined || this.locateTranscript === undefined) return;
    const summary = this.summaries.get(sessionId);
    // `owned` scope only (§2.2): a transcript somebody else is writing is not CADRE's to
    // duplicate. That is a question about *now* — after awakening, the same transcript is ours and
    // is captured — so it is the state that answers it, not how the session was found.
    if (summary === undefined || this.stateOf(sessionId) !== "alive") return;
    if (this.captures.has(sessionId)) return;
    const loop = new CaptureLoop(() => this.capturePass(sessionId), this.captureIntervalMs);
    this.captures.set(sessionId, loop);
    loop.start();
  }

  private async stopCapture(sessionId: string): Promise<void> {
    const loop = this.captures.get(sessionId);
    if (loop === undefined) return;
    this.captures.delete(sessionId);
    await loop.stop();
  }

  private async capturePass(sessionId: string): Promise<void> {
    const vault = this.vault;
    const locate = this.locateTranscript;
    const live = this.conversationOf.get(sessionId);
    const summary = this.summaries.get(sessionId);
    if (vault === undefined || locate === undefined || live === undefined || summary === undefined) return;
    const nativeId = this.sessions.get(sessionId)?.vendorSessionId ?? live.nativeSessionId;
    const path = await locate(summary.vendor as ArchiveVendor, sessionId, nativeId);
    if (path === null) return;
    live.nativeSessionId = nativeId ?? live.nativeSessionId ?? sessionId;
    await vault.capture(summary.vendor, live.nativeSessionId, path);
    await this.conversations?.recordArtifact({
      conversationId: live.conversationId,
      vendor: summary.vendor,
      nativeSessionId: live.nativeSessionId,
      machineId: summary.machineId,
      path,
      owned: true,
    });
  }

  /**
   * Put a swept transcript back where the vendor keeps it, so `--resume` works on a conversation
   * older than the vendor's own retention window (§2.2 layer 3).
   */
  private async restoreTranscript(vendor: Vendor, sessionId: string, nativeId: string): Promise<void> {
    if (this.vault === undefined || this.locateTranscript === undefined) return;
    // A located path means the vendor still has it; nothing to restore.
    if ((await this.locateTranscript(vendor as ArchiveVendor, sessionId, nativeId)) !== null) return;
    const dest = this.vendorTranscriptPath?.(vendor, nativeId, this.conversationOf.get(sessionId)?.cwd ?? "");
    if (dest === undefined) return;
    await this.vault.restore(vendor, nativeId, dest);
  }

  private decision(command: Extract<ClientCommandMsg, { type: "permission.decision" }>, ctx: ReplyContext): void {
    // State first: a conversation somebody else is executing cannot have its prompts answered
    // here, whether or not its tailer is materialised. A `dead` one has no pending request to
    // answer, so it falls through to the `unknown session` path rather than being special-cased.
    if (this.stateOf(command.sessionId) === "occupied") {
      this.emitError(command.sessionId, this.occupiedRefusal(command.sessionId));
      return;
    }
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    const who = identityOf(ctx, command.userId);
    if (this.effectiveRole(command.sessionId, who.userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    /*
      "Don't ask again for this session", from an agent that will ask again.

      `scope` reaches the adapter and only `codex-app-server` does anything with it
      (`acceptForSession`); the Claude SDK's `canUseTool` and the `pty` adapter's `PreToolUse` hook
      have nowhere to put it, so the decision behaved as a one-shot — and `approval_resolved`
      recorded `scope: "session"` anyway, leaving the audit trail asserting a standing rule that was
      never applied.

      **Refused, not downgraded.** Silently recording `once` would answer the tool call while
      discarding half of what the caller asked for, and the caller would find out by being asked
      again; refusing costs them one resend and tells them exactly why. Nothing in this repo sends
      `session` today — the desktop client and `cadre run` both send `once` — so this is a fence
      around a protocol value, not a feature being taken away. The alternative, a daemon-side memo,
      is argued down in `AgentSession.sessionScopedApprovals`: the vendor's rule is a tool *plus a
      pattern*, and a memo keyed on the tool name alone would turn one approved `Bash` into a
      standing allow for every `Bash` after it.

      **Only for a request that is actually open**, and that condition is not a detail. Told to
      resend, a caller whose `requestId` was withdrawn, expired or already decided would resend and
      be refused again for the real reason — so this message would have sent them somewhere that does
      not exist. Skipping the check hands those ids to the path below, whose whole job is telling
      those three cases apart. `isPending` only reads; nothing is consumed here. Found by review.
    */
    if (command.scope === "session" && this.isPending(command.sessionId, command.requestId) && !session.canScopeApprovals()) {
      this.replyError(
        ctx,
        command.sessionId,
        `this session's agent cannot persist an approval rule, so scope "session" would be recorded `
        + `as a standing decision it will not honour — it would ask again on the next tool call. `
        + `Resend with scope "once".`,
      );
      return;
    }
    const resolved = this.resolveDecision({
      sessionId: command.sessionId,
      requestId: command.requestId,
      decision: command.decision,
      scope: command.scope,
      by: who,
    });
    if (resolved) return;
    // It was refused. A repeat of an already-decided id stays silent — that is the idempotent
    // double-click, and the caller already saw the `approval_resolved` it is repeating. An id that
    // was *never* outstanding is a different thing entirely and has to say so, or a client with a
    // stale `requestId` watches its decision vanish with no explanation. Deliberately derived from
    // `resolveDecision`'s answer rather than re-testing the condition here: two copies of the rule is
    // how one of them ends up being the only one that runs.
    if (!this.isResolved(command.sessionId, command.requestId)) {
      this.replyError(ctx, command.sessionId, `no permission request ${command.requestId} is awaiting a decision`);
    }
  }

  /**
   * Idempotent first-wins resolution of a permission request (shared by the client decision path
   * and the async ContactChannel injection). Returns true if THIS call resolved it. Skips role
   * checks — callers gate as appropriate.
   *
   * Refuses an id the agent never asked about. The audit record here is the only account of who
   * approved what, and one that can be written by naming an arbitrary `requestId` is not an account
   * of anything: a caller could manufacture "Alice approved rm -rf" for a request that never
   * existed. {@link isPending} is the whole authority for "this is a real, open question".
   */
  private resolveDecision(p: {
    sessionId: string;
    requestId: string;
    decision: "allow" | "deny";
    scope: "once" | "session";
    by: Viewer;
  }): boolean {
    const session = this.sessions.get(p.sessionId);
    if (!session) return false;
    if (!this.isPending(p.sessionId, p.requestId)) return false;
    const perSession = this.resolved.get(p.sessionId) ?? new Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>();
    if (perSession.has(p.requestId)) return false;
    perSession.set(p.requestId, { by: p.by, decision: p.decision, ts: this.now() });
    this.resolved.set(p.sessionId, perSession);
    this.pendingRequests.get(p.sessionId)?.delete(p.requestId);
    // Fire-and-forget, but not unobserved: the audit entry above and the event below both claim the
    // decision reached the agent. If it did not, that claim has to be retracted, not left standing.
    // `p.by` goes to the agent, not only into the audit event: in `pty` mode the decision reaches the
    // vendor as a `permissionDecisionReason` the TUI prints and the model reads, so a denial that
    // carried no identity would be the §8.1 attribution gap surviving in the one place a human and a
    // model both look. Adapters that have nowhere to put it ignore it.
    void session.respondPermission(p.requestId, p.decision, p.scope, { userId: p.by.userId, name: p.by.name })
      // The agent is passed along, not looked up again on failure: by the time a rejection lands, a
      // rebind may have registered a *different* agent under this session id, and re-opening the
      // request against a process that never heard of it is not a rollback.
      .catch((err) => this.unrecordDecision(p.sessionId, p.requestId, err, session));
    session.emitApprovalResolved({ requestId: p.requestId, userId: p.by.userId, name: p.by.name, decision: p.decision, scope: p.scope });
    this.cancelEscalation(p.sessionId, p.requestId);
    return true;
  }

  /**
   * Undo a recorded decision the agent refused to accept, and say so where the claim was made.
   *
   * Restoring the pending entry matters as much as dropping the audit one: {@link resolveDecision}
   * will not touch a request that is not outstanding, so a rollback that forgot this would leave the
   * prompt permanently undecidable — a worse failure than the stale audit record it set out to fix.
   */
  private unrecordDecision(sessionId: string, requestId: string, err: unknown, agent?: Session): void {
    this.resolved.get(sessionId)?.delete(requestId);
    const session = this.sessions.get(sessionId);
    // The session is already gone: `stop()` cleared the audit map and nobody is listening, so there
    // is no standing claim left to retract.
    if (session === undefined) return;
    const message = err instanceof Error ? err.message : String(err);
    /*
      **"Still pending" is only true while there is something left to answer it.**

      A decision leaves the pending ledger *before* the agent has confirmed it, so a rejection that
      arrives after the agent is gone lands in a gap the lifecycle sweep has already passed: the id
      was not in `pendingRequests` when the session closed, so nothing withdrew it — and re-opening
      it here would put a permanently unanswerable id back into the ledger, on a session with no
      process behind it. A later click would then be *accepted*, recorded, routed to nothing, and
      rejected again. Found by review, in exactly that shape.

      Two ways the agent can be gone, and they are told apart by identity rather than by state,
      because a rebind leaves a perfectly healthy `running` summary over a different process:

      - a **different** `Session` is registered under this id — the conversation was rebound, so the
        process that would have received this decision has been replaced;
      - the same one, no longer running — the CLI exited.

      Either way the honest statement is a withdrawal, not a re-open. It goes on whichever session
      owns the stream now, because that is where the `approval_resolved` being retracted was written.
    */
    const replaced = agent !== undefined && session !== agent;
    const ended = this.summaries.get(sessionId)?.status !== "running";
    if (replaced || ended) {
      this.retirePendingRequest(sessionId, requestId);
      session.emitStreamError(
        `permission ${requestId} was not applied (${message}); the agent it was meant for is gone, `
        + "so it cannot be answered",
      );
      session.emitPermissionWithdrawn({
        requestId,
        cause: replaced ? "rebound" : "session_ended",
        reason: replaced
          ? "the conversation was rebound before this decision reached the agent"
          : "the session ended before this decision reached the agent",
      });
      return;
    }
    this.trackPendingRequest(sessionId, requestId);
    // Into the stream, not out of band. The `approval_resolved` this retracts is in the replay ring
    // and in the archive; a correction that was not would leave every later reader — a reconnect, a
    // replay, the archive — still being told the permission was applied.
    session.emitStreamError(`permission ${requestId} was not applied (${message}); it is still pending`);
  }

  private trackPendingRequest(sessionId: string, requestId: string): void {
    const open = this.pendingRequests.get(sessionId) ?? new Set<string>();
    open.add(requestId);
    this.pendingRequests.set(sessionId, open);
  }

  /**
   * Withdraw every question this session is still holding, and say so in its own stream.
   *
   * The general form of a defect first found in one place: a `pty` gate's deadline denied a tool
   * call and told nobody, leaving `pendingRequests` populated, an escalation possibly in flight, and
   * every attached client rendering an **actionable** Allow / Deny for a decision that could no
   * longer land. Expiry is only the first of four ways that happens — a CLI can die mid-prompt, a
   * session can be stopped, a conversation can be rebound — and all four end the same way, so all
   * four end here.
   *
   * **Idempotent against the adapter, on purpose.** A `pty` session's own gate withdraws its
   * requests individually as it refuses them, with a reason only it knows
   * (`SessionApprovals.close`), and the tap in {@link register} has already drained those ids by the
   * time this runs. So this emits only for what is *still* outstanding: the precise account wins
   * where there is one, and this is the floor for every adapter that has none — which is all of them
   * except the `pty` gate, including the SDK path whose `canUseTool` promise simply evaporates when
   * its query is torn down.
   *
   * Nothing is emitted for a session with nothing pending, so the ordinary end of an ordinary
   * session adds no event.
   */
  private withdrawPending(
    sessionId: string,
    session: Session | undefined,
    cause: PermissionWithdrawalCause,
    reason: string,
  ): void {
    const open = this.pendingRequests.get(sessionId);
    if (open === undefined || open.size === 0) return;
    for (const requestId of [...open]) {
      this.retirePendingRequest(sessionId, requestId);
      session?.emitPermissionWithdrawn({ requestId, cause, reason });
    }
  }

  /**
   * Drop one request from the ledger and stop chasing a human for it.
   *
   * Not merely the inverse of {@link trackPendingRequest}: cancelling the escalation is the half
   * that matters outside this process. Without it a withdrawn request still reaches a `ContactChannel`
   * — somebody's phone buzzes asking them to approve a tool call that was refused ten minutes ago,
   * and their answer would then be rejected by {@link resolveDecision} for an id that is no longer
   * pending.
   */
  private retirePendingRequest(sessionId: string, requestId: string): void {
    this.pendingRequests.get(sessionId)?.delete(requestId);
    this.cancelEscalation(sessionId, requestId);
  }

  /** True while the agent has an unanswered question under this id. */
  private isPending(sessionId: string, requestId: string): boolean {
    return this.pendingRequests.get(sessionId)?.has(requestId) ?? false;
  }

  private scheduleEscalation(sessionId: string, requestId: string, tool: string | undefined, cwd: string, vendor: string): void {
    const key = escalationKey(sessionId, requestId);
    if (this.escalations.has(key)) return;
    const cancelTimer = this.scheduleTimeout(() => {
      this.escalations.delete(key);
      void this.escalate({ sessionId, requestId, tool, cwd, vendor });
    }, this.escalationGraceMs);
    this.escalations.set(key, { sessionId, cancelTimer });
  }

  private async escalate(ctx: ApprovalContext): Promise<void> {
    if (!this.contactChannel) return;
    if (!this.sessions.has(ctx.sessionId)) return;
    if (this.isResolved(ctx.sessionId, ctx.requestId)) return;
    if (this.hasViewers(ctx.sessionId)) return;
    // Bounded here rather than trusted to the channel. `requestApproval` is third-party code; one
    // that never settles would otherwise hold this promise and leave the prompt unanswered for the
    // life of the daemon, and one that *rejects* would surface as an unhandled rejection, since
    // this method is called with `void`.
    const channel = this.contactChannel;
    const result = await this.awaitWithDeadline(
      // Invoked *inside* a promise so a channel that throws synchronously — rather than returning a
      // rejected promise — is caught here too. Escalation is launched with `void`, so anything that
      // escapes this call becomes an unhandled rejection and takes the process's exit code with it.
      Promise.resolve().then(() => channel.requestApproval(ctx)),
      this.channelTimeoutMs,
      () => channel.cancel?.(ctx.sessionId, ctx.requestId),
    );
    if (!result) return;
    this.resolveDecision({
      sessionId: ctx.sessionId,
      requestId: ctx.requestId,
      decision: result.decision,
      scope: "once",
      by: result.approver,
    });
  }

  /**
   * `promise`, or `undefined` once `ms` elapses — whichever comes first. A rejection counts as
   * `undefined`, so a throwing dependency cannot escape as an unhandled rejection.
   *
   * The deadline rides the injected scheduler, not `setTimeout`, so a test drives it with the same
   * clock it drives the escalation grace with.
   */
  private awaitWithDeadline<T>(promise: Promise<T>, ms: number, onDeadline?: () => void): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve) => {
      let settled = false;
      const cancelTimer = this.scheduleTimeout(() => {
        if (settled) return;
        settled = true;
        // Resolve *first*, then notify. `onDeadline` is a third-party call (a channel's `cancel`);
        // letting it throw before the resolve would leave this promise pending forever, which is the
        // exact failure the deadline exists to prevent.
        resolve(undefined);
        try {
          onDeadline?.();
        } catch { /* the channel's problem, not this deadline's */ }
      }, ms);
      const finish = (value: T | undefined): void => {
        if (settled) return;
        settled = true;
        cancelTimer();
        resolve(value);
      };
      promise.then(finish, () => finish(undefined));
    });
  }

  private isResolved(sessionId: string, requestId: string): boolean {
    return this.resolved.get(sessionId)?.has(requestId) ?? false;
  }

  private hasViewers(sessionId: string): boolean {
    for (const conn of this.connections.values()) if (conn.sessions.has(sessionId)) return true;
    return false;
  }

  private cancelEscalation(sessionId: string, requestId: string): void {
    const key = escalationKey(sessionId, requestId);
    const pending = this.escalations.get(key);
    if (pending) {
      pending.cancelTimer();
      this.escalations.delete(key);
    }
    // Unconditional, outside that guard. The map entry is deleted the moment the grace timer fires,
    // so by the time the channel is actually *waiting* there is nothing in it — which is precisely
    // when telling the channel to stop matters most. Guarding this on the timer meant an in-app
    // decision never recalled a Slack prompt that had already gone out.
    this.contactChannel?.cancel?.(sessionId, requestId);
  }

  private async startArchiverFor(
    summary: SessionSummary,
    vendorSessionId: (() => string | undefined) | string | undefined,
    ownerUserIdHint: string | undefined,
    parentSessionId?: string,
  ): Promise<void> {
    if (this.stoppingAll || this.stateOf(summary.sessionId) !== "alive" || this.archive === undefined || this.archivers.has(summary.sessionId)) {
      // No archiver will claim a key epoch for this session, so release its grants at
      // epoch 0 - the forwarder withholds them until an epoch is known.
      this.allowSessionGrantsAtEpochZero(summary.sessionId);
      return;
    }
    const bindingId = this.sessionBindings.get(summary.sessionId);
    // Codex only learns its native thread id once the thread starts, and that id names
    // the rollout file, so a single read here is usually still empty. Re-read and retry
    // for a bounded window rather than skipping the session's archive forever.
    let transcriptPath: string | null = null;
    for (let attempt = 0; attempt < this.archiveLocateAttempts; attempt += 1) {
      if (attempt > 0) await new Promise<void>((resolve) => { setTimeout(resolve, this.archiveLocateDelayMs).unref?.(); });
      const nativeId = typeof vendorSessionId === "function" ? vendorSessionId() : vendorSessionId;
      transcriptPath = await this.archive.locateTranscript(summary.vendor, summary.sessionId, nativeId);
      if (transcriptPath !== null) break;
      // Stop early when the session died or archiving was torn down meanwhile.
      if (this.stoppingAll || this.summaries.get(summary.sessionId)?.status !== "running") break;
    }
    if (transcriptPath === null) {
      this.allowSessionGrantsAtEpochZero(summary.sessionId);
      return;
    }

    const ownerUserId = ownerUserIdHint ?? await this.archive.ownerUserIdFor(summary.machineId, bindingId);
    const workspaceId = await this.archive.workspaceIdFor(summary.machineId, bindingId);
    if (ownerUserId === null || workspaceId === null) {
      this.allowSessionGrantsAtEpochZero(summary.sessionId);
      return;
    }

    const sessionKey = this.sessionKeyStore.ensure(summary.sessionId);
    const archiver = new SessionArchiver(
      {
        sessionId: summary.sessionId,
        machineId: summary.machineId,
        workspaceId,
        ownerUserId,
        vendor: summary.vendor,
        transcriptPath,
        sessionKey,
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      },
      {
        client: this.archiveClientFor(summary.machineId, bindingId),
        sessionKeyStore: this.sessionKeyStore,
        onSessionKeyRotated: this.onSessionKeyRotated,
        readBytes,
        statSize,
        now: () => Date.now(),
      },
    );
    this.archivers.set(summary.sessionId, archiver);
    try {
      await archiver.start();
      const current = this.summaries.get(summary.sessionId);
      if (this.stoppingAll || !current || current.status !== "running" || !this.archivers.has(summary.sessionId)) {
        this.archivers.delete(summary.sessionId);
        await archiver.finalize();
        this.sessionKeyStore.drop(summary.sessionId);
      }
    } catch (err) {
      this.archivers.delete(summary.sessionId);
      throw err;
    }
  }

  private launchArchiverFor(
    summary: SessionSummary,
    vendorSessionId: (() => string | undefined) | string | undefined,
    ownerUserId: string | undefined,
    parentSessionId?: string,
  ): void {
    const started = this.startArchiverFor(summary, vendorSessionId, ownerUserId, parentSessionId)
      .catch((err) => {
        console.warn("[daemon] archiver start failed:", err);
      })
      .finally(() => {
        this.archiverStarts.delete(summary.sessionId);
      });
    this.archiverStarts.set(summary.sessionId, started);
  }

  private async finalizeArchiver(sessionId: string): Promise<void> {
    const existing = this.archiverFinalizes.get(sessionId);
    if (existing !== undefined) {
      await existing;
      return;
    }
    const finalized = this.doFinalizeArchiver(sessionId)
      .finally(() => {
        this.archiverFinalizes.delete(sessionId);
      });
    this.archiverFinalizes.set(sessionId, finalized);
    await finalized;
  }

  private async doFinalizeArchiver(sessionId: string): Promise<void> {
    await this.archiverStarts.get(sessionId);
    const archiver = this.archivers.get(sessionId);
    this.archivers.delete(sessionId);
    try {
      await archiver?.finalize();
    } catch {
      // Archival must not affect the live session lifecycle.
    } finally {
      this.sessionKeyStore.drop(sessionId);
    }
  }

  private stopArchiversForShutdown(): void {
    for (const [sessionId, archiver] of this.archivers) {
      archiver.stop();
      this.sessionKeyStore.drop(sessionId);
    }
    this.archivers.clear();
    for (const sessionId of this.sessions.keys()) this.sessionKeyStore.drop(sessionId);
  }
}

/**
 * Move a summary's "last worked on" forward, never backwards.
 *
 * Both feeds are wall clocks that can step: the daemon's own `now()` stamps the events of a
 * binding it owns, and a transcript's mtime can be restored or corrected under it. A row that
 * walks backwards is worse
 * than one that is a minute stale, so the later value always wins.
 */
/** The identity of a published liveness answer: the state, plus which process it names. */
function stateKey(state: SessionState, occupant: SessionOccupant | null): string {
  if (occupant === null) return state;
  return `${state} ${occupant.kind} ${occupant.pid ?? ""} ${occupant.procStart ?? ""}`;
}

function advanceModified(summary: SessionSummary, modifiedAt: string): void {
  const at = Date.parse(modifiedAt);
  if (Number.isNaN(at)) return;
  const current = summary.modifiedAt;
  if (current !== undefined && at <= Date.parse(current)) return;
  summary.modifiedAt = modifiedAt;
}

/**
 * The summary of a conversation **discovery** found rather than CADRE started.
 *
 * It deliberately asserts no state: `state` is derived at the boundary (`publishable`), because
 * whether anything is executing this transcript is a question about a process, and the answer
 * changes without anybody registering anything.
 */
function discoveredSummary(
  params: {
    sessionId: string; machineId: string; vendor: Vendor; cwd: string;
    modifiedAt?: string;
  },
  startedAt: string,
): SessionSummary {
  return {
    sessionId: params.sessionId,
    machineId: params.machineId,
    vendor: params.vendor,
    cwd: params.cwd,
    status: "running",
    // `startedAt` is when *this daemon* first saw the transcript, not when the human started it,
    // so it is the worst of the two candidates; the file's mtime is the real answer.
    startedAt,
    modifiedAt: params.modifiedAt ?? startedAt,
    lastSeq: -1,
    // Placeholders: both axes are overwritten by the derivation on every emit (`publishable`).
    // `occupied` rather than `dead` because if one ever *did* escape underived, the cautious value
    // is the one that must escape; `tracked: false` claims nothing.
    state: "occupied",
    tracked: false,
    name: basename(params.cwd),
    // **No `mode`.** A conversation nothing of CADRE's is executing has no binding, so there is no
    // mode to report — which is what `mirror` was pretending to be. `mode` is meaningful only while
    // `state === "alive"`; awakening is what gives this row one.
  };
}

/** `{ key: value }` when defined, `{}` otherwise — keeps optional binding fields off the object. */
function pick<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

/** Flatten a binding onto a summary so a roster row says how a conversation is being executed. */
function applyBinding(summary: SessionSummary, conversationId: string, binding: BindingSpec): void {
  summary.conversationId = conversationId;
  summary.mode = binding.mode;
  summary.model = binding.model;
  summary.endpoint = binding.endpoint === undefined ? undefined : redactEndpoint(binding.endpoint);
}

/**
 * A binding safe to broadcast, archive or persist.
 *
 * The live `BindingSpec` holds the endpoint exactly as the user gave it, because that is what the
 * agent process must receive and what the next rebind compares against. Everything that leaves the
 * daemon gets the credential-free form instead — `SessionSummary` reaches every viewer of a shared
 * machine, and `binding_changed` is archived.
 */
function redactBinding(binding: BindingSpec): BindingSpec {
  if (binding.endpoint === undefined) return binding;
  return { ...binding, endpoint: redactEndpoint(binding.endpoint) };
}

function defaultIdHint(vendor: Vendor): string {
  return vendor === "claude" ? "claude" : "codex-app-server";
}

/**
 * Who is issuing this command.
 *
 * One helper for every command, because attribution that varies by command type is attribution
 * nobody can reason about: `session.input` used to fall back to the command's own `userId` while
 * `permission.decision` and the turn commands fell back to `anon-<connId>`, so the same caller was
 * recorded — and role-checked — as two different people depending on which message they sent.
 *
 * `assertedUserId` is the command's self-declared field, used only when the connection never sent
 * `client.hello`. It is no *less* trustworthy than `ctx.identity` on a local socket (3a identity is
 * self-asserted there by design) and it never applies over the relay, where the relay stamps
 * `ctx.identity` over anything the sender claimed. Deliberately **not** offered to `role.grant`,
 * whose `userId` names the grantee rather than the caller.
 */
function identityOf(ctx: ReplyContext, assertedUserId?: string): Viewer {
  if (ctx.identity) return ctx.identity;
  if (assertedUserId !== undefined && assertedUserId !== "") return { userId: assertedUserId, name: assertedUserId };
  return { userId: `anon-${ctx.connectionId.slice(0, 8)}`, name: "anonymous" };
}

function bindingIdOf(ctx: ReplyContext): string | undefined {
  return (ctx as ReplyContext & { bindingId?: string }).bindingId;
}
