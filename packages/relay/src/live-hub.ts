/**
 * The seam between the relay's live *logic* and whatever wire carries it.
 *
 * # Why this exists
 *
 * The relay is growing a second ingress: raw WebSocket alongside socket.io (architecture §8.1,
 * §8.3), because a Go relay cannot keep socket.io and the two must run concurrently while clients
 * migrate. The obvious way to add one — write a second connection handler — would give the relay
 * **two authorization implementations**, and `live.ts`'s authorization was hardened only last
 * commit (registry fan-out scoped to visibility, rooms proved equivalent to
 * `canRead(effectiveRole(...))` in `registry-rooms.test.ts`). A second copy of that would drift,
 * and a drift here is a leak.
 *
 * So there is exactly one implementation — `live-core.ts` — and it talks to this interface instead
 * of to a socket.
 *
 * # How the core is prevented from reaching a socket
 *
 * Structurally, not by discipline. {@link LiveConnection} and {@link LiveHub} expose six verbs
 * between them — join, leave, send, close, emit, enumerate — and nothing else: no `Socket`, no
 * `WebSocket`, no `Server`, no `data` bag, no `handshake`, no event registration. `live-core.ts`
 * imports neither `socket.io` nor `ws`, and `live-core-seam.test.ts` asserts that by reading the
 * file, so the day someone reaches for `socket.emit` to fix something quickly, a test says no.
 *
 * # Why the hub is a composite
 *
 * Rooms span ingresses. A user on the raw path talking to a machine whose uplink is on socket.io
 * is the *ordinary* case during a dual-stack migration, not an edge case — the whole point is that
 * clients migrate one at a time. So `machine:<id>` and `uplink:<id>` cannot be per-ingress
 * namespaces: one `emit` has to reach both. {@link CompositeHub} is that union, and it is also the
 * single place a third ingress would be registered.
 */
import type { Principal } from "./auth.js";

/**
 * One live connection, as the core sees it.
 *
 * Deliberately the intersection of what socket.io's `Socket`/`RemoteSocket` and a raw `ws` socket
 * can both offer — which is why `rooms` is a set rather than a query, and `send` takes an event
 * name and a payload rather than a serialized frame. Framing belongs to the ingress.
 */
export interface LiveConnection {
  /** Unique per connection, per process. Used only to exclude *this* connection from a fan-out. */
  readonly id: string;
  /** What the handshake authenticated. Undefined only for a connection that never completed one. */
  readonly principal: Principal | undefined;
  /** The rooms this connection is currently in. Read by the frame/signal authorization checks. */
  readonly rooms: ReadonlySet<string>;
  /** False once the peer is gone. Checked after every await that could straddle a disconnect. */
  readonly connected: boolean;
  join(room: string): void | Promise<void>;
  leave(room: string): void | Promise<void>;
  /** Deliver one event to this connection alone. */
  send(event: string, payload: unknown): void;
  /** Terminal. Anything already handed to `send` is expected to reach the wire first. */
  close(): void;
}

/**
 * One ingress's half of the hub: how to reach the connections it holds.
 *
 * `connectionsIn` is async because socket.io's `fetchSockets()` is — with the Redis adapter it is a
 * cross-node round trip. The raw ingress answers from a local map and resolves immediately.
 */
export interface LiveIngress {
  /** Deliver to every connection of this ingress in any of `rooms`, **at most once each**. */
  emit(rooms: readonly string[], event: string, payload: unknown): void;
  /** Every connection of this ingress currently in `room`. */
  connectionsIn(room: string): Promise<LiveConnection[]>;
}

/** Fan-out and membership across every attached ingress. The only thing the core is given. */
export interface LiveHub {
  emit(rooms: readonly string[], event: string, payload: unknown): void;
  connectionsIn(room: string): Promise<LiveConnection[]>;
}

/**
 * The union of every attached ingress.
 *
 * **An empty room list emits nothing**, in every ingress and here. That is the fail-closed
 * direction `live-core.ts`'s `broadcast()` depends on: an event whose subject has no derivable
 * audience is dropped rather than widened, and `machineRoomsUnknown` returns `[]` precisely to use
 * it. Guarded in both places on purpose — the ingress implementations are where a "to everyone"
 * default would hide, and socket.io's `io.to([])` is not obviously a no-op from the call site.
 */
