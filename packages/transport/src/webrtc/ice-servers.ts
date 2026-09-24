import type { IceServer } from "@cadre/protocol";

// Pure, and deliberately free of `node-datachannel`: importing this must not load the native
// binding. That binding keeps its JS classes in process-global statics bound to whichever
// isolate loaded it first, so a test that loaded it only to exercise this conversion could own
// those statics and leave the real-peer test in another worker building data channels through
// a foreign (or already destroyed) isolate: exit 139 on CI (#766).

export type NdcIceServer =
  | string
  | { hostname: string; port: number; username?: string; password?: string; relayType?: "TurnUdp" | "TurnTcp" | "TurnTls" };

/** Convert protocol IceServer (RTCIceServer shape) to node-datachannel's config shape.
 *  TURN uses the object form: coturn usernames contain ":" (expiry:principal), which the
 *  "turn:user:pass@host" string form cannot carry unambiguously. */
export function toNdcIceServers(servers: IceServer[]): NdcIceServer[] {
  const out: NdcIceServer[] = [];
  for (const server of servers) {
    for (const url of server.urls) {
      const match = /^(stun|stuns|turn|turns):([^:?/]+)(?::(\d+))?(\?transport=(udp|tcp))?$/.exec(url);
      if (!match) continue;
      const [, scheme, hostname, port, , transport] = match;
      if (scheme === "stun" || scheme === "stuns") {
        out.push(`stun:${hostname}:${port ?? "3478"}`);
        continue;
      }
      if (!server.username || !server.credential) continue; // TURN without creds is unusable
      out.push({
        hostname: hostname!,
        port: Number(port ?? (scheme === "turns" ? "5349" : "3478")),
        username: server.username,
        password: server.credential,
        relayType: scheme === "turns" ? "TurnTls" : transport === "tcp" ? "TurnTcp" : "TurnUdp",
      });
    }
  }
  return out;
}
