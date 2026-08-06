import { relayAuthenticate, TransportServer, type PeerFactory, type SessionHost } from "@cadre/transport";
import type { Vendor } from "@cadre/protocol";
import { createSessionHostHandle, locateTranscriptById } from "./host.js";
import type { ClientCommandMsg } from "@cadre/protocol";
import {
  ArchiveClient,
  RelayForwarder,
  SessionKeyStore,
  type AdapterRegistry,
  type FsManager,
  type MirrorDiscovery,
  type ProjectManager,
  type SessionManager,
  type SessionManagerArchiveDeps,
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
  stop(): Promise<void>;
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

const FS_COMMAND_TYPES = new Set<string>(["fs.listDir", "fs.roots"]);

export async function startDaemon(
  options: {
    port?: number;
    host?: SessionHost;
    mirror?: boolean;
    relay?: boolean;
    stateDir?: string;
    worktreeRoot?: string;
    adapterRegistry?: AdapterRegistry;
  } = {},
): Promise<DaemonHandle> {
  let discovery: MirrorDiscovery | undefined;
  let manager: SessionManager | undefined;
  let projectManager: ProjectManager | undefined;
  let fsManager: FsManager | undefined;
  const forwarders: RelayForwarder[] = [];
  let host: SessionHost;
  let availableVendors: () => Vendor[] = () => [];
  const configDir = defaultConfigDir();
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
    availableVendors = handle.availableVendors;
    projectManager = handle.projectManager;
    fsManager = handle.fsManager;
  }
  const composite = projectManager && fsManager ? compositeHost(host, projectManager, fsManager) : host;
  const server = new TransportServer(composite, { port: options.port ?? 7878 });
  await server.start();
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
        capabilities: availableVendors,
        onEvent: (cb) => composite.onEvent(cb),
        handle: (command, ctx) => composite.handle(command, ctx),
        listLocalPresence: () => relayManager.listLocalPresence(),
        emitExternalPresence: (msg) => relayManager.emitExternalPresence(msg),
        setDefaultRole: (userId, role) => relayManager.setDefaultRole(userId, role),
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
    stop: async () => {
      for (const forwarder of forwarders) forwarder.stop();
      await discovery?.stop();
      await projectManager?.stopAll();
      await manager?.stopAll();
      await server.stop();
    },
  };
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

function compositeHost(host: SessionHost, projectManager: ProjectManager, fsManager: FsManager): SessionHost {
  return {
    handle(command, ctx) {
      if (isVcsCommand(command)) { void projectManager.handle(command, ctx); return; }
      if (isFsCommand(command)) { void fsManager.handle(command, ctx); return; }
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
    },
  };
}

function isVcsCommand(command: ClientCommandMsg): command is VcsCommand {
  return VCS_COMMAND_TYPES.has(command.type);
}

function isFsCommand(command: ClientCommandMsg): command is Extract<ClientCommandMsg, { type: "fs.listDir" | "fs.roots" }> {
  return FS_COMMAND_TYPES.has(command.type);
}