export class CompositeHub implements LiveHub {
  private readonly ingresses = new Set<LiveIngress>();

  /** Returns the disposer. An ingress that shuts down must call it, or the hub keeps a dead one. */
  register(ingress: LiveIngress): () => void {
    this.ingresses.add(ingress);
    return () => {
      this.ingresses.delete(ingress);
    };
  }

  emit(rooms: readonly string[], event: string, payload: unknown): void {
    if (rooms.length === 0) return;
    for (const ingress of this.ingresses) ingress.emit(rooms, event, payload);
  }

  /**
   * **All or nothing, deliberately.**
   *
   * `Promise.all` means one ingress failing rejects the whole query, and that is the direction to
   * lose in: the caller that matters most is `disconnectPrincipalIn`, whose *return count* is what
   * the lifecycle-outbox consumer uses to decide a revocation landed. Settling partially would let
   * a Redis-adapter timeout report a revocation as complete with the principal's socket.io
   * connections still live and nothing queued to retry.
   *
   * The cost is borne by `resyncVisibility`, which degrades to "no resync" when the query rejects —
   * exactly as it did before this hub existed, when it called `io.in(...).fetchSockets()` directly
   * and its `.catch(() => undefined)` swallowed the same rejection. So this is a property inherited,
   * not introduced. Note also that the raw ingress answers from a local map and cannot reject; in
   * practice the only ingress that can fail here is socket.io's.
   */
  async connectionsIn(room: string): Promise<LiveConnection[]> {
    const lists = await Promise.all([...this.ingresses].map((ingress) => ingress.connectionsIn(room)));
    return lists.flat();
  }
}

/**
 * Room membership for an ingress that has to keep its own — i.e. anything that is not socket.io.
 *
 * socket.io keeps this itself (and, with the Redis adapter, across nodes); a raw WebSocket ingress
 * has nothing, so this is it. Two maps rather than one, because both directions are hot: fan-out
 * needs room -> connections, and disconnect needs connection -> rooms so a departure does not scan
 * every room in the process.
 */
export class RoomRegistry<T extends LiveConnection = LiveConnection> {
  private readonly byRoom = new Map<string, Set<T>>();
  private readonly byConnection = new Map<T, Set<string>>();

  add(connection: T): void {
    if (!this.byConnection.has(connection)) this.byConnection.set(connection, new Set());
  }

  join(connection: T, room: string): void {
    this.add(connection);
    this.byConnection.get(connection)?.add(room);
    let members = this.byRoom.get(room);
    if (!members) {
      members = new Set();
      this.byRoom.set(room, members);
    }
    members.add(connection);
  }

  leave(connection: T, room: string): void {
    this.byConnection.get(connection)?.delete(room);
    const members = this.byRoom.get(room);
    if (!members) return;
    members.delete(connection);
    // Rooms are unbounded in name (`session:<uuid>`), so an emptied one is deleted rather than
    // left as a permanently growing key set.
    if (members.size === 0) this.byRoom.delete(room);
  }

  /** Remove a connection from every room it is in. Called once, on disconnect. */
  remove(connection: T): void {
    const rooms = this.byConnection.get(connection);
    if (!rooms) return;
    for (const room of rooms) {
      const members = this.byRoom.get(room);
      if (!members) continue;
      members.delete(connection);
      if (members.size === 0) this.byRoom.delete(room);
    }
    this.byConnection.delete(connection);
  }

  members(room: string): readonly T[] {
    const members = this.byRoom.get(room);
    return members ? [...members] : [];
  }

  /** The de-duplicated union of several rooms — what one `emit` addresses. */
  union(rooms: readonly string[]): T[] {
    if (rooms.length === 0) return [];
    const seen = new Set<T>();
    for (const room of rooms) {
      const members = this.byRoom.get(room);
      if (!members) continue;
      for (const member of members) seen.add(member);
    }
    return [...seen];
  }
}
