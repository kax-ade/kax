import { randomBytes } from "node:crypto";
import { relayAuthenticate, TransportServer, type PeerFactory, type SessionHost } from "@cadre/transport";
import { PROTOCOL_VERSION, pathStyleForPlatform, type DaemonInfoResultMsg } from "@cadre/protocol";
import { createSessionHostHandle, locateTranscriptById } from "./host.js";
import { acquireDaemonLock, type DaemonLock } from "./daemon-control/lock.js";
import { logPath } from "./daemon-control/paths.js";
import { CADRE_VERSION } from "./version.js";
import type { ClientCommandMsg } from "@cadre/protocol";
import {
  ArchiveClient,
  RelayForwarder,
  SessionKeyStore,
  type ConversationStore,
  type LiveSessionRecord,
  // Imported rather than re-declared here: this file used to keep its own two-entry copy of the
  // filesystem command list, so every operation added to the daemon after `fs.listDir` fell
  // through to the session host and was answered by nobody.
  isFsCommand,
  isShellCommand,
  type AdapterAdvertisement,
  type AdapterRegistry,
  type FsManager,
  type MirrorDiscovery,
  type ProjectManager,
  type SessionManager,
  type SessionManagerArchiveDeps,
  type ShellManager,
} from "cadred";
import { defaultConfigDir, type Binding, readBindings, readUserConfig, type UserConfig } from "./pair.js";

/** WebRTC is an optimization: if the native binding is unavailable, stay on the socket floor. */
async function loadNodePeerFactory(): Promise<PeerFactory | undefined> {
  try {
    return (await import("@cadre/transport/webrtc-node")).createNodePeer;
  } catch {
    return undefined;
  }
}

export interface DaemonHandle {
  port: number;
  forwarders: RelayForwarder[];
  /**
   * The `daemon.info` payload (§7.3). Answered here rather than in the transport, which cannot know
   * the state dir, the log path, the bindings or the boot nonce — those live in this composition
   * root. `TransportServer` only exempts `daemon.info` from the token requirement and forwards it
   * like any other command.
   */
  info(): DaemonInfoResultMsg;
  /** Resolves when a client asks for a graceful exit with `daemon.shutdown` (§7.5). */
  shutdownRequested: Promise<void>;
  /** The loopback capability token, also written into `daemon.lock` (§12.3). */
  token: string;
  stop(): Promise<void>;
}

/** Long enough for the `daemon.shutdown.ack` frame to leave the socket before it is closed. */
const SHUTDOWN_ACK_FLUSH_MS = 50;

const STARTED_BY_VALUES = new Set<DaemonInfoResultMsg["startedBy"]>(["app", "cli", "foreground", "login"]);

/** `CADRE_STARTED_BY`, defaulting to `foreground` so a hand-run `cadre up` labels itself (§7.3). */
function resolveStartedBy(explicit?: DaemonInfoResultMsg["startedBy"]): DaemonInfoResultMsg["startedBy"] {
  if (explicit !== undefined) return explicit;
  const fromEnv = process.env.CADRE_STARTED_BY as DaemonInfoResultMsg["startedBy"] | undefined;
  return fromEnv !== undefined && STARTED_BY_VALUES.has(fromEnv) ? fromEnv : "foreground";
}

/** Intercepts the two control commands; everything else goes to the session core untouched. */
function controlHost(
  inner: SessionHost,
  deps: { info: () => DaemonInfoResultMsg; requestShutdown: () => void },
): SessionHost {
  return {
    handle(command, ctx) {
      if (command.type === "daemon.info") {
        ctx.reply(deps.info());
        return;
      }
      if (command.type === "daemon.shutdown") {
        ctx.reply({ type: "daemon.shutdown.ack", accepted: true });
        deps.requestShutdown();
        return;
      }
      inner.handle(command, ctx);
    },
    onEvent(handler) {
      return inner.onEvent(handler);
    },
    onDisconnect(connectionId) {
      inner.onDisconnect?.(connectionId);
    },
    handleBinary(frame, ctx) {
      inner.handleBinary?.(frame, ctx);
    },
  };
}

type VcsCommand = Extract<ClientCommandMsg, {
  type:
    | "project.list"
    | "project.add"
    | "project.remove"
    | "project.reconnect"
    | "worktree.list"
    | "worktree.create"
    | "worktree.remove"
    | "worktree.merge"
    | "worktree.openReview";
}>;

