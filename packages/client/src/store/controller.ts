import type { StoreApi } from "zustand/vanilla";
import type {
  CheckoutCreateRequest,
  MachineInfo,
  OrgCheckoutInfo,
  OrgEvent,
  OrgProjectNode,
  OrgWorkspaceNode,
  ProjectInfo,
  Role,
  SpawnTargetMsg,
  Vendor,
} from "@cadre/protocol";
import { MultiMachineTransport, RelayTransportClient, createBrowserPeer } from "@cadre/transport/client";
import type { Engine } from "../engine/engine.js";
import { createDaemonFsClient, type DaemonFsClient } from "../fs/daemonClient.js";
import type { SessionState } from "./store.js";
import { selectActiveRelayAccount, type ActiveScope } from "./context.js";
import {
  createCheckout as createRelayCheckout,
  createOrgProject as createRelayOrgProject,
  createOrgWorkspace as createRelayOrgWorkspace,
  consumeWorkspaceInvite,
  deleteCheckout as deleteRelayCheckout,
  fetchOrgTree,
} from "../relay/org.js";

export interface Controller {
  connect(): Promise<void>;
  connectRelay(machineId: string): Promise<void>;
  connectRelayFanout(): Promise<void>;
  disconnect(): Promise<void>;
  switchContext(scope: ActiveScope): Promise<void>;
  disconnectContext(contextId: string): Promise<void>;
  spawn(machineId: string, vendor: Vendor, cwd: string): void;
  spawnTo(target: SpawnTargetMsg, vendor: Vendor, args: Record<string, unknown>, machineId?: string): void;
  openSession(sessionId: string): void;
  renameSession(sessionId: string, name: string): void;
  attach(sessionId: string): void;
  detach(sessionId: string): void;
  sendInput(sessionId: string, text: string): void;
  decide(sessionId: string, requestId: string, decision: "allow" | "deny"): void;
  takeover(sessionId: string): void;
  grantRole(sessionId: string, userId: string, role: Role): void;
  acquireTurn(sessionId: string): void;
  releaseTurn(sessionId: string): void;
  addProject(machineId: string, path: string): void;
  removeProject(projectId: string): void;
  reconnectProject(projectId: string): void;
  listProjects(): void;
  listWorktrees(projectId: string): void;
  createWorktree(projectId: string, ref: string, base?: string): void;
  removeWorktree(worktreeId: string, deleteRef?: boolean): void;
  mergeWorktree(worktreeId: string, into?: string): void;
  openReview(worktreeId: string): void;
  browseRoots(machineId: string, opts?: { signal?: AbortSignal }): Promise<{ home: string; roots: { name: string; path: string }[]; separator: string; scoped?: boolean }>;
  browseDir(machineId: string, path: string, opts?: { signal?: AbortSignal }): Promise<{ machineId: string; path: string; parent: string | null; entries: { name: string; path: string; isDir: boolean }[]; truncated?: boolean }>;
  addDaemonProject(machineId: string, path: string): Promise<{ projectId: string; path: string }>;
  createWorkspace(name: string): Promise<OrgWorkspaceNode>;
  joinWorkspace(code: string): Promise<void>;
  createOrgProject(workspaceId: string, name: string): Promise<OrgProjectNode>;
  createCheckout(projectId: string, body: CheckoutCreateRequest): Promise<OrgCheckoutInfo>;
  deleteCheckout(checkoutId: string): Promise<void>;
  /**
   * Release what this controller owns: the filesystem correlator it created, and with it that
   * correlator's subscription to the engine.
   *
   * Optional because a hand-written `Controller` in a test is not obliged to have anything to
   * release. Call it before building a second controller on the same engine - two live correlators
   * on one wire both see every event, and only their ids keep them apart.
   */
  dispose?(): void;
}

export interface ControllerOptions {
  fsTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * The filesystem correlator. Defaults to one built on this controller's engine - the *same*
   * implementation the Explorer uses, which is the drift D1 set out to remove: the picker used to
   * browse over the protocol while the file tree browsed over Tauri.
   */
  fsClient?: DaemonFsClient;
}

/**
 * The one machine a local context has (§4.2.1). `machineId: "local"` is the daemon's own
 * default, so projects and sessions already carry it and no migration is needed. Written only
 * while the single direct connection is live, so `online` is always true; "the daemon is down"
 * is a connection state, rendered by `DaemonUnavailable`, not an offline machine row.
 * `lastSeenAt: ""` keeps scenarios and screenshots deterministic.
 */
export const LOCAL_MACHINE: MachineInfo = {
  machineId: "local",
  name: "This machine",
  online: true,
  lastSeenAt: "",
  capabilities: [],
};

