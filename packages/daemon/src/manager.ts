import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { AgentAdapter, AgentSession } from "@cadre/adapter";
import type { ArchiveVendor, ClientCommandMsg, DaemonEventMsg, PresenceMsg, PresenceViewer, Role, SessionClass, SessionForkEvent, SessionRotateKeyEvent, SessionSummary, ShareRole, SpawnTargetMsg, Vendor, Viewer } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import type { ContactChannel, ApprovalContext } from "./contact-channel.js";
import { Session } from "./session.js";
import { SessionKeyStore } from "./archive/key-store.js";
import { type ArchiveClientLike, readBytes, SessionArchiver, statSize } from "./archive/archiver.js";
import { restoreForkTranscript as defaultRestoreForkTranscript, type RestoreForkTranscript } from "./archive/fork.js";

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

export interface SessionManagerDeps {
  registry: AdapterRegistry;
  newId?: () => string;
  now?: () => string;
  /** Max mirrors holding a live tailer, across all vendors combined. Default 8. */
  maxLiveMirrors?: number;
  turnTimeoutMs?: number;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
  contactChannel?: ContactChannel;
  escalationGraceMs?: number;
  resolveTarget?: (target: SpawnTargetMsg) => Promise<ResolveSpawnTargetResult>;
  sessionKeyStore?: SessionKeyStore;
  archive?: SessionManagerArchiveDeps;
  restoreForkTranscript?: RestoreForkTranscript;
  onSessionKeyRotated?: (sessionId: string, newKey: string) => void | Promise<void>;
  /** Attempts to locate a transcript before giving up (Codex ids arrive late). */
  archiveLocateAttempts?: number;
  archiveLocateDelayMs?: number;
}

export interface SessionForkContext {
  machineId: string;
  machineSecretKey: string;
  bindingId?: string;
}

export class SessionManager {
  private readonly registry: AdapterRegistry;
  private readonly newId: () => string;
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
  private readonly takenOver = new Set<string>();
  private readonly mirrorResumeIds = new Map<string, string>();
  // Vendor-native session ids (e.g. Codex thread ids) of app-managed sessions, so
  // discovery skips cadred's own rollouts (filename ULID == thread id). Like takenOver,
  // intentionally never cleared: the rollout file outlives the session. See isClaimed / spec §5.
  private readonly claimedNativeIds = new Set<string>();
  // sessionId → requestId → who decided + outcome. First decision wins; later decisions for
  // the same requestId are dropped. This map IS the in-memory audit. Cleared in stop(). See spec §3.
  private readonly resolved = new Map<string, Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>>();
  private readonly contactChannel?: ContactChannel;
  private readonly escalationGraceMs: number;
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
  // requestId -> pending escalation. Cleared on resolution (cancelEscalation) or session stop.
  private readonly escalations = new Map<string, { sessionId: string; cancelTimer: () => void }>();
  // connectionId -> { identity, sessions it is attached to }. Drives presence; cleared on
  // detach/disconnect. Identity is client-asserted (client.hello), unauthenticated — see spec.
  private readonly connections = new Map<string, { identity: Viewer; sessions: Set<string> }>();
  // sessionId -> userId -> role. Only explicit grants are stored; absence = collaborator
  // (the default). The spawner/taker-over is recorded as owner. Per-session, in-memory,
  // dropped in stop(). Advisory guardrail only — userId is self-asserted. See spec.
  private readonly roles = new Map<string, Map<string, Role>>();
  // 3R: machine-level default roles (from relay shares). Consulted beneath per-session
  // grants; relay-verified userIds make this enforceable, not advisory. Cleared never —
  // shares are irrevocable this phase.
  private readonly defaultRoles = new Map<string, Role>();

