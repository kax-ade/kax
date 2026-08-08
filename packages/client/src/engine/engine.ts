import { TransportClient, type SessionTransport, type SocketFactory, type TransportInfo } from "@cadre/transport/client";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export type EngineStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

/** A bulk payload, as every transport reports it. */
export interface EngineBinaryFrame {
  header: BinaryFrameHeaderMsg;
  payload: Uint8Array;
}

export interface Engine {
  connect(url: string): Promise<void>;
  connectWith(transport: SessionTransport): Promise<void>;
  disconnect(): Promise<void>;
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  /**
   * Send a bulk payload as a binary frame. Returns false when the current transport has no binary
   * path of its own - the caller then falls back to the `binary.frame` text command, which is how
   * the relay carries bytes anyway.
   */
  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean;
  /**
   * Subscribe to inbound bulk payloads. Present unconditionally, but **inert on a transport that
   * cannot deliver them** - see {@link Engine.canReceiveBinary}, which callers must check before
   * asking for content they would otherwise wait for forever.
   */
  onBinary(handler: (frame: EngineBinaryFrame) => void): () => void;
  /**
   * Whether inbound binary frames can arrive at all on the current transport.
   *
   * False for `MultiMachineTransport` (the relay fan-out): it forwards a `binary.frame` *out* on
   * The fan-out pool carries binary in both directions and reports its own capability, so this
   * defers to the transport and only reads its shape when it has no opinion. It still answers
   * false for a pool that is empty or holds a member with no binary path, because the caller asks
   * transport-wide before it knows which machine it will read from - and a false fails the read
   * immediately instead of leaving it waiting for chunks that cannot arrive.
   */
  canReceiveBinary(): boolean;
  status(): EngineStatus;
  /**
   * Subscribe to connection-state changes.
   *
   * Optional on the interface so a hand-written fake is still an `Engine`, but always present on
   * the real one. It exists for work that is *in flight* when the connection goes away: a
   * correlator waiting for a reply has no other way to learn that the socket it sent on has been
   * closed or replaced, and would otherwise sit until its own deadline (see `fs/daemonClient.ts`).
   */
  onStatusChange?(handler: (status: EngineStatus) => void): () => void;
  transportInfo(): TransportInfo | undefined;
}

export interface EngineOptions {
  socketFactory?: SocketFactory;
}

export function createEngine(options: EngineOptions = {}): Engine {
  let client: SessionTransport | undefined;
  let state: EngineStatus = "disconnected";
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  // Held across reconnects: the filesystem client subscribes once, at boot, and must survive a
  // transport swap (local -> relay) without re-registering.
  const binaryHandlers = new Set<(frame: EngineBinaryFrame) => void>();
  const statusHandlers = new Set<(status: EngineStatus) => void>();

  /**
   * Which transport the subscriptions below belong to.
   *
   * Bumped by every `connectWith` and by `disconnect`, and checked inside each callback: a
   * transport can deliver an event *after* it has been replaced (a socket close already queued, a
   * relay client finishing a decrypt), and a frame from a connection nobody is using any more must
   * not reach a handler that now believes it describes the current one. The unsubscribe functions
   * are the primary defence and the generation is the backstop for a transport whose unsubscribe
   * does not take effect immediately.
   */
  let generation = 0;
  let detachEvent: (() => void) | undefined;
  let detachBinary: (() => void) | undefined;

  function detach(): void {
    detachEvent?.();
    detachBinary?.();
    detachEvent = undefined;
    detachBinary = undefined;
  }

  function announce(next: EngineStatus): void {
    state = next;
    for (const h of [...statusHandlers]) h(next);
  }

  function setStatus(next: EngineStatus): void {
    if (state === next) return;
    announce(next);
  }

  async function connectWith(transport: SessionTransport): Promise<void> {
    const mine = ++generation;
    const previous = client;
    // Order matters: drop the old transport's subscriptions and *then* announce the state change,
    // so a listener that reacts by failing its in-flight work cannot be handed a late frame from
    // the connection it is giving up on.
    detach();
    client = transport;
    // `announce`, not `setStatus`: a *second* attempt started while the first is still dialling
    // leaves the string unchanged, and a de-duplicated notification would tell nobody that the
    // connection everything in flight was sent on has just been abandoned.
    announce("connecting");
    // The replaced socket has to go, or it stays open for the life of the page and the daemon
    // keeps serving the requests it was given - which is also what reclaims them, since a daemon
    // cancels everything a *closed* connection was waiting for.
    if (previous && previous !== transport) void Promise.resolve(previous.close()).catch(() => {});
    detachEvent = transport.onEvent((event) => {
      if (mine !== generation) return;
      for (const h of handlers) h(event);
    });
    detachBinary = transport.onBinary?.((frame) => {
      if (mine !== generation) return;
      for (const h of binaryHandlers) h(frame);
    });
    try {
      await transport.connect();
      if (mine !== generation) return; // superseded while dialling; the winner owns the state
      setStatus("connected");
    } catch (err) {
      if (mine === generation) {
        // A transport that failed to connect is not the current one either: leaving it installed
        // lets whatever it still delivers reach handlers while the engine reports "disconnected".
        detach();
        client = undefined;
        setStatus("disconnected");
      }
      throw err;
    }
  }

  return {
    connectWith,
    async connect(url) {
      await connectWith(new TransportClient(url, options.socketFactory ? { socketFactory: options.socketFactory } : {}));
    },
    async disconnect() {
      generation += 1;
      detach();
      try {
        await client?.close();
      } finally {
        client = undefined;
        setStatus("disconnected");
      }
    },
    send(command) {
      client?.send(command);
    },
    sendBinary(header, payload) {
      return client?.sendBinary?.(header, payload) ?? false;
    },
    onBinary(handler) {
      binaryHandlers.add(handler);
      return () => binaryHandlers.delete(handler);
    },
    canReceiveBinary() {
      // Ask the transport, and fall back to its shape only when it has no answer. The pool exposes
      // `onBinary` unconditionally now, so the shape check alone reports true even for an empty
      // pool or one whose members cannot deliver - which is the hang this check exists to prevent.
      return client?.canReceiveBinary?.() ?? typeof client?.onBinary === "function";
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    onStatusChange(handler) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    status() {
      return state;
    },
    transportInfo() {
      return client?.transportInfo?.();
    },
  };
}
