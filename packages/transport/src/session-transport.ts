import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { BinaryFrameMessage } from "./host.js";

export interface TransportInfo {
  mode: "direct" | "relay" | "p2p";
  relayOnly?: boolean;
}

/** The structural client surface session logic codes against - satisfied by both TransportClient and RelayTransportClient. */
export interface SessionTransport {
  connect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  close(): Promise<void>;
  transportInfo?(): TransportInfo;
  /**
   * Bulk payload path. Optional so a transport that has none is still a `SessionTransport`, and a
   * caller must check rather than assume — the encoding differs per transport (raw bytes on the
   * direct WebSocket, base64 in the sealed envelope over the relay), but the API does not.
   * Returns false when the frame could not be sent.
   */
  sendBinary?(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean;
  onBinary?(handler: (frame: BinaryFrameMessage) => void): () => void;
  /**
   * Whether an inbound binary frame can arrive *right now*, for a transport whose shape does not
   * settle the question. Absent means "read it off the shape": a transport with `onBinary` can
   * receive, one without cannot — true of the direct WebSocket and of a single relay client, whose
   * binary path exists for as long as they do.
   *
   * `MultiMachineTransport` implements it because a pool's answer depends on its members rather
   * than on its own type: it always exposes `onBinary`, but has nothing behind it until machines
   * whose clients can deliver have joined.
   */
  canReceiveBinary?(): boolean;
}