/** The only string `TransportClient.connect()` ever rejects with; carries no diagnostic value. */
const EMPTY_TRANSPORT_ERROR = "websocket connection error";

export function createController(store: StoreApi<SessionState>, engine: Engine, options: ControllerOptions = {}): Controller {
  const fsTimeoutMs = options.fsTimeoutMs ?? 10_000;
  // `idPrefix` is a *label*; the client appends its own random component, so two controllers on one
  // engine cannot mint the same correlation id. A supplied client belongs to its supplier and is
  // not disposed here.
  const ownedFsClient = options.fsClient ? undefined : createDaemonFsClient(engine, { timeoutMs: fsTimeoutMs, idPrefix: "cli-fs" });
  const fsClient = options.fsClient ?? ownedFsClient!;
  const fetchImpl = options.fetchImpl ?? fetch;
  let msgCounter = 0;
  let selectOnNextCreate = false;
  let fanoutTransport: MultiMachineTransport | undefined;
  let fanoutUnsubscribe: (() => void) | undefined;
  const pendingFanoutAdds = new Set<string>();

  function openSession(sessionId: string) {
    store.getState().setActiveSession(sessionId);
    engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
  }

  function disposeFanoutReconciler() {
    fanoutUnsubscribe?.();
    fanoutUnsubscribe = undefined;
    pendingFanoutAdds.clear();
  }

  function reconcileFanout() {
    const transport = fanoutTransport;
    if (!transport) return;
    const state = store.getState();
    const connected = new Set(transport.connectedMachines());
    for (const machine of state.machines.values()) {
      if (!machine.online || connected.has(machine.machineId) || pendingFanoutAdds.has(machine.machineId)) continue;
      pendingFanoutAdds.add(machine.machineId);
      void transport.addMachine(machine.machineId).finally(() => pendingFanoutAdds.delete(machine.machineId));
    }
    for (const machineId of connected) {
      const machine = state.machines.get(machineId);
      if (machine?.online) continue;
      pendingFanoutAdds.delete(machineId);
      transport.removeMachine(machineId);
      store.getState().removeMachineSessions(machineId);
      store.getState().removeMachineProjects(machineId);
    }
  }

  function requestWorktrees(project: ProjectInfo) {
    if (project.vcs.capabilities.isolation !== "none") {
      engine.send({ type: "worktree.list", projectId: project.projectId });
    }
  }

  async function refreshOrgTree(): Promise<void> {
    const account = selectActiveRelayAccount(store.getState());
    if (!account) {
      store.getState().setOrgTree(undefined);
      return;
    }
    // Addressed to the account that asked, not to whatever is in front when the fetch lands.
    // `setOrgTree` defaults to the *current* active context, so a context switch during the
    // request filed a relay's workspaces under the local context - where the org sidebar would
    // then render for a daemon that has no org at all, and nothing would correct it.
    try {
      const tree = await fetchOrgTree(account, fetchImpl);
      store.getState().setOrgTree(tree, account.relayUrl);
    } catch {
      store.getState().setOrgTree(undefined, account.relayUrl);
    }
  }

  function requireActiveRelayAccount() {
    const account = selectActiveRelayAccount(store.getState());
    if (!account) throw new Error("no active relay context");
    store.getState().ensureContextForAccount(account);
    return account;
  }

  interface Pending<T> { resolve: (value: T) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }
  const pendingAdd = new Map<string, Pending<any>>();
  let reqCounter = 0;
  const nextRequestId = () => `cli-${Date.now().toString(36)}-${(++reqCounter).toString(36)}`;

  function settleAdd(requestId: string, payload: any) {
    const entry = pendingAdd.get(requestId);
    if (!entry) return;
    pendingAdd.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(payload);
  }

  engine.onEvent((event) => {
    const maybeOrgEvent = event as typeof event | OrgEvent;
    store.getState().applyEvent(event);
    store.getState().setTransportMode(engine.transportInfo());
    if (maybeOrgEvent.type === "org") {
      store.getState().applyOrgEvent(maybeOrgEvent);
      void refreshOrgTree();
    }
    if (event.type === "project.lifecycle" && event.change === "added" && event.requestId) {
      settleAdd(event.requestId, event.project);
    }
    if (event.type === "project.list.result") {
      for (const p of event.projects) requestWorktrees(p);
    }
    if (event.type === "project.lifecycle" && event.change === "added") {
      requestWorktrees(event.project);
    }
    if (event.type === "session.lifecycle" && event.change === "created" && selectOnNextCreate) {
      selectOnNextCreate = false;
      openSession(event.sessionId);
    }
  });

  /**
   * Connection attempts are not cancellable — `engine.connect` owns the socket and settles on its
   * own schedule — so each attempt instead claims a generation and writes state only while it is
   * still the newest. Without this, a slow attempt that is superseded (boot dialling the local
   * daemon while the user switches to a relay, a Retry pressed twice) reports its own outcome over
   * the winner's: a connected relay flips to `error` when the abandoned local socket finally
   * rejects. Bumped by every connect path and by `disconnectEngine`, so a disconnect also orphans
   * whatever is in flight.
   */
  let connectGeneration = 0;
  function beginConnectAttempt(): () => boolean {
    const mine = ++connectGeneration;
    return () => mine === connectGeneration;
  }

  async function connectLocal(): Promise<void> {
    const isCurrent = beginConnectAttempt();
    const { daemonUrl, userId, name, setConnection } = store.getState();
    setConnection("connecting");
    try {
      await engine.connect(daemonUrl);
      if (!isCurrent()) return;
      setConnection("connected");
      store.getState().setMachines([LOCAL_MACHINE], "local");
      store.getState().setTransportMode(engine.transportInfo());
      engine.send({ type: "client.hello", userId, name });
      engine.send({ type: "session.list" });
      engine.send({ type: "project.list" });
    } catch (err) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : String(err);
      // Suppress the transport's one content-free rejection string so DaemonUnavailable can
      // split cleanly into "nothing is listening" (no reason) vs. a real, stated reason.
      setConnection("error", message === EMPTY_TRANSPORT_ERROR ? undefined : message);
      store.getState().setMachines([], "local");
    }
  }

  async function connectRelayMachine(machineId: string): Promise<void> {
    const account = requireActiveRelayAccount();
    const isCurrent = beginConnectAttempt();
    store.getState().setConnection("connecting");
    try {
      await engine.connectWith(new RelayTransportClient({
        relayUrl: account.relayUrl,
        machineId,
        identity: { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey },
        fetchImpl,
        peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        relayOnly: account.relayOnly,
      }));
      if (!isCurrent()) return;
      store.getState().setConnection("connected");
      store.getState().setTransportMode(engine.transportInfo());
      engine.send({ type: "client.hello", userId: account.userId, name: account.displayName });
      engine.send({ type: "session.list" });
      engine.send({ type: "project.list" });
      void refreshOrgTree();
    } catch (err) {
      if (!isCurrent()) return;
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function connectRelayFanoutActive(): Promise<void> {
    const account = requireActiveRelayAccount();
    const isCurrent = beginConnectAttempt();
    store.getState().setConnection("connecting");
    try {
      disposeFanoutReconciler();
      fanoutTransport = new MultiMachineTransport({
        relayUrl: account.relayUrl,
        identity: { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey },
        clientHello: { userId: account.userId, name: account.displayName },
        fetchImpl,
        peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        relayOnly: account.relayOnly,
      });
      await engine.connectWith(fanoutTransport);
      if (!isCurrent()) return;
      store.getState().setConnection("connected");
      store.getState().setTransportMode(engine.transportInfo());
      fanoutUnsubscribe = store.subscribe(() => reconcileFanout());
      reconcileFanout();
      void refreshOrgTree();
    } catch (err) {
      if (!isCurrent()) return;
      fanoutTransport = undefined;
      disposeFanoutReconciler();
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function disconnectEngine(): Promise<void> {
    beginConnectAttempt(); // orphan any attempt still in flight
    disposeFanoutReconciler();
    fanoutTransport = undefined;
    const wasLocal = store.getState().contexts.get(store.getState().active.contextId)?.kind === "local";
    await engine.disconnect();
    store.getState().setConnection("disconnected");
    store.getState().setTransportMode(undefined);
    if (wasLocal) store.getState().setMachines([], "local");
  }

  async function switchContext(scope: ActiveScope): Promise<void> {
    await disconnectEngine();
    store.getState().setActiveScope(scope);
    const account = store.getState().relayAccounts.find((candidate) => candidate.relayUrl === scope.contextId);
    if (account) store.getState().ensureContextForAccount(account);
    const context = store.getState().contexts.get(scope.contextId);
    if (context?.kind === "relay") await connectRelayFanoutActive();
    else await connectLocal();
  }

  return {
    connect: connectLocal,
    connectRelay: connectRelayMachine,
    connectRelayFanout: connectRelayFanoutActive,
    disconnect: disconnectEngine,
    switchContext,
    async disconnectContext(contextId) {
      if (store.getState().active.contextId === contextId) {
        await switchContext({ contextId: "local" });
      }
      store.getState().removeContext(contextId);
    },
    spawn(machineId, vendor, cwd) {
      selectOnNextCreate = true;
      engine.send({ type: "session.spawn", machineId, vendor, cwd, args: {} });
    },
    spawnTo(target, vendor, args, machineId) {
      selectOnNextCreate = true;
      // "local" (not "gui"): the daemon echoes command.machineId into the session summary, and
      // only "local" matches the synthesized local machine, so the session groups correctly.
      engine.send({ type: "session.spawn", machineId: machineId ?? "local", vendor, target, args });
    },
    openSession,
    renameSession(sessionId, name) {
      engine.send({ type: "session.rename", sessionId, name });
    },
    attach(sessionId) {
      engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
    },
    detach(sessionId) {
      engine.send({ type: "session.detach", sessionId });
    },
    sendInput(sessionId, text) {
      const { userId } = store.getState();
      engine.send({ type: "session.input", sessionId, userId, text, clientMsgId: `${userId}-${++msgCounter}` });
    },
    decide(sessionId, requestId, decision) {
      const { userId } = store.getState();
      engine.send({ type: "permission.decision", sessionId, requestId, userId, decision, scope: "once" });
    },
    takeover(sessionId) {
      const { userId } = store.getState();
      // Best-effort follow: selects/attaches the next app-managed session created
      // (shared with spawn). Not correlated to this exact takeover - see plan out-of-scope.
      selectOnNextCreate = true;
      engine.send({ type: "session.takeover", sessionId, userId, clientMsgId: `${userId}-${++msgCounter}` });
    },
    grantRole(sessionId, userId, role) {
      engine.send({ type: "role.grant", sessionId, userId, role });
    },
    acquireTurn(sessionId) {
      engine.send({ type: "turn.acquire", sessionId });
    },
    releaseTurn(sessionId) {
      engine.send({ type: "turn.release", sessionId });
    },
    addProject(machineId, path) {
      engine.send({ type: "project.add", machineId, path });
    },
    removeProject(projectId) {
      engine.send({ type: "project.remove", projectId });
    },
    reconnectProject(projectId) {
      engine.send({ type: "project.reconnect", projectId });
    },
    listProjects() {
      engine.send({ type: "project.list" });
    },
    listWorktrees(projectId) {
      engine.send({ type: "worktree.list", projectId });
    },
    createWorktree(projectId, ref, base) {
      engine.send(base ? { type: "worktree.create", projectId, ref, base } : { type: "worktree.create", projectId, ref });
    },
    removeWorktree(worktreeId, deleteRef) {
      engine.send(deleteRef !== undefined ? { type: "worktree.remove", worktreeId, deleteRef } : { type: "worktree.remove", worktreeId });
    },
    mergeWorktree(worktreeId, into) {
      engine.send(into ? { type: "worktree.merge", worktreeId, into } : { type: "worktree.merge", worktreeId });
    },
    openReview(worktreeId) {
      engine.send({ type: "worktree.openReview", worktreeId });
    },
    browseRoots(machineId, opts = {}) {
      return fsClient.roots(machineId, opts);
    },
    browseDir(machineId, path, opts = {}) {
      // `stat: false`: a directory picker shows names, and asking the daemon to stat every entry of
      // a directory nobody will read is the N+1 in reverse - paid for nothing.
      return fsClient.listDir(machineId, path, { ...opts, stat: false });
    },
    addDaemonProject(machineId, path) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => { pendingAdd.delete(requestId); reject(new Error(`project.add timeout: ${path}`)); }, fsTimeoutMs);
        pendingAdd.set(requestId, { resolve: (project) => resolve({ projectId: project.projectId, path: project.path }), reject, timer });
        engine.send({ type: "project.add", machineId, path, requestId });
      });
    },
    async createWorkspace(name) {
      const account = requireActiveRelayAccount();
      const workspace = await createRelayOrgWorkspace(account, { name }, fetchImpl);
      await refreshOrgTree();
      return workspace;
    },
    async joinWorkspace(code) {
      const account = requireActiveRelayAccount();
      await consumeWorkspaceInvite(account, code, fetchImpl);
      await refreshOrgTree();
    },
    async createOrgProject(workspaceId, name) {
      const account = requireActiveRelayAccount();
      const project = await createRelayOrgProject(account, workspaceId, { name }, fetchImpl);
      await refreshOrgTree();
      return project;
    },
    async createCheckout(projectId, body) {
      const account = requireActiveRelayAccount();
      const checkout = await createRelayCheckout(account, projectId, body, fetchImpl);
      await refreshOrgTree();
      return checkout;
    },
    async deleteCheckout(checkoutId) {
      const account = requireActiveRelayAccount();
      await deleteRelayCheckout(account, checkoutId, fetchImpl);
      await refreshOrgTree();
    },
    dispose() {
      disposeFanoutReconciler();
      ownedFsClient?.dispose();
    },
  };
}