const VCS_COMMAND_TYPES = new Set<string>([
  "project.list",
  "project.add",
  "project.remove",
  "project.reconnect",
  "worktree.list",
  "worktree.create",
  "worktree.remove",
  "worktree.merge",
  "worktree.openReview",
]);


export async function startDaemon(
  options: {
    port?: number;
    host?: SessionHost;
    mirror?: boolean;
    relay?: boolean;
    stateDir?: string;
    worktreeRoot?: string;
    adapterRegistry?: AdapterRegistry;
    /** Enforce one daemon per state directory (§7.6). `cadre up` sets it; tests do not. */
    lock?: boolean;
    /** Require the loopback capability token in `client.hello` (§12.3). */
    requireToken?: boolean;
    startedBy?: DaemonInfoResultMsg["startedBy"];
    token?: string;
    nonce?: string;
    /**
     * Conversation/binding metadata store (§2.2). Defaults to SQLite under the state dir.
     *
     * Forwarded from here and not only from `createSessionHostHandle`, which already took it,
     * because `startDaemon` is the composition root that owns the boot-time `live_session`
     * reconciliation below — and a reconciliation whose store cannot be substituted is a
     * reconciliation whose *ordering* cannot be tested. It was asserted in a comment and nowhere
     * else, which is exactly how the `options.host` hole below survived.
     */
    conversations?: ConversationStore;
  } = {},
): Promise<DaemonHandle> {
  let discovery: MirrorDiscovery | undefined;
  let manager: SessionManager | undefined;
  let projectManager: ProjectManager | undefined;
  let fsManager: FsManager | undefined;
  let shellManager: ShellManager | undefined;
  const forwarders: RelayForwarder[] = [];
  let host: SessionHost;
  /**
   * What this machine can run, in one probe pass — the source of `capabilities`, `adapters` and
   * `unavailable` for both `daemon.info` and the relay hello, so the daemon cannot describe itself
   * one way locally and another way remotely.
   *
   * Empty until a host is built, and an empty `adapters` is **omitted** from both advertisements
   * (below): `adapters` is optional on the wire and absent means "not advertised", which is a
   * different statement from "this machine can execute nothing" (see `MachineCapability`). An
   * embedder supplying its own `options.host` has no registry to ask, so it must say nothing rather
   * than claim it can execute no mode at all — and has nothing to say about missing vendors either.
   */
  let advertisement: () => AdapterAdvertisement = () => ({ capabilities: [], adapters: [], unavailable: [] });
  const configDir = defaultConfigDir();
  const stateDir = options.stateDir ?? configDir;
  // 16 random bytes per boot: the tie-breaker that tells a live lock holder from a recycled pid
  // (§7.6). 32 for the loopback token (§12.3).
  const nonce = options.nonce ?? randomBytes(16).toString("hex");
  const token = options.token ?? randomBytes(32).toString("hex");
  const startedAt = new Date().toISOString();
  const startedBy = resolveStartedBy(options.startedBy);
  // Before server.start(), so the operator gets the lock's actionable error (holder pid, port)
  // rather than a bare EADDRINUSE. The port stays the OS-enforced backstop underneath (§7.6).
  const lock: DaemonLock | undefined = options.lock === true
    ? await acquireDaemonLock({ stateDir, port: options.port ?? 7878, nonce, token, startedAt, startedBy })
    : undefined;
  try {
    const bindings = options.relay && !options.host ? readBindings(configDir) : [];
    const userConfig = options.relay && !options.host ? readUserConfig(configDir) : null;
    const sessionKeyStore = new SessionKeyStore();
    const archive = await archiveDepsFor(bindings, userConfig);
    if (options.host) {
      host = options.host;
    } else {
      const hostOptions: Parameters<typeof createSessionHostHandle>[0] = {
        mirror: options.mirror,
        // Path-based per-binding mirror routing needs a relay machine-checkouts endpoint.
        mirrorBindingId: bindings[0]?.bindingId,
        stateDir: options.stateDir,
        worktreeRoot: options.worktreeRoot,
        adapterRegistry: options.adapterRegistry,
        ...(options.conversations === undefined ? {} : { conversations: options.conversations }),
        sessionKeyStore,
        onSessionKeyRotated: (sessionId, newKey) => {
          for (const forwarder of forwarders) void forwarder.republishSessionKey(sessionId, newKey);
        },
      };
      if (archive !== undefined) hostOptions.archive = archive;
      const handle = createSessionHostHandle(hostOptions);
      host = handle.manager;
      manager = handle.manager;
      discovery = handle.discovery;
      advertisement = handle.advertisement;
      projectManager = handle.projectManager;
      fsManager = handle.fsManager;
      shellManager = handle.shellManager;
    }
    const composite = projectManager && fsManager && shellManager
      ? compositeHost(host, projectManager, fsManager, shellManager)
      : host;
    let boundPort = 0;
    const info = (): DaemonInfoResultMsg => {
      // One probe pass for all three fields: `capabilities`, `adapters` and `unavailable` are one
      // statement about this machine, and asking three times would walk `PATH` three times per call.
      const { capabilities, adapters, unavailable } = advertisement();
      return {
        type: "daemon.info.result",
        pid: process.pid,
        port: boundPort,
        url: `ws://127.0.0.1:${boundPort}`,
        stateDir,
        logFile: logPath(stateDir),
        nonce,
        cadreVersion: CADRE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        nodeVersion: process.version,
        startedBy,
        startedAt,
        capabilities,
        // Same rule as the relay uplink, so a daemon does not describe itself one way locally and
        // another way remotely: an empty list is the absence of an advertisement, not an advertisement
        // of absence.
        ...(adapters.length === 0 ? {} : { adapters }),
        // Why a vendor is missing from `capabilities`, for the one reader who can act on it. Omitted
        // when there is nothing missing, so "no news" stays the common case's wire shape.
        ...(unavailable.length === 0 ? {} : { unavailable }),
        // How to read the paths in every other message this daemon sends. Always stated - unlike
        // the two fields above there is no "nothing to report" case, and a client that has to guess
        // guesses from its own OS, which is exactly the defect this ends (#33).
        pathStyle: pathStyleForPlatform(process.platform),
        // Ids and URLs only — never key material (§7.3).
        bindings: bindings.map((binding) => ({
          bindingId: binding.bindingId,
          relayUrl: binding.relayUrl,
          machineId: binding.machineId,
          ...(binding.workspaceId.length > 0 ? { workspaceId: binding.workspaceId } : {}),
        })),
      };
    };
    let requestShutdown = (): void => {};
    const shutdownRequested = new Promise<void>((resolve) => {
      requestShutdown = () => {
        setTimeout(resolve, SHUTDOWN_ACK_FLUSH_MS).unref();
      };
    });
    const server = new TransportServer(controlHost(composite, { info, requestShutdown: () => requestShutdown() }), {
      port: options.port ?? 7878,
      ...(options.requireToken === true ? { requireToken: token } : {}),
    });
    // **Before `server.start()`**, and that ordering is the point: this is the reader of §2.2's
    // `live_session` table, and what it populates is a refusal (`SessionManager` declines to launch a
    // second CLI against a transcript a surviving terminal still holds — invariant I1 across a
    // restart). Run after the port is answering, it would leave a window in which the very first
    // `session.spawn` is judged against an empty table, which is precisely the spawn most likely to
    // be the resume of whatever the dead daemon was running.
    //
    // Rows only survive a daemon that *died*, so each is either a PTY whose process went with it —
    // reaped here — or one somehow still running, which this daemon cannot adopt (a PTY master is not
    // inheritable). Non-fatal: a metadata read must not stop a daemon from serving.
    //
    // Taken from the **composed host**, not from the locally-built `manager`. Reading the local one
    // meant a caller supplying `options.host` reconciled nothing at all: the port came up with the
    // guard empty, and one-live-binding across a daemon restart quietly stopped holding for every
    // embedder — the desktop app, the wrapper's own tests, anything driving `startDaemon` with its
    // own `SessionManager`. The hole was invisible because it had no symptom until two CLIs were
    // writing one transcript.
    await reconcileLiveSessionsOn(host);
    // Same ordering and the same reason: a shell a crashed daemon left running must be gone before
    // this daemon starts handing out terminals, or the machine accumulates one orphan per crash.
    for (const orphan of shellManager?.reconcileOrphans() ?? []) {
      console.warn(`[cadre] killed terminal ${orphan.terminalId} (pid ${orphan.pid}) left running by an earlier daemon`);
    }
    await server.start();
    boundPort = server.port;
    // The lock record and the log banner are written only once the server is answering, so a client
    // never dials a port that is bound but not yet serving (§7.4).
    lock?.setPort(boundPort);
    try {
      await discovery?.start();
    } catch (err) {
      await server.stop();
      throw err;
    }
    if (bindings.length > 0 && manager) {
      const relayManager = manager;
      const peerFactory = await loadNodePeerFactory();
      for (const binding of bindings) {
        const forwarder = new RelayForwarder({
          relayUrl: binding.relayUrl,
          machineId: binding.machineId,
          bindingId: binding.bindingId,
          publicKey: binding.publicKey,
          secretKey: binding.secretKey,
          listSessions: () => relayManager.listSessionSummariesFor(binding.bindingId),
          // One call rather than the two legacy accessors: the vendor list and the mode list in a
          // hello are one statement about this machine, and the relay holds that snapshot until the
          // next connect.
          advertisement,
          onEvent: (cb) => composite.onEvent(cb),
          handle: (command, ctx) => composite.handle(command, ctx),
          handleBinary: (frame, ctx) => composite.handleBinary?.(frame, ctx),
          listLocalPresence: () => relayManager.listLocalPresence(),
          emitExternalPresence: (msg) => relayManager.emitExternalPresence(msg),
          setDefaultRole: (userId, role) => {
            relayManager.setDefaultRole(userId, role);
            // A machine-level share takes that principal's terminals **and the output they
            // retained** with them (spec §7): a ring cleared only on close would otherwise hand the
            // pre-revocation screen back the next time access was regained.
            //
            // Unconditional, because `ShareRole` is `collaborator | observer` and never `owner` -
            // so a share can only ever *lower* what `machineRoleFor` reports, never raise it to
            // what a terminal needs. Writing `if (role !== "owner")` would read as though `owner`
            // were a share the relay can issue, which it is not.
            shellManager?.revoke(userId);
          },
          revokeDefaultRole: (userId) => {
            relayManager.revokeDefaultRole(userId);
            // Same reasoning as the share path above, and more sharply: a user who has lost every
            // role here must not keep a live terminal or the output it retained.
            shellManager?.revoke(userId);
          },
          releaseRelayViewer: (connectionId, sessionId) => relayManager.releaseRelayViewer(connectionId, sessionId),
          handleSessionFork: (event) => {
            void relayManager.handleSessionFork(event, {
              machineId: binding.machineId,
              machineSecretKey: binding.secretKey,
              bindingId: binding.bindingId,
            });
          },
          handleSessionRotateKey: (event) => {
            // Rotation rejects when its key wraps cannot be published; the archiver
            // has already stopped itself, so log rather than take the daemon down
            // with an unhandled rejection.
            relayManager.handleSessionRotateKey(event).catch((err) => {
              console.error(`[cadred] key rotation for ${event.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
            });
          },
          peerFactory,
          relayOnly: ["1", "true"].includes(process.env.CADRE_RELAY_ONLY ?? ""),
          sessionKeyStore,
          // With archiving on, an epoch must be established before grants go out.
          deferSessionGrants: archive !== undefined,
        });
        forwarders.push(forwarder);
        forwarder.start().catch((err) => {
          console.error(`[cadred] relay forwarder ${binding.bindingId} failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
    return {
      port: server.port,
      forwarders,
      info,
      shutdownRequested,
      token,
      stop: async () => {
        for (const forwarder of forwarders) forwarder.stop();
        await discovery?.stop();
        await projectManager?.stopAll();
        // §5: all shells die with `cadred`. Before the session manager, so a terminal is never left
        // running while the daemon is already refusing to answer for it.
        await shellManager?.stopAll();
        await manager?.stopAll();
        await server.stop();
        lock?.release();
      },
    };
  } catch (err) {
    lock?.release();
    throw err;
  }
}

/**
 * Reconcile `live_session` against what is actually running, for whatever host this daemon was given.
 *
 * Structural rather than a `manager !== undefined` check, because the property that matters is "this
 * host can answer for the terminals a previous daemon left behind", and that is true of a
 * `SessionManager` however it arrived — built here, or handed in by an embedder. A host that is not
 * one (a test double, a future remote host) simply has nothing to reconcile, which is the honest
 * answer rather than a silent skip for the case that does.
 *
 * Never throws: a metadata read must not stop a daemon from serving, and the in-process half of
 * invariant I1 (`conversationOf`) is unaffected either way.
 */
async function reconcileLiveSessionsOn(host: SessionHost): Promise<void> {
  const reconcile = (host as { reconcileLiveSessions?: () => Promise<LiveSessionRecord[]> }).reconcileLiveSessions;
  if (typeof reconcile !== "function") return;
  try {
    for (const row of await reconcile.call(host)) {
      console.warn(
        `[cadre] ${row.nativeSessionId} is still running as pid ${row.pid} in ${row.cwd}, from a `
        + `terminal an earlier daemon owned. CADRE cannot drive it; resuming that conversation is `
        + `refused until it exits.`,
      );
    }
  } catch (err) {
    console.warn("[cadre] reconciling live terminal sessions failed:", err);
  }
}

async function archiveDepsFor(bindings: Binding[], user: UserConfig | null): Promise<SessionManagerArchiveDeps | undefined> {
  if (bindings.length !== 1 || user === null) return undefined;
  const [binding] = bindings;
  if (binding === undefined || binding.workspaceId.length === 0 || binding.relayUrl !== user.relayUrl) return undefined;
  let token: string;
  const refreshToken = async (): Promise<string> => {
    token = await relayAuthenticate(user.relayUrl, user.publicKey, user.secretKey);
    return token;
  };
  try {
    token = await refreshToken();
  } catch {
    return undefined;
  }
  const client = new ArchiveClient({ baseUrl: binding.relayUrl, token, getToken: refreshToken });
  const matchesBinding = (machineId: string, bindingId?: string): boolean =>
    bindingId !== undefined ? bindingId === binding.bindingId : machineId === binding.machineId;
  return {
    client,
    locateTranscript: locateTranscriptById,
    ownerUserIdFor: async (machineId, bindingId) => matchesBinding(machineId, bindingId) ? user.userId : null,
    workspaceIdFor: async (machineId, bindingId) => matchesBinding(machineId, bindingId) ? binding.workspaceId : null,
  };
}

function compositeHost(
  host: SessionHost,
  projectManager: ProjectManager,
  fsManager: FsManager,
  shellManager: ShellManager,
): SessionHost {
  return {
    handle(command, ctx) {
      if (isVcsCommand(command)) { void projectManager.handle(command, ctx); return; }
      if (isFsCommand(command)) { void fsManager.handle(command, ctx); return; }
      // Plain shell terminals. Routed here rather than into `SessionManager` because a shell has no
      // session: every lookup there is keyed by one, and `undefined` is a key - which is how two
      // terminals end up sharing an entry. Reached over the relay too, deliberately, so that a
      // remote caller is *refused by the authorizer* rather than by a routing gap that a later
      // refactor could close by accident.
      if (isShellCommand(command)) { shellManager.handle(command, ctx); return; }
      // Cancellation is registry-wide, not fs-specific; FsManager happens to own the registry
      // because it is the only thing registering work in it today.
      if (command.type === "request.cancel") { fsManager.cancel(command, ctx); return; }
      host.handle(command, ctx);
    },
    onEvent(handler) {
      const a = host.onEvent(handler);
      const b = projectManager.onEvent(handler);
      // FsManager has no event stream today; if it grows one later it slots in here.
      return () => { a(); b(); };
    },
    onDisconnect(connectionId) {
      host.onDisconnect?.(connectionId);
      // A closed connection cancels everything it was waiting for: nothing will read the replies.
      fsManager.onDisconnect(connectionId);
      // A terminal is *not* closed here: ownership is by principal, so a panel survives a reload.
      // What goes is the byte subscription and the keyboard.
      shellManager.onDisconnect(connectionId);
    },
    handleBinary(frame, ctx) {
      // File content arrives here, not in `handle`: `fs.readFile` replies in binary frames and
      // `fs.writeFile` receives its bytes in them. Without this the commands parse, authorize and
      // then wait for a payload that never arrives - the routing, not the feature, being missing.
      fsManager.handleBinary(frame, ctx);
      host.handleBinary?.(frame, ctx);
    },
  };
}

function isVcsCommand(command: ClientCommandMsg): command is VcsCommand {
  return VCS_COMMAND_TYPES.has(command.type);
}

