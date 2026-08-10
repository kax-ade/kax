import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { BinaryFrameMessage } from "./host.js";
import { RelayTransportClient, type RelayIdentity, type RelayTransportClientOptions } from "./relay-client.js";
import type { SessionTransport, TransportCloseInfo, TransportInfo } from "./session-transport.js";

export interface MultiMachineTransportOptions {
  relayUrl: string;
  identity: RelayIdentity;
  peerFactory?: RelayTransportClientOptions["peerFactory"];
  relayOnly?: boolean;
  fetchImpl?: RelayTransportClientOptions["fetchImpl"];
  ioFactory?: RelayTransportClientOptions["ioFactory"];
  dataPathRetry?: RelayTransportClientOptions["dataPathRetry"];
  log?: RelayTransportClientOptions["log"];
  clientHello?: { userId: string; name: string };
  clientFactory?: (machineId: string) => SessionTransport;
}

export class MultiMachineTransport implements SessionTransport {
  private readonly clients = new Map<string, SessionTransport>();
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly sessionMachine = new Map<string, string>();
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  private readonly binaryHandlers = new Set<(frame: BinaryFrameMessage) => void>();
  private readonly closeHandlers = new Set<(info: TransportCloseInfo) => void>();
  /**
   * Whether this pool has ever held a machine.
   *
   * The distinction {@link announceCloseIfEmpty} turns on. A pool that is empty because no machine
   * has joined yet is *waiting* - `connect()` resolves before the reconciler has anything to add,
   * and calling that "closed" would report a dead connection on every boot and, worse, invite a
   * caller to redial into a permanent loop. A pool that is empty because its members went away
   * is genuinely carrying nothing, and that is news.
   */
  private everHadMember = false;
  /** Set by {@link close}: from then on an emptying pool is our own doing, not news. */
  private closed = false;

  constructor(private readonly options: MultiMachineTransportOptions) {}

  async connect(): Promise<void> {
    // Machines are connected dynamically by addMachine().
  }

  async addMachine(machineId: string): Promise<void> {
    // A closed pool stays closed. Without this a caller still holding a reference - the fan-out
    // reconciler runs off a store subscription - could repopulate a transport nobody is reading.
    if (this.closed || this.clients.has(machineId)) return;
    const client = this.createClient(machineId);
    const unsubscribe = this.subscribe(machineId, client);
    this.clients.set(machineId, client);
    this.unsubscribers.set(machineId, unsubscribe);
    this.everHadMember = true;
    try {
      await client.connect();
      if (this.clients.get(machineId) !== client) {
        unsubscribe();
        await this.closeClient(client);
        return;
      }
      const hello = this.options.clientHello ?? {
        userId: this.options.identity.userId,
        name: this.options.identity.userId,
      };
      client.send({ type: "client.hello", ...hello });
      client.send({ type: "session.list" });
    } catch {
      if (this.clients.get(machineId) === client) this.clients.delete(machineId);
      if (this.unsubscribers.get(machineId) === unsubscribe) this.unsubscribers.delete(machineId);
      unsubscribe();
      this.pruneMachineSessions(machineId);
      await this.closeClient(client);
      // Every member this pool ever had has now failed or gone. `connect()` resolved the moment it
      // was called, so without this the engine reports a healthy fan-out that can reach nothing.
      this.announceCloseIfEmpty(`no machine in the pool could be reached (last: "${machineId}")`);
    }
  }

  removeMachine(machineId: string): void {
    const client = this.clients.get(machineId);
    this.clients.delete(machineId);
    this.unsubscribers.get(machineId)?.();
    this.unsubscribers.delete(machineId);
    this.pruneMachineSessions(machineId);
    if (client) void this.closeClient(client);
  }

  connectedMachines(): string[] {
    return [...this.clients.keys()];
  }

  transportInfo(): TransportInfo {
    const relayOnly = this.options.relayOnly ? true : undefined;
    const infos = [...this.clients.values()]
      .map((client) => client.transportInfo?.())
      .filter((info): info is TransportInfo => info !== undefined);

    return {
      mode: infos.length > 0 && infos.every((info) => info.mode === "p2p") ? "p2p" : "relay",
      relayOnly,
    };
  }

