import { TransportServer, type SessionHost } from "@cadre/transport";
import { createSessionHostHandle } from "./host.js";
import type { MirrorDiscovery, SessionManager } from "cadred";

export interface DaemonHandle {
  port: number;
  stop(): Promise<void>;
}

export async function startDaemon(
  options: { port?: number; host?: SessionHost; mirror?: boolean } = {},
): Promise<DaemonHandle> {
  let discovery: MirrorDiscovery | undefined;
  let manager: SessionManager | undefined;
  let host: SessionHost;
  if (options.host) {
    host = options.host;
  } else {
    const handle = createSessionHostHandle({ mirror: options.mirror });
    host = handle.manager;
    manager = handle.manager;
    discovery = handle.discovery;
  }
  const server = new TransportServer(host, { port: options.port ?? 7878 });
  await server.start();
  try {
    await discovery?.start();
  } catch (err) {
    await server.stop();
    throw err;
  }
  return {
    port: server.port,
    stop: async () => {
      await discovery?.stop();
      await manager?.stopAll();
      await server.stop();
    },
  };
}
