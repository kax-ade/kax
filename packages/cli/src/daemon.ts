import { TransportServer, type SessionHost } from "@cadre/transport";
import { createSessionHost } from "./host.js";

export interface DaemonHandle {
  port: number;
  stop(): Promise<void>;
}

export async function startDaemon(options: { port?: number; host?: SessionHost } = {}): Promise<DaemonHandle> {
  const host = options.host ?? createSessionHost();
  const server = new TransportServer(host, { port: options.port ?? 7878 });
  await server.start();
  return { port: server.port, stop: () => server.stop() };
}