  send(command: ClientCommandMsg): void {
    switch (command.type) {
      case "session.spawn":
        this.clients.get(command.machineId)?.send(command);
        return;
      case "client.hello":
      case "session.list":
        for (const client of this.clients.values()) client.send(command);
        return;
      case "project.add":
      case "fs.listDir":
      case "fs.roots":
      // D1's root-scoped operations address a machine, never a session: the daemon serves its own
      // filesystem, and a remote session has none. Same routing as the two that predate them.
      case "fs.stat":
      case "fs.readFile":
      case "fs.writeFile":
      case "fs.mkdir":
      case "fs.delete":
      case "fs.rename":
        this.clients.get(command.machineId)?.send(command);
        return;
      case "project.list":
      case "project.remove":
      case "project.reconnect":
      case "worktree.list":
      case "worktree.create":
      case "worktree.remove":
      case "worktree.merge":
      case "worktree.openReview":
        for (const client of this.clients.values()) client.send(command);
        return;
      case "request.cancel":
        // A cancel names its machine when the caller knows it. Without one it is broadcast: a
        // cancel is idempotent and cheap, and a machine with nothing in flight under that
        // requestId simply answers `outcome: "unknown"`.
        if (command.machineId !== undefined) this.clients.get(command.machineId)?.send(command);
        else for (const client of this.clients.values()) client.send(command);
        return;
      case "binary.frame":
        // Bulk payloads route on the header, which is where a binary frame carries its addressing.
        // Same rule as `sendBinary`, read from the same place — see {@link binaryTarget}.
        this.binaryTarget(command.header)?.send(command);
        return;
      case "daemon.info":
      case "daemon.shutdown":
        // Control messages for one local daemon. A relay pool has no single daemon to answer for
        // them, and shutting down a remote machine's daemon is never something a fan-out should
        // do, so they are dropped rather than broadcast. The app sends them over a direct
        // transport only.
        return;
      default: {
        const machineId = this.sessionMachine.get(command.sessionId);
        if (!machineId) return;
        this.clients.get(machineId)?.send(command);
      }
    }
  }

  /**
   * Bulk payload out over the pool. Routed exactly as the `binary.frame` text command is — one
   * rule, {@link binaryTarget}, applied to the same header — so the two paths cannot disagree
   * about which machine owns a payload.
   *
   * False when there is no route (an unknown or just-removed machine, a session whose owner is not
   * known) or when the pooled client has no binary path of its own. False is not a dead end: the
   * caller falls back to the `binary.frame` text command, which this pool routes identically.
   */
  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean {
    return this.binaryTarget(header)?.sendBinary?.(header, payload) ?? false;
  }

  /**
   * Inbound bulk payloads from every pooled machine, tagged with the machine they came from.
   *
   * Frames are forwarded as they arrive: they are already chunked by the sender (`seq`/`final`)
   * and the pool adds no reassembly, which matters over the relay, where a sealed 10 MiB payload
   * costs ~883 ms (decisions doc §3.2). The payload bytes are passed through by reference, never
   * copied.
   */
  onBinary(handler: (frame: BinaryFrameMessage) => void): () => void {
    this.binaryHandlers.add(handler);
    return () => this.binaryHandlers.delete(handler);
  }

