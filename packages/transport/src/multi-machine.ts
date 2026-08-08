import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { RelayTransportClient, type RelayIdentity, type RelayTransportClientOptions } from "./relay-client.js";
import type { SessionTransport, TransportInfo } from "./session-transport.js";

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

  constructor(private readonly options: MultiMachineTransportOptions) {}

  async connect(): Promise<void> {
    // Machines are connected dynamically by addMachine().
  }

  async addMachine(machineId: string): Promise<void> {
    if (this.clients.has(machineId)) return;
    const client = this.createClient(machineId);
    const unsubscribe = client.onEvent((event) => this.forward(machineId, event));
    this.clients.set(machineId, client);
    this.unsubscribers.set(machineId, unsubscribe);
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
      case "binary.frame": {
        // Bulk payloads route on the header, which is where a binary frame carries its addressing.
        const target = command.header.machineId
          ?? (command.header.sessionId === undefined ? undefined : this.sessionMachine.get(command.header.sessionId));
        if (target !== undefined) this.clients.get(target)?.send(command);
        return;
      }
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

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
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

  private forward(machineId: string, event: DaemonEventMsg): void {
    if (event.type === "session.list.result") {
      for (const session of event.sessions) this.sessionMachine.set(session.sessionId, machineId);
    } else if ("sessionId" in event && typeof event.sessionId === "string") {
      this.sessionMachine.set(event.sessionId, machineId);
    }
    for (const handler of this.handlers) handler(event);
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
