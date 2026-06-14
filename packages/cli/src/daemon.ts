import { TransportServer, type PeerFactory, type SessionHost } from "@cadre/transport";
import type { Vendor } from "@cadre/protocol";
import { createSessionHostHandle } from "./host.js";
import { RelayForwarder, type MirrorDiscovery, type SessionManager } from "cadred";
import { defaultConfigDir, readRelayConfig } from "./pair.js";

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
  forwarder?: RelayForwarder;
  stop(): Promise<void>;
}

export async function startDaemon(
  options: { port?: number; host?: SessionHost; mirror?: boolean; relay?: boolean } = {},
): Promise<DaemonHandle> {
  let discovery: MirrorDiscovery | undefined;
  let manager: SessionManager | undefined;
  let forwarder: RelayForwarder | undefined;
  let host: SessionHost;
  let availableVendors: () => Vendor[] = () => [];
  if (options.host) {
    host = options.host;
  } else {
    const handle = createSessionHostHandle({ mirror: options.mirror });
    host = handle.manager;
    manager = handle.manager;
    discovery = handle.discovery;
    availableVendors = handle.availableVendors;
  }
  const server = new TransportServer(host, { port: options.port ?? 7878 });
  await server.start();
  try {
    await discovery?.start();
  } catch (err) {
    await server.stop();
    throw err;
  }
  const config = options.relay && manager ? readRelayConfig(defaultConfigDir()) : null;
  if (config && manager) {
    const relayManager = manager;
    forwarder = new RelayForwarder({
      relayUrl: config.relayUrl,
      machineId: config.machineId,
      publicKey: config.publicKey,
      secretKey: config.secretKey,
      listSessions: () => relayManager.listSessionSummaries(),
      capabilities: availableVendors,
      onEvent: (cb) => relayManager.onEvent(cb),
      handle: (command, ctx) => relayManager.handle(command, ctx),
      listLocalPresence: () => relayManager.listLocalPresence(),
      emitExternalPresence: (msg) => relayManager.emitExternalPresence(msg),
      setDefaultRole: (userId, role) => relayManager.setDefaultRole(userId, role),
      peerFactory: await loadNodePeerFactory(),
      relayOnly: ["1", "true"].includes(process.env.CADRE_RELAY_ONLY ?? ""),
    });
    forwarder.start().catch((err) => {
      console.error(`[cadred] relay forwarder failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  return {
    port: server.port,
    forwarder,
    stop: async () => {
      forwarder?.stop();
      await discovery?.stop();
      await manager?.stopAll();
      await server.stop();
    },
  };
}
