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
  /**
   * True when **this server** verified the peer is on this machine — not when the caller said so.
   *
   * Locality and role are independent facts and neither implies the other. A relay principal can
   * authenticate as the owner of a machine, so "owns the machine" is not an answer to "is this
   * connection on the machine"; and a loopback socket says nothing about who is behind it. A
   * capability that needs both (a plain shell terminal) has to consult both, which it can only do if
   * they are carried separately.
   *
   * Set from the accepted socket's own peer address, which is the OS's answer rather than the
   * client's — nothing a caller sends can change it. **Absent means not local**: every relay and
   * WebRTC reply channel leaves it undefined, and so does every in-process default context, so a
   * transport added later is refused by omission rather than admitted by it.
   */
  local?: boolean;
  reply(event: DaemonEventMsg): void;
  /**
   * Send a bulk payload back to this caller. Optional: a transport with no binary path leaves it
   * undefined, so a host that wants bytes must check rather than assume. Present on the direct
   * WebSocket and on both relay paths.
   */
  replyBinary?(header: BinaryFrameHeaderMsg, payload: Uint8Array): void;
  /**
   * True when {@link replyBinary} puts the payload on the wire **as bytes**.
   *
   * Absent means it exists but re-encodes: both relay paths wrap a binary frame in a
   * `BinaryEnvelope` whose payload is base64 inside the sealed `RelayFrame`, because
   * `RelayFrame.ciphertext` is a string. So a host choosing between a byte path and a text path for
   * the *same* content gains nothing by choosing bytes there — it pays for a second wrapper around
   * the same base64. `pty.output` reads this to decide, which is why the flag is a statement about
   * the encoding rather than about the presence of the method.
   */
  rawBinary?: boolean;
  /**
   * Bytes this reply channel has accepted but not yet handed to the network, if it can say.
   *
   * The one thing a fan-out over a byte stream cannot do without: `reply()` returns void, so a
   * subscriber on a slow link is indistinguishable from a fast one until the process runs out of
   * memory. A WebSocket answers this exactly (`bufferedAmount`); a channel that cannot leaves it
   * undefined, and a caller then has no pressure signal and must bound itself some other way.
   */
  bufferedBytes?(): number;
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
