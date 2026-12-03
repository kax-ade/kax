import type { IceServer, SignalBody, SignalMessage } from "@cadre/protocol";
import type { PeerFactory, PeerRole, RtcDataPeer, SignalingChannel } from "./types.js";

export type ActiveDataPath = "direct" | "relay-turn" | "relay-socket";

export interface WebRTCDataPathOptions {
  role: PeerRole;
  machineId: string;
  /** Per-connection id chosen by the offerer; both ends filter signals by it. */
  peerId: string;
  iceServers: IceServer[];
  relayOnly?: boolean;
  peerFactory: PeerFactory;
  signaling: SignalingChannel;
  /** Answerer only: the relay-verified offerer. Stamped onto outbound signals
   *  (targetUserId) and bound to every frame received on this channel. */
  userId?: string;
}

const MAX_QUEUE = 256;

/** Drives one offer/answer/ICE exchange and exposes the resulting data channel.
 *  Single-use: a failed/closed path is replaced, never restarted (node-datachannel rule). */
export class WebRTCDataPath {
  private peer?: RtcDataPeer;
  private open = false;
  private closed = false;
  private remoteDescribed = false;
  private remoteDescriptionPending = false;
  private readonly pendingCandidates: { candidate: string; sdpMid?: string }[] = [];
  private readonly queue: string[] = [];
  private readonly frameHandlers = new Set<(data: string) => void>();
  private readonly stateHandlers = new Set<(state: string) => void>();
  private unsubscribeSignals?: () => void;

  constructor(private readonly options: WebRTCDataPathOptions) {}

  get peerId(): string { return this.options.peerId; }
  get userId(): string | undefined { return this.options.userId; }
  get isOpen(): boolean { return this.open; }

  async start(): Promise<void> {
    if (this.closed || this.unsubscribeSignals) return;
    this.unsubscribeSignals = this.options.signaling.onSignal((msg) => {
      void this.handleSignal(msg).catch(() => this.emitState("failed"));
    });
    if (this.options.role === "offerer") {
      try {
        await this.createPeer().start();
      } catch (error) {
        try { this.close(); } catch { /* Preserve the startup error. */ }
        throw error;
      }
    }
    // answerer: the peer is created when the offer arrives
  }

  /** Queue until the channel opens; the owner falls back to the socket floor when !isOpen. */
  send(data: string): void {
    if (this.closed) return;
    const peer = this.peer;
    if (this.open && peer) { peer.send(data); return; }
    if (this.queue.length < MAX_QUEUE) this.queue.push(data);
  }

  onFrame(cb: (data: string) => void): () => void {
    this.frameHandlers.add(cb);
    return () => this.frameHandlers.delete(cb);
  }

  onStateChange(cb: (state: string) => void): () => void {
    this.stateHandlers.add(cb);
    return () => this.stateHandlers.delete(cb);
  }

  selectedCandidatePair(): { local: string; remote: string } | undefined {
    return this.peer?.selectedCandidatePair();
  }

  /** 4c telemetry: where session frames currently flow (overview section 2 preference order).
   *  "direct" = P2P (host/srflx pair), "relay-turn" = WebRTC via a TURN relay candidate,
   *  "relay-socket" = channel not open, owner is on the socket.io floor. */
  activePath(): ActiveDataPath {
    if (!this.open) return "relay-socket";
    const pair = this.selectedCandidatePair();
    if (!pair) return "direct"; // open but backend can't report a pair
    return / typ relay/.test(pair.local) || / typ relay/.test(pair.remote) ? "relay-turn" : "direct";
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    const unsubscribeSignals = this.unsubscribeSignals;
    this.unsubscribeSignals = undefined;
    this.queue.length = 0;
    this.pendingCandidates.length = 0;
    this.frameHandlers.clear();
    this.stateHandlers.clear();
    const peer = this.peer;
    this.peer = undefined;
    try {
      unsubscribeSignals?.();
    } finally {
      peer?.close();
    }
  }

  private createPeer(): RtcDataPeer {
    const peer = this.options.peerFactory({
      role: this.options.role,
      iceServers: this.options.iceServers,
      relayOnly: this.options.relayOnly,
    });
    this.peer = peer;
    peer.onLocalDescription((sdp, type) => this.emitSignal({ kind: type, sdp }));
    peer.onLocalCandidate((candidate, sdpMid) => this.emitSignal({ kind: "ice", candidate, sdpMid }));
    peer.onChannelOpen(() => {
      if (this.open || this.closed) return;
      this.open = true;
      for (const data of this.queue.splice(0)) peer.send(data);
      this.emitState("open");
    });
    peer.onChannelClose(() => {
      if (!this.open) return;
      this.open = false;
      this.emitState("closed");
    });
    peer.onMessage((data) => {
      if (this.closed) return;
      for (const cb of this.frameHandlers) cb(data);
    });
    peer.onStateChange((state) => this.emitState(state));
    return peer;
  }

  private emitSignal(body: SignalBody): void {
    if (this.closed) return;
    const { machineId, peerId, role, userId, relayOnly } = this.options;
    this.options.signaling.sendSignal({
      type: "relay.signal", machineId, peerId,
      ...(role === "answerer" && userId ? { targetUserId: userId } : {}),
      ...(relayOnly ? { relayOnly: true } : {}),
      body,
    });
  }

  private emitState(state: string): void {
    if (this.closed) return;
    for (const cb of this.stateHandlers) cb(state);
  }

  private async handleSignal(msg: SignalMessage): Promise<void> {
    if (this.closed) return;
    if (msg.machineId !== this.options.machineId || msg.peerId !== this.options.peerId) return;
    if (this.options.role === "answerer" && msg.senderUserId !== this.options.userId) return;
    const body = msg.body;
    if (body.kind === "offer") {
      if (this.options.role !== "answerer" || this.peer) return; // single-use: a re-offer means a new path
      const peer = this.createPeer();
      await peer.start();
      if (this.closed) return;
      await peer.acceptRemoteDescription(body.sdp, "offer");
      if (this.closed) return;
      this.remoteDescribed = true;
      this.flushCandidates();
      return;
    }
    if (body.kind === "answer") {
      if (this.options.role !== "offerer" || !this.peer || this.remoteDescribed || this.remoteDescriptionPending) return;
      this.remoteDescriptionPending = true;
      try {
        await this.peer.acceptRemoteDescription(body.sdp, "answer");
        if (this.closed) return;
        this.remoteDescribed = true;
        this.flushCandidates();
      } finally {
        this.remoteDescriptionPending = false;
      }
      return;
    }
    if (body.candidate === "") return; // end-of-candidates: nothing to apply
    if (!this.peer || !this.remoteDescribed || this.remoteDescriptionPending) {
      if (this.pendingCandidates.length < MAX_QUEUE) {
        this.pendingCandidates.push({ candidate: body.candidate, sdpMid: body.sdpMid });
      }
      return;
    }
    this.peer.addRemoteCandidate(body.candidate, body.sdpMid);
  }

  private flushCandidates(): void {
    const peer = this.peer;
    if (!peer) return;
    for (const { candidate, sdpMid } of this.pendingCandidates.splice(0)) {
      peer.addRemoteCandidate(candidate, sdpMid);
    }
  }
}
