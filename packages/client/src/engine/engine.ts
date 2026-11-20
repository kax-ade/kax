import { TransportClient, type SessionTransport, type SocketFactory, type TransportInfo } from "@cadre/transport/client";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/**
 * The three states a transport can actually be in. There is deliberately no `"reconnecting"`:
 * the engine holds one transport and never redials, so nothing could ever assign it - it sat in
 * this union unused while a dead connection still reported `"connected"`. Redialling is policy,
 * and policy lives in the controller, which knows *what* to dial (local, one relay machine, a
 * fan-out pool); the store's `ConnectionState` is where `"reconnecting"` is modelled and shown.
 */
export type EngineStatus = "disconnected" | "connecting" | "connected";

/** A bulk payload, as every transport reports it. */
export interface EngineBinaryFrame {
  header: BinaryFrameHeaderMsg;
  payload: Uint8Array;
}

/** What a caller can say about a dial. See {@link Engine.connect}. */
export interface EngineConnectOptions {
  /**
   * The command that introduces the connection, put on the wire ahead of everything else.
   *
   * Not the same as sending it once `connect()` resolves. The transport buffers commands issued
   * while the socket is opening and flushes them the instant it opens - a microtask *before* the
   * caller's continuation runs - so a `client.hello` sent after the await is not first, and any
   * command the user managed to issue during the handshake reaches the daemon on a connection with
   * no identity, which the daemon's authorizers refuse permanently.
   */
  handshake?: () => ClientCommandMsg | undefined;
  /**
   * The boot nonce `daemon.lock` records for this daemon, read when the socket opens. Only the
   * identity check's legacy path reads it (#995 §1): a daemon that predates the challenge is handed
   * a token-carrying hello only when its pre-auth `daemon.info` reports this nonce.
   */
  bootNonce?: () => string | undefined;
}

export interface Engine {
  connect(url: string, options?: EngineConnectOptions): Promise<void>;
  connectWith(transport: SessionTransport): Promise<void>;
  disconnect(): Promise<void>;
  /**
   * Hand a command to the current transport. **False means it did not leave** - there is no
   * transport, or the one there threw.
   *
   * The return value is the whole point. This used to be `client?.send(command)`, which drops
   * everything on the floor the moment the socket is gone and says nothing: a typed message, a
   * `session.attach`, a `permission.decision` - an *approval* - all vanished identically and
   * silently. A caller that ignores the result is choosing to; one that carries something the user
   * typed must not.
   *
   * It is not a delivery receipt. True means the transport accepted it, not that the daemon acted
   * on it; only a reply proves that.
   */
  send(command: ClientCommandMsg): boolean;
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
  /**
   * The current transport dropped and came back by itself, so events emitted while it was down
   * never arrived - see `SessionTransport.onReconnect`. Not a status change: the engine stayed
   * `connected` throughout, which is exactly why a subscriber holding a transcript has to be told
   * separately. Optional on the interface so a hand-written fake is still an `Engine`.
   */
  onReconnect?(handler: () => void): () => void;
  /**
   * The page is back in the foreground after being suspended: have the transport check its
   * connection now. A no-op on a transport with no liveness of its own (the loopback daemon).
   */
  resume?(): void;
  /**
   * Why the current transport went away, when it went away by itself. Undefined after a deliberate
   * `disconnect()` and while connected - "the daemon closed the connection" and "you pressed
   * Disconnect" are the same state and must not read the same.
   */
  lastCloseReason?(): string | undefined;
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
  // Held across reconnects like the status handlers: the controller subscribes once.
  const reconnectHandlers = new Set<() => void>();
  /** What the transport said when it went away, for a UI that has to explain the grey dot. */
  let closeReason: string | undefined;

