import type { StoreApi } from "zustand/vanilla";
import type {
  CheckoutCreateRequest,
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
import type { SessionState } from "./store.js";
import {
  createCheckout as createRelayCheckout,
  createOrgProject as createRelayOrgProject,
  createOrgWorkspace as createRelayOrgWorkspace,
  deleteCheckout as deleteRelayCheckout,
  fetchOrgTree,
} from "../relay/org.js";

export interface Controller {
  connect(): Promise<void>;
  connectRelay(machineId: string): Promise<void>;
  connectRelayFanout(): Promise<void>;
  disconnect(): Promise<void>;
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
  browseRoots(machineId: string): Promise<{ home: string; roots: { name: string; path: string }[]; separator: string }>;
  browseDir(machineId: string, path: string): Promise<{ machineId: string; path: string; parent: string | null; entries: { name: string; path: string; isDir: boolean }[]; truncated?: boolean }>;
  addDaemonProject(machineId: string, path: string): Promise<{ projectId: string; path: string }>;
  createWorkspace(name: string): Promise<OrgWorkspaceNode>;
  createOrgProject(workspaceId: string, name: string): Promise<OrgProjectNode>;
  createCheckout(projectId: string, body: CheckoutCreateRequest): Promise<OrgCheckoutInfo>;
  deleteCheckout(checkoutId: string): Promise<void>;
}

export interface ControllerOptions { fsTimeoutMs?: number; fetchImpl?: typeof fetch; }

export function createController(store: StoreApi<SessionState>, engine: Engine, options: ControllerOptions = {}): Controller {
  const fsTimeoutMs = options.fsTimeoutMs ?? 10_000;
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
    }
  }

  function requestWorktrees(project: ProjectInfo) {
    if (project.vcs.capabilities.isolation !== "none") {
      engine.send({ type: "worktree.list", projectId: project.projectId });
    }
  }

  async function maybeMigrateLegacyOrg(): Promise<void> {
    const state = store.getState();
    const relayUser = state.relayUser;
    if (!relayUser || state.legacyMigratedAt || state.workspaces.length === 0 || (state.org?.workspaces.length ?? 0) > 0) return;

    try {
      for (const workspace of state.workspaces) {
        const relayWorkspace = await createRelayOrgWorkspace(relayUser, { name: workspace.name || "Workspace" }, fetchImpl);
        for (const ref of workspace.projectRefs) {
          const project = store.getState().projects.get(ref.projectId);
          if (!project) continue;
          const relayProject = await createRelayOrgProject(
            relayUser,
            relayWorkspace.workspaceId,
            { name: `${workspace.name || "Workspace"} ${project.name}` },
            fetchImpl,
          );
          await createRelayCheckout(
            relayUser,
            relayProject.projectId,
            { machineId: ref.machineId, path: project.path, daemonProjectId: project.projectId },
            fetchImpl,
          );
        }
      }
      store.getState().setLegacyWorkspaces([]);
      store.getState().setLegacyMigratedAt(Date.now());
      store.getState().setOrgTree(await fetchOrgTree(relayUser, fetchImpl));
    } catch (err) {
      console.warn("cadre legacy org migration failed", err);
    }
  }

  async function refreshOrgTree(options: { migrate?: boolean } = {}): Promise<void> {
    const relayUser = store.getState().relayUser;
    if (!relayUser) {
      store.getState().setOrgTree(undefined);
      return;
    }
    try {
      const tree = await fetchOrgTree(relayUser, fetchImpl);
      store.getState().setOrgTree(tree);
      if (options.migrate !== false) await maybeMigrateLegacyOrg();
    } catch {
      store.getState().setOrgTree(undefined);
    }
  }

  interface Pending<T> { resolve: (value: T) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }
  const pendingFs = new Map<string, Pending<any>>();
  const pendingAdd = new Map<string, Pending<any>>();
  let reqCounter = 0;
  const nextRequestId = () => `cli-${Date.now().toString(36)}-${(++reqCounter).toString(36)}`;

  function settleFs(requestId: string, payload: any) {
    const entry = pendingFs.get(requestId);
    if (!entry) return;
    pendingFs.delete(requestId);
    clearTimeout(entry.timer);
    if (payload && typeof payload.error === "string") entry.reject(new Error(payload.error));
    else entry.resolve(payload);
  }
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
      void refreshOrgTree({ migrate: false });
    }
    if (event.type === "fs.listDir.result" || event.type === "fs.roots.result") {
      settleFs(event.requestId, event);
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

  return {
    async connect() {
      const { daemonUrl, userId, name, setConnection } = store.getState();
      setConnection("connecting");
      try {
        await engine.connect(daemonUrl);
        setConnection("connected");
        store.getState().setTransportMode(engine.transportInfo());
        engine.send({ type: "client.hello", userId, name });
        engine.send({ type: "session.list" });
        engine.send({ type: "project.list" });
      } catch (err) {
        setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
    async connectRelay(machineId: string) {
      const { relayUser } = store.getState();
      if (!relayUser) throw new Error("no relay user configured");
      store.getState().setConnection("connecting");
      try {
        await engine.connectWith(new RelayTransportClient({
          relayUrl: relayUser.relayUrl,
          machineId,
          identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
          fetchImpl,
          peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
          relayOnly: relayUser.relayOnly,
        }));
        store.getState().setConnection("connected");
        store.getState().setTransportMode(engine.transportInfo());
        engine.send({ type: "client.hello", userId: relayUser.userId, name: relayUser.displayName });
        engine.send({ type: "session.list" });
        engine.send({ type: "project.list" });
        void refreshOrgTree();
      } catch (err) {
        store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
    async connectRelayFanout() {
      const { relayUser } = store.getState();
      if (!relayUser) throw new Error("no relay user configured");
      store.getState().setConnection("connecting");
      try {
        disposeFanoutReconciler();
        fanoutTransport = new MultiMachineTransport({
          relayUrl: relayUser.relayUrl,
          identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
          clientHello: { userId: relayUser.userId, name: relayUser.displayName },
          fetchImpl,
          peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
          relayOnly: relayUser.relayOnly,
        });
        await engine.connectWith(fanoutTransport);
        store.getState().setConnection("connected");
        store.getState().setTransportMode(engine.transportInfo());
        fanoutUnsubscribe = store.subscribe(() => reconcileFanout());
        reconcileFanout();
        void refreshOrgTree();
      } catch (err) {
        fanoutTransport = undefined;
        disposeFanoutReconciler();
        store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
    async disconnect() {
      disposeFanoutReconciler();
      fanoutTransport = undefined;
      await engine.disconnect();
      store.getState().setConnection("disconnected");
      store.getState().setTransportMode(undefined);
    },
    spawn(machineId, vendor, cwd) {
      selectOnNextCreate = true;
      engine.send({ type: "session.spawn", machineId, vendor, cwd, args: {} });
    },
    spawnTo(target, vendor, args, machineId) {
      selectOnNextCreate = true;
      engine.send({ type: "session.spawn", machineId: machineId ?? "gui", vendor, target, args });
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
    browseRoots(machineId) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => { pendingFs.delete(requestId); reject(new Error(`fs.roots timeout: ${machineId}`)); }, fsTimeoutMs);
        pendingFs.set(requestId, { resolve, reject, timer });
        engine.send({ type: "fs.roots", machineId, requestId });
      });
    },
    browseDir(machineId, path) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => { pendingFs.delete(requestId); reject(new Error(`fs.listDir timeout: ${path}`)); }, fsTimeoutMs);
        pendingFs.set(requestId, { resolve, reject, timer });
        engine.send({ type: "fs.listDir", machineId, path, requestId });
      });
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
      const relayUser = store.getState().relayUser;
      if (!relayUser) throw new Error("no relay user configured");
      const workspace = await createRelayOrgWorkspace(relayUser, { name }, fetchImpl);
      await refreshOrgTree({ migrate: false });
      return workspace;
    },
    async createOrgProject(workspaceId, name) {
      const relayUser = store.getState().relayUser;
      if (!relayUser) throw new Error("no relay user configured");
      const project = await createRelayOrgProject(relayUser, workspaceId, { name }, fetchImpl);
      await refreshOrgTree({ migrate: false });
      return project;
    },
    async createCheckout(projectId, body) {
      const relayUser = store.getState().relayUser;
      if (!relayUser) throw new Error("no relay user configured");
      const checkout = await createRelayCheckout(relayUser, projectId, body, fetchImpl);
      await refreshOrgTree({ migrate: false });
      return checkout;
    },
    async deleteCheckout(checkoutId) {
      const relayUser = store.getState().relayUser;
      if (!relayUser) throw new Error("no relay user configured");
      await deleteRelayCheckout(relayUser, checkoutId, fetchImpl);
      await refreshOrgTree({ migrate: false });
    },
  };
}
