import nodeDataChannel from "node-datachannel";
import type { IceServer } from "@cadre/protocol";
import type { PeerFactory, PeerOptions, RtcDataPeer } from "./types.js";

type NdcIceServer =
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

/** node-datachannel-backed peer. Fresh PeerConnection per peer (single-use - never
 *  re-offer onto a spent one); pc/dc references are held by the returned closure so V8
 *  can't GC them mid-gathering (both are P2P-spike lessons). */
export const createNodePeer: PeerFactory = (opts: PeerOptions): RtcDataPeer => {
  const pc = new nodeDataChannel.PeerConnection(`cadre-${opts.role}`, {
    iceServers: toNdcIceServers(opts.iceServers) as never,
    ...(opts.relayOnly ? { iceTransportPolicy: "relay" as const } : {}),
  });
  let channel: ReturnType<typeof pc.createDataChannel> | undefined;
  let opened = false;
  let descCb: ((sdp: string, type: "offer" | "answer") => void) | undefined;
  let candCb: ((candidate: string, sdpMid?: string) => void) | undefined;
  let openCb: (() => void) | undefined;
  let closeCb: (() => void) | undefined;
  let msgCb: ((data: string) => void) | undefined;
  let stateCb: ((state: string) => void) | undefined;

  const fireOpen = () => {
    if (opened) return;
    opened = true;
    openCb?.();
  };
  const wireChannel = (dc: NonNullable<typeof channel>) => {
    channel = dc;
    dc.onOpen(() => fireOpen());
    dc.onClosed(() => closeCb?.());
    dc.onMessage((msg) => msgCb?.(String(msg)));
    // Received channels (answerer) may already be open when onDataChannel fires.
    if (dc.isOpen()) queueMicrotask(fireOpen);
  };

  pc.onLocalDescription((sdp, type) => descCb?.(sdp, type as "offer" | "answer"));
  pc.onLocalCandidate((candidate, mid) => candCb?.(candidate, mid));
  pc.onStateChange((state) => stateCb?.(String(state)));
  pc.onDataChannel((dc) => wireChannel(dc));

  return {
    async start() {
      if (opts.role === "offerer") wireChannel(pc.createDataChannel("cadre"));
    },
    async acceptRemoteDescription(sdp, type) {
      pc.setRemoteDescription(sdp, type as never);
    },
    addRemoteCandidate(candidate, sdpMid) {
      pc.addRemoteCandidate(candidate, sdpMid ?? "0");
    },
    onLocalDescription(cb) { descCb = cb; },
    onLocalCandidate(cb) { candCb = cb; },
    onChannelOpen(cb) { openCb = cb; },
    onChannelClose(cb) { closeCb = cb; },
    onMessage(cb) { msgCb = cb; },
    onStateChange(cb) { stateCb = cb; },
    selectedCandidatePair() {
      const anyPc = pc as unknown as { getSelectedCandidatePair?: () => { local?: unknown; remote?: unknown } | null };
      const pair = anyPc.getSelectedCandidatePair?.();
      if (!pair?.local || !pair.remote) return undefined;
      const text = (c: unknown) =>
        typeof c === "string" ? c : ((c as { candidate?: string }).candidate ?? JSON.stringify(c));
      return { local: text(pair.local), remote: text(pair.remote) };
    },
    send(data) {
      if (!channel) throw new Error("data channel not open");
      channel.sendMessage(data);
    },
    close() {
      try { channel?.close(); } catch { /* already closed */ }
      try { pc.close(); } catch { /* already closed */ }
    },
  };
};
