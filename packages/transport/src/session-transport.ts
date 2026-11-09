import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { BinaryFrameMessage } from "./host.js";

export interface TransportInfo {
  mode: "direct" | "relay" | "p2p";
  relayOnly?: boolean;
}

/** Why a transport stopped carrying traffic. Human-readable; nothing branches on it. */
export interface TransportCloseInfo {
  /** The close code, where the underlying transport has one (a WebSocket always does). */
  code?: number;
  /** What the peer said, or what this transport concluded. */
  reason?: string;
}

/** The structural client surface session logic codes against - satisfied by both TransportClient and RelayTransportClient. */
export interface SessionTransport {
  connect(): Promise<void>;
  /**
   * Hand a command to the wire.
   *
   * **`false` means nothing went out**, and `void` means the transport has no opinion - which is
   * what every implementation said before a relay client could know better, and what a hand-written
   * fake still says. Callers must test for `=== false` rather than for falsiness.
   *
   * The state that started this is the relay client's, and it is the one it can be sure of: a machine
   * whose owner has not released a key to this user. It admits the client to the room and then drops
   * every frame in both directions, so a `send` that reported success there was the difference
   * between "your message was not sent" and an app that silently ate it.
   *
   * `MultiMachineTransport` answers too, and about its own routing rather than about any key: a
   * command addressed to a machine outside the pool, or belonging to one of the local-only families
   * it does not carry, never reaches a transport at all.
   */
  send(command: ClientCommandMsg): void | boolean;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  close(): Promise<void>;
  /**
   * The connection went away **on its own** - the peer closed it, the socket errored, or the last
   * member of a pool dropped out. Fires at most once per connection, and **never** for a close this
   * process asked for: `close()` is already an answer, and a transport that reported both would
   * make "the daemon died" indistinguishable from "we hung up".
   *
   * Optional so a hand-written fake is still a `SessionTransport`, but a transport that owns a
   * socket must have it. Without it nothing downstream can tell a live connection from a dead one:
   * `send` keeps returning silently, the status dot stays green, and a correlator waiting on a
   * reply - a `decide`, a file read - sits until its own deadline and then reports a timeout for
   * something that was never in flight.
   */
  onClose?(handler: (info: TransportCloseInfo) => void): () => void;
  /**
   * The connection dropped and came back **by itself**, without an {@link onClose} - the relay
   * socket's own redial, which this transport deliberately keeps quiet because it loses no command
   * the socket had buffered.
   *
   * It does lose *events*: whatever the daemon emitted while the socket was down went to a
   * connection that no longer existed, and nothing replays it unprompted. A subscriber that holds a
   * transcript must therefore re-attach from the last sequence it holds, which is the only reason
   * this exists. Optional, like `onClose`; a transport that cannot reconnect on its own has none.
   */
  onReconnect?(handler: () => void): () => void;
  /**
   * The page has come back to the foreground after being suspended: check now that the connection
   * is alive, instead of at the next heartbeat. Optional; a transport with no liveness of its own
   * (a direct loopback socket) has none.
   */
  resume?(): void;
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

/**
 * {@link SessionTransport.canReceiveBinary}, with the "absent means read it off the shape" rule
 * applied — the one place it is written down as code.
 *
 * Exported because two callers now need the same answer and they must not drift: the pool asks it of
 * every member, and a client about to send `pty.attach { binary }` asks it of its own transport. A
 * client that answers `true` here and cannot in fact deliver does not merely lose an optimisation —
 * it asks the daemon to send its terminal as bytes it will never see, so the terminal stays blank.
 */
export function canReceiveBinaryFrames(transport: SessionTransport): boolean {
  return transport.canReceiveBinary?.() ?? typeof transport.onBinary === "function";
}
