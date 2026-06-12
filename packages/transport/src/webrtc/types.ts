import type { IceServer, SignalMessage } from "@cadre/protocol";

export type PeerRole = "offerer" | "answerer";

/** Minimal peer surface both backends (node-datachannel / RTCPeerConnection) satisfy. */
export interface RtcDataPeer {
  /** Offerer: create the data channel (triggers offer generation). Answerer: no-op. */
  start(): Promise<void>;
  acceptRemoteDescription(sdp: string, type: "offer" | "answer"): Promise<void>;
  addRemoteCandidate(candidate: string, sdpMid?: string): void;
  onLocalDescription(cb: (sdp: string, type: "offer" | "answer") => void): void;
  onLocalCandidate(cb: (candidate: string, sdpMid?: string) => void): void;
  onChannelOpen(cb: () => void): void;
  onChannelClose(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  /** 4c telemetry; undefined until a pair is selected (or unsupported by the backend). */
  selectedCandidatePair(): { local: string; remote: string } | undefined;
  send(data: string): void;
  close(): void;
}

export interface PeerOptions {
  role: PeerRole;
  iceServers: IceServer[];
  /** 4c: iceTransportPolicy "relay" — only TURN candidates are gathered. */
  relayOnly?: boolean;
}

export type PeerFactory = (opts: PeerOptions) => RtcDataPeer;

/** How a data path ships/receives relay.signal messages (socket.io in prod, in-memory in tests). */
export interface SignalingChannel {
  sendSignal(msg: SignalMessage): void;
  onSignal(cb: (msg: SignalMessage) => void): () => void;
}