  /**
   * Whether an inbound binary frame can actually arrive. A pooled client is free to have no binary
   * path, and this pool exposes `onBinary` unconditionally, so shape alone would over-promise and a
   * caller would wait for content that can never come.
   *
   * Conservative on purpose, the way {@link transportInfo} aggregates `mode`: true only when the
   * pool holds at least one machine and *every* one of them can deliver. A mixed pool answers false
   * because this is a transport-wide question — the caller asks before it knows which machine it
   * will read from, and a false refuses the read immediately instead of hanging it.
   */
  canReceiveBinary(): boolean {
    const clients = [...this.clients.values()];
    // Ask each client rather than inspecting its shape. A transport can expose `onBinary` and still
    // be unable to deliver right now - a nested pool with a mixed membership is exactly that - and
    // answering from the shape alone reports a capability nobody has, which hangs the read this
    // method exists to fail fast.
    return clients.length > 0
      && clients.every((client) => client.canReceiveBinary?.() ?? typeof client.onBinary === "function");
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.clients.values()];
    for (const unsubscribe of this.unsubscribers.values()) unsubscribe();
    this.clients.clear();
    this.unsubscribers.clear();
    this.sessionMachine.clear();
    await Promise.all(clients.map((client) => this.closeClient(client)));
  }

  private createClient(machineId: string): SessionTransport {
    return this.options.clientFactory?.(machineId) ?? new RelayTransportClient({
      relayUrl: this.options.relayUrl,
      machineId,
      identity: this.options.identity,
      peerFactory: this.options.peerFactory,
      relayOnly: this.options.relayOnly,
      fetchImpl: this.options.fetchImpl,
      ioFactory: this.options.ioFactory,
      dataPathRetry: this.options.dataPathRetry,
      log: this.options.log,
    });
  }

  /**
   * One subscription per machine, covering both directions of inbound traffic, released by one
   * disposer. Binary rides the same lifecycle as text so a machine that joins or leaves mid-flight
   * cannot end up half-subscribed: `addMachine`'s connect race and `removeMachine` already call
   * this disposer, and a pooled client with no binary path simply contributes nothing to release.
   */
  private subscribe(machineId: string, client: SessionTransport): () => void {
    // Both callbacks carry `client`, and delivery checks it is still the machine's current one.
    // Unsubscribing does not retract a callback already in flight, so after remove-then-re-add an
    // old client's frame would arrive stamped with the machine's id and be indistinguishable from
    // the replacement's - satisfying the wrong read, or corrupting one in progress.
    let released = false;
    const offEvent = client.onEvent((event) => {
      if (!released && this.clients.get(machineId) === client) this.forward(machineId, event);
    });
    let offBinary: (() => void) | undefined;
    let offClose: (() => void) | undefined;
    // Idempotent: `removeMachine`, the lost-add race in `addMachine` and the close handler below can
    // all reach this, and an underlying transport is not obliged to tolerate a double release.
    const release = (): void => {
      if (released) return;
      released = true;
      try {
        offEvent();
      } finally {
        offBinary?.();
        offClose?.();
      }
    };
    try {
      offBinary = client.onBinary?.((frame) => {
        if (!released && this.clients.get(machineId) === client) this.forwardBinary(machineId, frame);
      });
      /**
       * A member that dies takes its machine out of the pool, and the *last* one to die takes the
       * pool with it.
       *
       * Not forwarded per machine, because `SessionTransport` has one connection state and the
       * engine has one status: a pool that still reaches three of four machines is connected. What
       * the engine must not be told is that a pool reaching nothing is fine.
       *
       * The member is released and closed here, not merely forgotten. Dropping it from the maps
       * alone would leave this pool's three subscriptions live on a dead client with no disposer
       * left to reach them - `removeMachine` and `close` both look the disposer up by machine id -
       * and would leave the client's own socket, data channel and retry timer running.
       */
      offClose = client.onClose?.((info) => {
        if (released || this.clients.get(machineId) !== client) return;
        this.clients.delete(machineId);
        this.unsubscribers.delete(machineId);
        this.pruneMachineSessions(machineId);
        release();
        void this.closeClient(client);
        this.announceCloseIfEmpty(info.reason ?? `machine "${machineId}" disconnected`);
      });
    } catch (err) {
      // Subscribing threw, so the subscriptions above would leak with no disposer to release them -
      // the caller only ever gets one.
      offEvent();
      offBinary?.();
      throw err;
    }
    return release;
  }

  /** See {@link SessionTransport.onClose}. */
  onClose(handler: (info: TransportCloseInfo) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /**
   * Report that the pool now reaches nothing - but only when it once reached something and nobody
   * asked us to stop. See {@link everHadMember} for why an empty pool at boot is not a closed one,
   * and {@link SessionTransport.onClose} for why a requested close is not news.
   */
  private announceCloseIfEmpty(reason: string): void {
    if (this.closed || !this.everHadMember || this.clients.size > 0) return;
    // Re-armed by the next successful `addMachine`, so a pool that refills and empties again says
    // so twice - two separate outages, two separate answers.
    this.everHadMember = false;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler({ reason });
      } catch { /* a subscriber's problem, not this pool's */ }
    }
  }

  /**
   * The one place a binary frame's machine is decided: the header's own `machineId`, or the machine
   * that owns its session. A header with neither has no route and is dropped, exactly as an
   * unroutable text command is.
   */
  private binaryTarget(header: BinaryFrameHeaderMsg): SessionTransport | undefined {
    const machineId = header.machineId
      ?? (header.sessionId === undefined ? undefined : this.sessionMachine.get(header.sessionId));
    return machineId === undefined ? undefined : this.clients.get(machineId);
  }

  private forward(machineId: string, event: DaemonEventMsg): void {
    if (event.type === "session.list.result") {
      for (const session of event.sessions) this.sessionMachine.set(session.sessionId, machineId);
    } else if ("sessionId" in event && typeof event.sessionId === "string") {
      this.sessionMachine.set(event.sessionId, machineId);
    }
    for (const handler of this.handlers) handler(event);
  }

  /**
   * Stamp the source machine on the way in, so a caller holding one subscription for the whole pool
   * can tell whose bytes these are.
   *
   * The id is the pool's own — the subscription this frame arrived on is bound to exactly one
   * machine — and it overrides whatever the header carried. Attribution is something the pool
   * knows; taking the sender's word for it would let a machine label its bytes as another's, and
   * the header is not authenticated (the relay authenticates the *frame*, not this field). The
   * header is copied only when the value actually changes; the payload is never copied.
   */
  private forwardBinary(machineId: string, frame: BinaryFrameMessage): void {
    const tagged: BinaryFrameMessage = frame.header.machineId === machineId
      ? frame
      : { header: { ...frame.header, machineId }, payload: frame.payload };
    for (const handler of this.binaryHandlers) handler(tagged);
  }

  private pruneMachineSessions(machineId: string): void {
    for (const [sessionId, owner] of this.sessionMachine) {
      if (owner === machineId) this.sessionMachine.delete(sessionId);
    }
  }

  private async closeClient(client: SessionTransport): Promise<void> {
    try {
      await client.close();
    } catch {
      // Best-effort cleanup; routing state is already gone.
    }
  }
}
