import { createConnection } from "node:net";
import type { DaemonInfoResultMsg } from "@cadre/protocol";
import { TransportClient } from "@cadre/transport";

/**
 * The two cheap primitives the §7.2 probe and the §7.6 lock classification share: "is the port
 * accepting" (P1) and "does whatever answers speak CADRE" (P2, via `daemon.info`). The full
 * probe state machine — stopped / running / port-in-use, version skew — is the control library's
 * (B5); this module deliberately stops at the two questions the lock needs answered.
 */
export const TCP_PROBE_TIMEOUT_MS = 500;
export const INFO_PROBE_TIMEOUT_MS = 1_500;

/** P1: something is listening. Cheapest possible check, and the only one that is free of protocol. */
export function tcpAccepting(host: string, port: number, timeoutMs = TCP_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const settle = (accepting: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(accepting);
    };
    socket.setTimeout(timeoutMs, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

/**
 * P2: ask the daemon to identify itself. Answered before authentication by design (§12.3), so the
 * `token` is optional here too — it is passed when known so the connection is not dropped by a
 * daemon that requires one for anything further.
 */
export async function requestDaemonInfo(
  url: string,
  options: { token?: string; timeoutMs?: number } = {},
): Promise<DaemonInfoResultMsg | null> {
  const client = new TransportClient(url);
  let timer: NodeJS.Timeout | undefined;
  try {
    const answered = new Promise<DaemonInfoResultMsg | null>((resolve) => {
      timer = setTimeout(() => resolve(null), options.timeoutMs ?? INFO_PROBE_TIMEOUT_MS);
      client.onEvent((event) => {
        if (event.type === "daemon.info.result") resolve(event);
      });
    });
    await client.connect();
    client.send({
      type: "client.hello",
      userId: "cadre-probe",
      name: "cadre-probe",
      ...(options.token === undefined ? {} : { token: options.token }),
    });
    client.send({ type: "daemon.info" });
    return await answered;
  } catch {
    // Refused, not a WebSocket, or closed mid-handshake: all "does not speak CADRE".
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}
