import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Identity a connection asserts via client.hello. Unauthenticated in Phase 3a. */
export interface CallerIdentity {
  userId: string;
  name: string;
}

/** A decoded binary frame: schema-checked header, opaque payload. */
export interface BinaryFrameMessage {
  header: BinaryFrameHeaderMsg;
  payload: Uint8Array;
}

/** Per-request channel + caller context for the originating connection only. */
export interface ReplyContext {
  /** Stable id for the originating connection (socket), for presence/attachment tracking. */
  connectionId: string;
  /** Identity asserted via client.hello, if the connection has sent one. */
  identity?: CallerIdentity;
  reply(event: DaemonEventMsg): void;
  /**
   * Send a bulk payload back to this caller. Optional: a transport with no binary path leaves it
   * undefined, so a host that wants bytes must check rather than assume. Present on the direct
   * WebSocket and on both relay paths.
   */
  replyBinary?(header: BinaryFrameHeaderMsg, payload: Uint8Array): void;
}

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg, ctx: ReplyContext): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  /** Called when a connection closes, so the host can drop its attachments/presence. */
  onDisconnect?(connectionId: string): void;
  /**
   * Inbound bulk payload. Optional: a host that does not implement it has its binary frames
   * dropped, which is what every host does today — nothing sends them yet.
   */
  handleBinary?(frame: BinaryFrameMessage, ctx: ReplyContext): void;
}