  constructor(deps: SessionManagerDeps) {
    this.registry = deps.registry;
    this.newId = deps.newId ?? (() => randomUUID());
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
    this.resolveTarget = deps.resolveTarget;
    this.sessionKeyStore = deps.sessionKeyStore ?? new SessionKeyStore();
    this.archive = deps.archive;
    this.restoreForkTranscript = deps.restoreForkTranscript ?? defaultRestoreForkTranscript;
    this.onSessionKeyRotated = deps.onSessionKeyRotated;
    this.archiveLocateAttempts = deps.archiveLocateAttempts ?? 6;
    this.archiveLocateDelayMs = deps.archiveLocateDelayMs ?? 500;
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
      case "permission.decision":
        this.decision(command, ctx);
        return;
      case "session.list":
        ctx.reply({ type: "session.list.result", sessions: [...this.summaries.values()] });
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
        // Identity is captured by the transport onto ctx; no-op if it reaches here.
        return;
      case "turn.acquire":
        this.acquireTurn(command, ctx);
        return;
      case "turn.release":
        this.releaseTurn(command, ctx);
        return;
    }
  }

  listSessions(): string[] {
    return [...this.sessions.keys()];
  }

  listSessionSummaries(): SessionSummary[] {
    return [...this.summaries.values()];
  }

  listSessionSummariesFor(bindingId: string): SessionSummary[] {
    return [...this.summaries.values()].filter((summary) => this.sessionBindings.get(summary.sessionId) === bindingId);
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    // A never-materialised mirror has no Session to stop, but its summary must still
    // be retired (takeover relies on this) — otherwise the roster keeps a phantom.
    const deferred = this.deferredMirrors.delete(sessionId);
    if (!session && !deferred) return;
    this.liveMirrors.delete(sessionId);
    this.sessions.delete(sessionId);
    if (session) await session.stop(); // its onClose emits the ended lifecycle
    else {
      const summary = this.summaries.get(sessionId);
      if (summary) {
        summary.status = "ended";
        this.emit({ type: "session.lifecycle", sessionId, change: "ended", summary: { ...summary } });
      }
    }
    await this.finalizeArchiver(sessionId);
    this.summaries.delete(sessionId);
    this.sessionBindings.delete(sessionId);
    this.mirrorResumeIds.delete(sessionId);
    this.resolved.delete(sessionId);
    for (const [requestId, pending] of this.escalations) {
      if (pending.sessionId !== sessionId) continue;
      pending.cancelTimer();
      this.escalations.delete(requestId);
    }
    this.roles.delete(sessionId);
    this.turns.get(sessionId)?.cancel();
    this.turns.delete(sessionId);
  }

  async stopAll(): Promise<void> {
    this.stoppingAll = true;
    this.stopArchiversForShutdown();
    const all = [...this.sessions.values()];
    this.sessions.clear();
    this.deferredMirrors.clear();
    this.liveMirrors.clear();
    this.materialising.clear();
    await Promise.all(all.map((session) => session.stop()));
    this.summaries.clear();
    this.sessionBindings.clear();
    for (const turn of this.turns.values()) turn.cancel();
    this.turns.clear();
    for (const pending of this.escalations.values()) pending.cancelTimer();
    this.escalations.clear();
    this.resolved.clear();
    this.roles.clear();
    this.connections.clear();
  }

  private emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  private emitError(sessionId: string, message: string): void {
    this.emit({
      type: "session.event",
      sessionId,
      seq: 0,
      ts: this.now(),
      event: { kind: "error", data: { message } },
    });
  }

  private spawn(command: Extract<ClientCommandMsg, { type: "session.spawn" }>, ctx: ReplyContext): void {
    const adapterId = typeof command.args.adapterId === "string" ? command.args.adapterId : undefined;
    const adapter = this.registry.resolve(command.vendor, adapterId);
    if (!adapter) {
      const resolvedId = adapterId ?? defaultIdHint(command.vendor);
      this.emitError(this.newId(), `no adapter for vendor ${command.vendor} (id ${resolvedId})`);
      return;
    }
    const sessionId = this.newId();
    // Pass our own id to the Claude SDK so the persisted transcript stem is a known id
    // (lets discovery skip cadred's own sessions via isClaimed). See spec §5.
    const args = command.vendor === "claude" ? { ...command.args, sessionId } : command.args;
    void this.resolveAndStart(sessionId, command, ctx, adapter, args, bindingIdOf(ctx));
  }

  private async resolveAndStart(
    sessionId: string,
    command: Extract<ClientCommandMsg, { type: "session.spawn" }>,
    ctx: ReplyContext,
    adapter: AgentAdapter,
    args: Record<string, unknown>,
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
      this.setRole(sessionId, identityOf(ctx).userId, "owner");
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
      args?: Record<string, unknown>;
      projectId?: string;
      worktreeId?: string;
      name?: string;
      bindingId?: string;
      ownerUserId?: string;
      parentSessionId?: string;
    },
  ): Promise<void> {
    try {
      const agentSession = await adapter.start({ cwd: p.cwd, args: p.args });
      // Claim the vendor-native id so discovery skips cadred's own rollouts
      // (e.g. a Codex thread id == its rollout filename ULID). See spec §5.
      if (agentSession.vendorSessionId) {
        this.claimedNativeIds.add(agentSession.vendorSessionId);
        // Race fix: for vendors whose native id is only known after start (Codex), discovery
        // may have already adopted our own fresh session as a "human-started" mirror before we
        // could claim the id. Evict that bogus mirror now (frees its tailer, emits ended).
        // The new app-managed sessionId is newId() (app-N), never the vendorSessionId/ULID, so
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
        status: "running", startedAt, modifiedAt: startedAt, lastSeq: -1, class: "app-managed",
        name: p.name ?? basename(p.cwd),
        projectId: p.projectId,
        worktreeId: p.worktreeId,
      };
      this.register(sessionId, summary, agentSession, p.bindingId);
      // Read lazily: for Codex the native thread id only appears once the thread
      // starts, so a snapshot taken here is often still undefined.
      this.launchArchiverFor(summary, () => agentSession.vendorSessionId, p.ownerUserId, p.parentSessionId);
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
    sessionClass?: SessionClass;
    resumeId?: string;
    bindingId?: string;
  }): void {
    if (this.sessions.has(params.sessionId)) return;
    if (params.resumeId) this.mirrorResumeIds.set(params.sessionId, params.resumeId);
    this.register(params.sessionId, mirrorSummary(params, this.now()), params.agent, params.bindingId);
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
    sessionClass?: SessionClass;
    resumeId?: string;
    bindingId?: string;
    /** The transcript file's mtime. Defaults to now, i.e. "first seen". */
    modifiedAt?: string;
  }): void {
    if (this.sessions.has(params.sessionId) || this.deferredMirrors.has(params.sessionId)) return;
    if (params.resumeId) this.mirrorResumeIds.set(params.sessionId, params.resumeId);
    const summary = mirrorSummary(params, this.now());
    this.summaries.set(params.sessionId, summary);
    if (params.bindingId) this.sessionBindings.set(params.sessionId, params.bindingId);
    this.deferredMirrors.set(params.sessionId, {
      factory: params.factory,
      startSeq: 0,
      lastAttachedTick: 0,
    });
    this.emit({ type: "session.lifecycle", sessionId: params.sessionId, change: "created", summary: { ...summary } });
  }

  /** True while a mirror is registered but has no tailer (deferred or evicted). */
  isDeferredMirror(sessionId: string): boolean {
    return this.deferredMirrors.has(sessionId);
  }

  /** Retire a mirror completely: emits ended, then drops the summary and any tailer.
   * Used by discovery to bound the listed set over long uptime (design D6). */
  async dropMirror(sessionId: string): Promise<void> {
    if (this.summaries.get(sessionId)?.class !== "human-started") return;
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
    this.emit({ type: "session.lifecycle", sessionId, change, summary: { ...s } });
  }

  /**
   * Record when a session's underlying transcript was last written. Used by discovery, which is
   * the only thing that can see a human-started session being worked on.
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
    this.emit({ type: "session.lifecycle", sessionId: command.sessionId, change: "created", summary: { ...summary } });
  }

  /** True if a transcript with this id should NOT be mirrored: it belongs to an
   * app-managed session, or its resume id was taken over. See spec §5. */
  isClaimed(id: string): boolean {
    const s = this.summaries.get(id);
    if (s && s.class === "app-managed") return true;
    if (this.claimedNativeIds.has(id)) return true;
    return this.takenOver.has(id);
  }

  private register(
    sessionId: string,
    summary: SessionSummary,
    agentSession: AgentSession,
    bindingId?: string,
    /** Set when a deferred mirror materialises: continue its seq numbering and skip
     * the created lifecycle, which registerDeferredMirror already emitted. */
    resumed?: { startSeq: number },
  ): void {
    this.summaries.set(sessionId, summary);
    if (bindingId) this.sessionBindings.set(sessionId, bindingId);
    const session = new Session(
      sessionId,
      agentSession,
      (e) => {
        if (e.type === "session.event" && e.sessionId === sessionId) {
          summary.lastSeq = e.seq;
          // App-managed only. A mirror's events are stamped with the clock at the moment the
          // tailer *reads* the line, so backfilling a week-old transcript on first attach would
          // date it "just now". The file's mtime is the honest witness there, and discovery
          // feeds it through markModified().
          if (summary.class === "app-managed") advanceModified(summary, e.ts);
          if (this.contactChannel && summary.class === "app-managed" && e.event.kind === "permission_request") {
            const data = (e.event.data ?? {}) as { requestId?: string; tool?: string };
            if (data.requestId) this.scheduleEscalation(sessionId, data.requestId, data.tool, summary.cwd, summary.vendor);
          }
        }
        this.emit(e);
      },
      this.now,
      {
        ...(resumed !== undefined ? { startSeq: resumed.startSeq } : {}),
        onClose: (id, status) => {
          // An evicted mirror is being re-deferred, not ended: no lifecycle change.
          if (this.evicting.has(id)) return;
          // s is set before sessions in register(), so it is present here; guard is defensive
          const s = this.summaries.get(id);
          if (s) {
            s.status = status;
            this.sessionBindings.delete(id);
            this.emit({ type: "session.lifecycle", sessionId: id, change: status, summary: { ...s } });
          }
          void this.finalizeArchiver(id);
        },
      },
    );
    this.sessions.set(sessionId, session);
    if (resumed === undefined) {
      this.emit({ type: "session.lifecycle", sessionId, change: "created", summary: { ...summary } });
    }
    session.begin();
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
      ctx.reply({
        type: "session.event",
        sessionId: command.sessionId,
        seq: 0,
        ts: this.now(),
        event: { kind: "error", data: { message: `unknown session ${command.sessionId}` } },
      });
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
    this.defaultRoles.set(userId, role);
  }

  /**
   * 3R: the machine-level role a user holds, or `undefined` when this machine has never been
   * shared with them.
   *
   * The session-scoped `effectiveRole` cannot answer for a filesystem request, which names no
   * session — and its `?? "collaborator"` fallback would be exactly the wrong default there, since
   * D2 denies by default. This returns the share verbatim so the caller decides what absence
   * means. It is the accessor `FsAuthorizer`'s role resolver reads.
   */
  machineRoleFor(userId: string): Role | undefined {
    return this.defaultRoles.get(userId);
  }

  private effectiveRole(sessionId: string, userId: string): Role {
    return this.roles.get(sessionId)?.get(userId) ?? this.defaultRoles.get(userId) ?? "collaborator";
  }

  private setRole(sessionId: string, userId: string, role: Role): void {
    const m = this.roles.get(sessionId) ?? new Map<string, Role>();
    m.set(userId, role);
    this.roles.set(sessionId, m);
  }

  /** Reply an error to the originating connection only (does NOT broadcast). */
  private replyError(ctx: ReplyContext, sessionId: string, message: string): void {
    ctx.reply({
      type: "session.event",
      sessionId,
      seq: 0,
      ts: this.now(),
      event: { kind: "error", data: { message } },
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

  private input(command: Extract<ClientCommandMsg, { type: "session.input" }>, ctx: ReplyContext): void {
    // Class first: a mirror is read-only whether or not its tailer is materialised.
    if (this.summaries.get(command.sessionId)?.class === "human-started") {
      this.emitError(command.sessionId, "session is read-only (human-started); use takeover");
      return;
    }
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    const who = ctx.identity ?? { userId: command.userId, name: command.userId };
    session.emitUserMessage(who.userId, who.name, command.text);
    void session.send(command.text);
    const turn = this.turns.get(command.sessionId);
    if (turn && turn.holder.userId === who.userId) {
      this.armTurn(command.sessionId, turn.holder, turn.connectionId);
      this.emitTurn(command.sessionId);
    }
  }

  private emitTurn(sessionId: string): void {
    const t = this.turns.get(sessionId);
    this.emit({
      type: "turn",
      sessionId,
      holder: t ? t.holder : null,
      expiresAt: t ? t.expiresAt : null,
    });
  }

  private armTurn(sessionId: string, holder: Viewer, connectionId: string): void {
    this.turns.get(sessionId)?.cancel();
    const expiresAt = new Date(Date.now() + this.turnTimeoutMs).toISOString();
    const cancel = this.scheduleTimeout(() => {
      this.turns.delete(sessionId);
      this.emitTurn(sessionId);
    }, this.turnTimeoutMs);
    this.turns.set(sessionId, { holder, connectionId, cancel, expiresAt });
  }

  private acquireTurn(
    command: Extract<ClientCommandMsg, { type: "turn.acquire" }>,
    ctx: ReplyContext,
  ): void {
    if (!this.sessions.has(command.sessionId)) return;
    const who = identityOf(ctx);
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

  /** Promote a human-started mirror into a writable app-managed session. Claude
   * forks the transcript (resume + forkSession + a fresh sessionId); Codex resumes
   * the same thread (resumeThreadId). See spec §6/§7.
   * Known limitation: if the spawn fails after the mirror is stopped, the error
   * surfaces on the new session id (not the original); see plan out-of-scope.
   * Known limitation (Codex): resume continues the same thread (no fork isolation), so a
   * human turn on the original terminal between stop() and the new session starting can
   * interleave. Mitigated by the idle-terminal convention; see plan out-of-scope. */
  private async takeover(command: Extract<ClientCommandMsg, { type: "session.takeover" }>, ctx: ReplyContext): Promise<void> {
    const summary = this.summaries.get(command.sessionId);
    if (!summary) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (summary.class !== "human-started") {
      this.emitError(command.sessionId, "session is not a read-only mirror");
      return;
    }
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    const resumeId = this.mirrorResumeIds.get(command.sessionId) ?? command.sessionId;
    if (this.takenOver.has(resumeId)) return; // already taken over (e.g. double-click)
    const adapter = this.registry.resolve(summary.vendor);
    if (!adapter) {
      this.emitError(command.sessionId, `no ${summary.vendor} adapter available`);
      return;
    }
    const newId = this.newId();
    this.setRole(newId, identityOf(ctx).userId, "owner");
    const args: Record<string, unknown> =
      summary.vendor === "claude"
        ? { resume: resumeId, forkSession: true, sessionId: newId }
        // Codex has no fork: thread/resume continues the SAME thread. The resumed session's
        // vendorSessionId == resumeId, so claimedNativeIds will also hold it (redundant with
        // takenOver, harmless).
        : { resumeThreadId: resumeId };
    const bindingId = bindingIdOf(ctx) ?? this.sessionBindings.get(command.sessionId);
    this.takenOver.add(resumeId);
    await this.stop(command.sessionId);
    await this.startManaged(newId, adapter, {
      machineId: summary.machineId, vendor: summary.vendor, cwd: summary.cwd, args, bindingId,
      ownerUserId: identityOf(ctx).userId,
    });
  }

  private decision(command: Extract<ClientCommandMsg, { type: "permission.decision" }>, ctx: ReplyContext): void {
    // Class first: a mirror is read-only whether or not its tailer is materialised.
    if (this.summaries.get(command.sessionId)?.class === "human-started") {
      this.emitError(command.sessionId, "session is read-only (human-started); use takeover");
      return;
    }
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.effectiveRole(command.sessionId, identityOf(ctx).userId) === "observer") {
      this.replyError(ctx, command.sessionId, "observer role is read-only");
      return;
    }
    this.resolveDecision({
      sessionId: command.sessionId,
      requestId: command.requestId,
      decision: command.decision,
      scope: command.scope,
      by: ctx.identity ?? { userId: command.userId, name: command.userId },
    });
  }

  /** Idempotent first-wins resolution of a permission request (shared by the client
   * decision path and the async ContactChannel injection). Returns true if THIS call
   * resolved it. Skips role checks — callers gate as appropriate. */
  private resolveDecision(p: {
    sessionId: string;
    requestId: string;
    decision: "allow" | "deny";
    scope: "once" | "session";
    by: Viewer;
  }): boolean {
    const session = this.sessions.get(p.sessionId);
    if (!session) return false;
    const perSession = this.resolved.get(p.sessionId) ?? new Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>();
    if (perSession.has(p.requestId)) return false;
    perSession.set(p.requestId, { by: p.by, decision: p.decision, ts: this.now() });
    this.resolved.set(p.sessionId, perSession);
    void session.respondPermission(p.requestId, p.decision, p.scope);
    session.emitApprovalResolved({ requestId: p.requestId, userId: p.by.userId, name: p.by.name, decision: p.decision, scope: p.scope });
    this.cancelEscalation(p.requestId);
    return true;
  }

  private scheduleEscalation(sessionId: string, requestId: string, tool: string | undefined, cwd: string, vendor: string): void {
    if (this.escalations.has(requestId)) return;
    const cancelTimer = this.scheduleTimeout(() => {
      this.escalations.delete(requestId);
      void this.escalate({ sessionId, requestId, tool, cwd, vendor });
    }, this.escalationGraceMs);
    this.escalations.set(requestId, { sessionId, cancelTimer });
  }

  private async escalate(ctx: ApprovalContext): Promise<void> {
    if (!this.contactChannel) return;
    if (!this.sessions.has(ctx.sessionId)) return;
    if (this.isResolved(ctx.sessionId, ctx.requestId)) return;
    if (this.hasViewers(ctx.sessionId)) return;
    const result = await this.contactChannel.requestApproval(ctx);
    if (!result) return;
    this.resolveDecision({
      sessionId: ctx.sessionId,
      requestId: ctx.requestId,
      decision: result.decision,
      scope: "once",
      by: result.approver,
    });
  }

  private isResolved(sessionId: string, requestId: string): boolean {
    return this.resolved.get(sessionId)?.has(requestId) ?? false;
  }

  private hasViewers(sessionId: string): boolean {
    for (const conn of this.connections.values()) if (conn.sessions.has(sessionId)) return true;
    return false;
  }

  private cancelEscalation(requestId: string): void {
    const pending = this.escalations.get(requestId);
    if (!pending) return;
    pending.cancelTimer();
    this.escalations.delete(requestId);
    this.contactChannel?.cancel?.(requestId);
  }

  private async startArchiverFor(
    summary: SessionSummary,
    vendorSessionId: (() => string | undefined) | string | undefined,
    ownerUserIdHint: string | undefined,
    parentSessionId?: string,
  ): Promise<void> {
    if (this.stoppingAll || summary.class !== "app-managed" || this.archive === undefined || this.archivers.has(summary.sessionId)) {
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
 * Both feeds are wall clocks that can step: the daemon's own `now()` stamps app-managed events, and
 * a transcript's mtime can be restored or corrected under it. A row that walks backwards is worse
 * than one that is a minute stale, so the later value always wins.
 */
function advanceModified(summary: SessionSummary, modifiedAt: string): void {
  const at = Date.parse(modifiedAt);
  if (Number.isNaN(at)) return;
  const current = summary.modifiedAt;
  if (current !== undefined && at <= Date.parse(current)) return;
  summary.modifiedAt = modifiedAt;
}

function mirrorSummary(
  params: {
    sessionId: string; machineId: string; vendor: Vendor; cwd: string; sessionClass?: SessionClass;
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
    class: params.sessionClass ?? "human-started",
    name: basename(params.cwd),
  };
}

function defaultIdHint(vendor: Vendor): string {
  return vendor === "claude" ? "claude" : "codex-app-server";
}

function identityOf(ctx: ReplyContext): Viewer {
  return ctx.identity ?? { userId: `anon-${ctx.connectionId.slice(0, 8)}`, name: "anonymous" };
}

function bindingIdOf(ctx: ReplyContext): string | undefined {
  return (ctx as ReplyContext & { bindingId?: string }).bindingId;
}
