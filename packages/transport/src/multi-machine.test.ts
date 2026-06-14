import { describe, expect, it } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import { MultiMachineTransport } from "./multi-machine.js";
import type { SessionTransport } from "./session-transport.js";

class FakeRelayClient implements SessionTransport {
  readonly sent: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  connectCalls = 0;
  closeCalls = 0;

  constructor(
    readonly machineId: string,
    private readonly connectError?: Error,
  ) {}

  async connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.connectError) throw this.connectError;
  }

  send(command: ClientCommandMsg): void {
    this.sent.push(command);
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }
}

const summary = (sessionId: string, machineId: string): SessionSummary => ({
  sessionId,
  machineId,
  vendor: "claude",
  cwd: "/work",
  status: "running",
  startedAt: "2026-06-14T00:00:00.000Z",
  lastSeq: -1,
  class: "app-managed",
});

function makeTransport(failures = new Set<string>()) {
  const clients = new Map<string, FakeRelayClient>();
  const transport = new MultiMachineTransport({
    relayUrl: "http://relay.test",
    identity: { userId: "u-1", publicKey: "pk", secretKey: "sk" },
    clientHello: { userId: "u-1", name: "User One" },
    clientFactory: (machineId) => {
      const client = new FakeRelayClient(
        machineId,
        failures.has(machineId) ? new Error("machine.join denied") : undefined,
      );
      clients.set(machineId, client);
      return client;
    },
  });
  return { transport, clients };
}

describe("MultiMachineTransport", () => {
  it("adds machines idempotently, sends hello/list, and removes machines", async () => {
    const { transport, clients } = makeTransport();

    await transport.addMachine("m-a");
    await transport.addMachine("m-a");

    const client = clients.get("m-a")!;
    expect(client.connectCalls).toBe(1);
    expect(transport.connectedMachines()).toEqual(["m-a"]);
    expect(client.sent).toEqual([
      { type: "client.hello", userId: "u-1", name: "User One" },
      { type: "session.list" },
    ]);

    transport.removeMachine("m-a");
    expect(transport.connectedMachines()).toEqual([]);
    expect(client.closeCalls).toBe(1);
  });

  it("routes spawn by machine, broadcasts machine-scope commands, and drops unknown sessions", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    clients.get("m-a")!.sent.length = 0;
    clients.get("m-b")!.sent.length = 0;

    transport.send({ type: "session.spawn", machineId: "m-b", vendor: "codex", cwd: "/b", args: {} });
    transport.send({ type: "client.hello", userId: "u-1", name: "User One" });
    transport.send({ type: "session.list" });
    transport.send({ type: "session.input", sessionId: "missing", userId: "u-1", text: "ignored", clientMsgId: "msg-1" });

    expect(clients.get("m-a")!.sent).toEqual([
      { type: "client.hello", userId: "u-1", name: "User One" },
      { type: "session.list" },
    ]);
    expect(clients.get("m-b")!.sent).toEqual([
      { type: "session.spawn", machineId: "m-b", vendor: "codex", cwd: "/b", args: {} },
      { type: "client.hello", userId: "u-1", name: "User One" },
      { type: "session.list" },
    ]);
  });

  it("tags events by source machine and uses that route for session commands", async () => {
    const { transport, clients } = makeTransport();
    const events: DaemonEventMsg[] = [];
    transport.onEvent((event) => events.push(event));
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    clients.get("m-a")!.sent.length = 0;
    clients.get("m-b")!.sent.length = 0;

    const listEvent: DaemonEventMsg = { type: "session.list.result", sessions: [summary("s-a", "m-a")] };
    clients.get("m-a")!.emit(listEvent);
    clients.get("m-b")!.emit({
      type: "session.lifecycle",
      sessionId: "s-b",
      change: "created",
      summary: summary("s-b", "m-b"),
    });

    transport.send({ type: "session.attach", sessionId: "s-a", fromSeq: 0 });
    transport.send({ type: "session.input", sessionId: "s-b", userId: "u-1", text: "hi", clientMsgId: "msg-2" });

    expect(events).toEqual([
      listEvent,
      { type: "session.lifecycle", sessionId: "s-b", change: "created", summary: summary("s-b", "m-b") },
    ]);
    expect(clients.get("m-a")!.sent).toEqual([{ type: "session.attach", sessionId: "s-a", fromSeq: 0 }]);
    expect(clients.get("m-b")!.sent).toEqual([{ type: "session.input", sessionId: "s-b", userId: "u-1", text: "hi", clientMsgId: "msg-2" }]);
  });

  it("swallows connect failures and leaves the pool consistent", async () => {
    const { transport, clients } = makeTransport(new Set(["denied"]));
    const events: DaemonEventMsg[] = [];
    transport.onEvent((event) => events.push(event));

    await expect(transport.addMachine("denied")).resolves.toBeUndefined();

    const client = clients.get("denied")!;
    expect(transport.connectedMachines()).toEqual([]);
    expect(client.closeCalls).toBe(1);
    client.emit({ type: "session.list.result", sessions: [summary("s-denied", "denied")] });
    expect(events).toEqual([]);
  });

  it("closes all clients, clears routes, and unsubscribes event handlers", async () => {
    const { transport, clients } = makeTransport();
    const events: DaemonEventMsg[] = [];
    transport.onEvent((event) => events.push(event));
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    clients.get("m-a")!.emit({ type: "session.list.result", sessions: [summary("s-a", "m-a")] });

    await transport.close();
    transport.send({ type: "session.input", sessionId: "s-a", userId: "u-1", text: "ignored", clientMsgId: "msg-3" });
    clients.get("m-a")!.emit({ type: "presence", sessionId: "s-a", viewers: [] });

    expect(transport.connectedMachines()).toEqual([]);
    expect(clients.get("m-a")!.closeCalls).toBe(1);
    expect(clients.get("m-b")!.closeCalls).toBe(1);
    expect(events).toEqual([{ type: "session.list.result", sessions: [summary("s-a", "m-a")] }]);
  });
});