  /**
   * Which transport the subscriptions below belong to.
   *
   * Bumped by every `connectWith` and by `disconnect`, and checked inside each callback: a
   * transport can deliver an event *after* it has been replaced (a socket close already queued, a
   * relay client finishing a decrypt), and a frame from a connection nobody is using any more must
   * not reach a handler that now believes it describes the current one. The unsubscribe functions
   * are the primary defence and the generation is the backstop for a transport whose unsubscribe
   * does not take effect immediately.
   *
   * **The event and binary guards below are redundant with `detach()` today, and this says so on
   * purpose.** Measured: delete both `if (mine !== generation) return;` lines from `onEvent` and
   * `onBinary` and the whole suite - unit and e2e - stays green, because every transport in this
   * repo unsubscribes synchronously, so `detach()` alone already stops the delivery. They are kept
   * as defence in depth against a transport that does not (a `close()` that flushes a queued frame
   * after returning its unsubscribe would be enough), and the fact is recorded here so nobody
   * reads a passing suite as evidence that these two lines are load-bearing on their own, or
   * deletes them believing the tests would object. `syncDriver.ts`'s `ScrollGuard.begin()` carries
   * the same note about the same kind of pair.
   *
   * The **close** guard rests on the same condition and is not more load-bearing in principle -
   * `detach()` removes the close handler too. What differs is that it is the one with a test:
   * `connectWith` closes the transport it replaces *itself*, so a late close is the ordinary
   * course of events rather than a hypothetical, and `engine.test.ts` drives it through a
   * transport whose unsubscribe does not retract an already-queued callback. Deleting that guard
   * turns the suite red; deleting the two above does not.
   */
  let generation = 0;
  let detachEvent: (() => void) | undefined;
  let detachBinary: (() => void) | undefined;
  let detachClose: (() => void) | undefined;
  let detachReconnect: (() => void) | undefined;

  function detach(): void {
    detachEvent?.();
    detachBinary?.();
    detachClose?.();
    detachReconnect?.();
    detachEvent = undefined;
    detachBinary = undefined;
    detachClose = undefined;
    detachReconnect = undefined;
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
    closeReason = undefined;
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
    /**
     * The socket went away without anyone asking. Until this existed the engine only ever changed
     * status from `connectWith`/`disconnect`, so a daemon that died left a green dot, a live
     * "Disconnect" button, and a `send` that dropped every command - including approvals - in
     * silence.
     *
     * The generation guard is the same one the event and binary paths use, and it matters more
     * here: a *replaced* transport's close arrives after its successor is installed (the previous
     * transport is closed on purpose by the line above), and a superseded connection must not
     * demote the current one.
     *
     * The transport is let go rather than kept: `send` then reports non-delivery instead of
     * handing commands to a dead socket, `status()` says `disconnected`, and `transportInfo()`
     * stops claiming a mode.
     */
    detachClose = transport.onClose?.((info) => {
      if (mine !== generation) return;
      closeReason = info.reason;
      detach();
      client = undefined;
      // Closed as well as dropped. A transport that reports a close is not necessarily *finished*:
      // `MultiMachineTransport` says so when its last machine leaves and would otherwise keep
      // accepting new ones, so the pool nobody is reading from would quietly come back to life
      // beside the one the reconnect builds. `close()` is idempotent on every transport here and
      // never re-announces the close it was told about.
      void Promise.resolve(transport.close()).catch(() => {});
      announce("disconnected");
    });
    detachReconnect = transport.onReconnect?.(() => {
      if (mine !== generation) return;
      for (const h of [...reconnectHandlers]) h();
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
    async connect(url, connectOptions = {}) {
      await connectWith(new TransportClient(url, {
        ...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
        ...(connectOptions.handshake === undefined ? {} : { handshake: connectOptions.handshake }),
        ...(connectOptions.bootNonce === undefined ? {} : { bootNonce: connectOptions.bootNonce }),
      }));
    },
    async disconnect() {
      generation += 1;
      // A deliberate disconnect has no reason to explain, and leaving the previous one behind
      // would have the UI blame the daemon for something the user did.
      closeReason = undefined;
      const previous = client;
      detach();
      client = undefined;
      // A replacement may connect while this socket is closing. Its state is not ours to reset.
      setStatus("disconnected");
      await previous?.close();
    },
    send(command) {
      const transport = client;
      if (!transport) return false;
      try {
        // `=== false` and not falsiness: a transport with no opinion returns `void`, and that has
        // always meant "as far as anyone here knows, it went". Only an explicit `false` is a drop
        // the transport has actually observed - today, a relay client the machine has refused a
        // key to, which admits the frame to a room and discards it.
        return transport.send(command) !== false;
      } catch {
        // A transport that has lost its socket throws rather than returning; either way the
        // command did not leave, and the caller has to be able to tell.
        return false;
      }
    },
    lastCloseReason() {
      return closeReason;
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
    onReconnect(handler) {
      reconnectHandlers.add(handler);
      return () => reconnectHandlers.delete(handler);
    },
    resume() {
      client?.resume?.();
    },
    status() {
      return state;
    },
    transportInfo() {
      return client?.transportInfo?.();
    },
  };
}
