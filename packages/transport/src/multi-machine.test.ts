import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import type { BinaryFrameMessage } from "./host.js";
import {
  MultiMachineTransport,
  type MachineDialChange,
  type MultiMachineTransportOptions,
} from "./multi-machine.js";
import { RelayCredentialRefusedError } from "./credential-refusal.js";
import type { SessionTransport, TransportInfo } from "./session-transport.js";

class FakeRelayClient implements SessionTransport {
  readonly sent: ClientCommandMsg[] = [];
  readonly sentBinary: BinaryFrameMessage[] = [];
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  private readonly binaryHandlers = new Set<(frame: BinaryFrameMessage) => void>();
  connectCalls = 0;
  closeCalls = 0;

  constructor(
    readonly machineId: string,
    private readonly connectError?: Error,
    private readonly info?: TransportInfo,
  ) {}

  async connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.connectError) throw this.connectError;
  }

  send(command: ClientCommandMsg): void {
    this.sent.push(command);
  }

  sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean {
    this.sentBinary.push({ header, payload });
    return true;
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /**
   * When set, unsubscribing does nothing — the shape of a transport that still delivers a callback
   * queued before release. Without it a superseded client has no handler left, so a test asserting
   * "the pool ignores it" passes whether or not the pool checks anything.
   */
  lazyUnsubscribe = false;

  onBinary(handler: (frame: BinaryFrameMessage) => void): () => void {
    this.binaryHandlers.add(handler);
    return () => { if (!this.lazyUnsubscribe) this.binaryHandlers.delete(handler); };
  }

  /** How many pool subscriptions are live on this client, for leak assertions. */
  get subscriptionCount(): number {
    return this.handlers.size + this.binaryHandlers.size + this.closeHandlers.size + this.reconnectHandlers.size;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  transportInfo(): TransportInfo {
    return this.info ?? { mode: "relay" };
  }

  private readonly closeHandlers = new Set<(info: { reason?: string }) => void>();

  onClose(handler: (info: { reason?: string }) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  private readonly reconnectHandlers = new Set<() => void>();
  resumeCalls = 0;

  onReconnect(handler: () => void): () => void {
    this.reconnectHandlers.add(handler);
    return () => this.reconnectHandlers.delete(handler);
  }

  resume(): void {
    this.resumeCalls += 1;
  }

  /** The socket under this pooled client dropped and redialled by itself. */
  comeBack(): void {
    for (const handler of [...this.reconnectHandlers]) handler();
  }

  /** The socket under this pooled client went away on its own. */
  die(reason = "socket closed"): void {
    for (const handler of [...this.closeHandlers]) handler({ reason });
  }

  emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  emitBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): void {
    for (const handler of this.binaryHandlers) handler({ header, payload });
  }
}

/** A pooled client with no binary path at all — the capability the pool must not over-report. */
class TextOnlyClient implements SessionTransport {
  readonly sent: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();

  async connect(): Promise<void> {}
  send(command: ClientCommandMsg): void {
    this.sent.push(command);
  }
  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  async close(): Promise<void> {}
}

const summary = (sessionId: string, machineId: string): SessionSummary => ({
  sessionId,
  machineId,
  vendor: "claude",
  cwd: "/work",
  name: sessionId,
  status: "running",
  startedAt: "2026-06-14T00:00:00.000Z",
  lastSeq: -1,
  state: "alive" as const,
});

function makeTransport(failures = new Set<string>(), extra: Partial<MultiMachineTransportOptions> = {}) {
  const clients = new Map<string, FakeRelayClient>();
  /** How many times each machine has been dialled - one client is built per dial. */
  const dials = new Map<string, number>();
  const transport = new MultiMachineTransport({
    relayUrl: "http://relay.test",
    // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
    clientHello: { userId: "u-1", name: "User One" },
    clientFactory: (machineId) => {
      dials.set(machineId, (dials.get(machineId) ?? 0) + 1);
      const client = new FakeRelayClient(
        machineId,
        failures.has(machineId) ? new Error("machine.join denied") : undefined,
      );
      clients.set(machineId, client);
      return client;
    },
    ...extra,
  });
  return { transport, clients, dials };
}

function makeInfoTransport(infos: Record<string, TransportInfo>, relayOnly = false) {
  const clients = new Map<string, FakeRelayClient>();
  const transport = new MultiMachineTransport({
    relayUrl: "http://relay.test",
    // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
    relayOnly,
    clientFactory: (machineId) => {
      const client = new FakeRelayClient(machineId, undefined, infos[machineId]);
      clients.set(machineId, client);
      return client;
    },
  });
  return { transport, clients };
}

describe("MultiMachineTransport", () => {
  it("routes durable rewind retries to the explicit machine without a live session route", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a"); await transport.addMachine("b");
    clients.get("a")!.sent.length = 0; clients.get("b")!.sent.length = 0;
    const command = { type: "session.rewind" as const, machineId: "b", sessionId: "suspended-after-restart",
      requestId: "operation", action: "apply" as const, at: { space: "history" as const, seq: 42, side: "user" as const } };
    transport.send(command);
    expect(clients.get("a")!.sent).toEqual([]); expect(clients.get("b")!.sent).toEqual([command]);
  });
  it("adds machines idempotently, sends hello/list, and removes machines", async () => {
    const { transport, clients } = makeTransport();

    await transport.addMachine("m-a");
    await transport.addMachine("m-a");

    const client = clients.get("m-a")!;
    expect(client.connectCalls).toBe(1);
    expect(transport.connectedMachines()).toEqual(["m-a"]);
    expect(client.sent).toEqual([
      expect.objectContaining({
        type: "client.hello",
        userId: "u-1",
        name: "User One",
        protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
        supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
      }),
      { type: "project.list" },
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
    transport.send({ type: "session.input", sessionId: "missing", userId: "u-1", text: "ignored", clientMsgId: "msg-1", mentions: [], queueWhenBusy: false, steer: false });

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

  it("routes fs.listDir/fs.roots to the addressed machine only", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a");
    await transport.addMachine("b");
    clients.get("a")!.sent.length = 0;
    clients.get("b")!.sent.length = 0;

    transport.send({ type: "fs.listDir", machineId: "a", path: "/", requestId: "r1" });
    transport.send({ type: "fs.roots", machineId: "b", requestId: "r2" });

    expect(clients.get("a")!.sent.some((c) => c.type === "fs.listDir")).toBe(true);
    expect(clients.get("b")!.sent.some((c) => c.type === "fs.roots")).toBe(true);
    expect(clients.get("a")!.sent.some((c) => c.type === "fs.roots")).toBe(false);
  });

  it("routes project.inspect only to its named machine and refuses unknown machines", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a"); await transport.addMachine("b");
    clients.get("a")!.sent.length = 0; clients.get("b")!.sent.length = 0;
    const command = { type: "project.inspect" as const, machineId: "b", path: "/private/game", requestId: "inspect-one" };
    expect(transport.send(command)).toBe(true);
    expect(clients.get("a")!.sent).toEqual([]);
    expect(clients.get("b")!.sent).toEqual([command]);
    expect(transport.send({ ...command, machineId: "missing" })).toBe(false);
    expect(clients.get("a")!.sent).toEqual([]);
    expect(clients.get("b")!.sent).toEqual([command]);
  });

  it("refreshes sessions on only the machine whose project folders changed", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a");
    await transport.addMachine("b");
    clients.get("a")!.sent.length = 0;
    clients.get("b")!.sent.length = 0;
    expect(transport.listMachineSessions("b")).toBe(true);
    expect(transport.listMachineSessions("missing")).toBe(false);
    expect(clients.get("a")!.sent).toEqual([]);
    expect(clients.get("b")!.sent).toEqual([{ type: "session.list" }]);
  });

  /**
   * `session.search` is addressed by **machine**, not by session, and it is the one `session.*`
   * command that is.
   *
   * It fell to the `default:` arm, which reads `command.sessionId` to look up an owning machine —
   * a field a search does not have. `sessionMachine.get(undefined)` misses, so the command was
   * dropped and the caller told `false`, on a pool where every machine is reachable. The same
   * mismatch failed the package's `tsc` build, so this is the runtime half of that.
   *
   * `sessionIds` is the filter *inside* one machine's history, never the address of the request.
   */
  it("routes session.search to the addressed machine, not by session", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a");
    await transport.addMachine("b");
    clients.get("a")!.sent.length = 0;
    clients.get("b")!.sent.length = 0;

    const sent = transport.send({
      type: "session.search",
      requestId: "r-search",
      machineId: "b",
      terms: ["deploy"],
    });

    expect(sent).toBe(true);
    expect(clients.get("b")!.sent.some((c) => c.type === "session.search")).toBe(true);
    expect(clients.get("a")!.sent.some((c) => c.type === "session.search")).toBe(false);
  });

  /**
   * The plugin system is addressed by machine, like the models and the machine name: a plugin is
   * turned on *for a machine*, its settings are that machine's, its service runs on that machine's
   * Node, and a `plugin.call` is for a session on the machine its `context` names. Nothing here is
   * broadcast -- a broadcast `setEnabled` would install a plugin on every machine in the pool --
   * and nothing is dropped, which is what left a remote session with no Plugins menu at all.
   */
  it("routes plugin, plugin-settings, Node-runtime and plugin.call commands to the addressed machine only", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a");
    await transport.addMachine("b");
    clients.get("a")!.sent.length = 0;
    clients.get("b")!.sent.length = 0;

    const commands: ClientCommandMsg[] = [
      { type: "machine.plugins.read", machineId: "b", requestId: "r-1" },
      { type: "machine.plugins.setEnabled", machineId: "b", pluginId: "cadre.asset-studio", enabled: true, requestId: "r-2" },
      { type: "machine.plugins.config.read", machineId: "b", pluginId: "cadre.asset-studio", requestId: "r-3" },
      { type: "machine.plugins.config.write", machineId: "b", pluginId: "cadre.asset-studio", values: { model: "gpt-image-1" }, requestId: "r-4" },
      { type: "machine.plugins.asset.read", machineId: "b", pluginId: "cadre.asset-studio", path: "frame/asset-studio.editor.html", requestId: "r-4b" },
      { type: "machine.plugins.install", machineId: "b", source: { kind: "url", url: "https://example.test/asset-studio.tgz" }, requestId: "r-4c" },
      { type: "machine.plugins.uninstall", machineId: "b", pluginId: "cadre.asset-studio", requestId: "r-4d" },
      { type: "machine.node.read", machineId: "b", requestId: "r-5" },
      { type: "machine.node.write", machineId: "b", path: "/usr/bin/node", requestId: "r-6" },
      { type: "machine.node.install", machineId: "b", requestId: "r-7" },
      { type: "machine.codexDaemon.restart", machineId: "b", requestId: "r-7b" },
      { type: "machine.providerAccounts.read", machineId: "b", requestId: "accounts-read" },
      { type: "machine.providerAccounts.create", machineId: "b", vendor: "codex", name: "Work", requestId: "accounts-create" },
      { type: "machine.providerAccounts.select", machineId: "b", vendor: "codex", accountId: "00000000-0000-4000-8000-000000000001", requestId: "accounts-select" },
      { type: "machine.providerAccounts.retire", machineId: "b", vendor: "codex", accountId: "00000000-0000-4000-8000-000000000001", requestId: "accounts-retire" },
      { type: "machine.providerAccounts.quota", machineId: "b", vendor: "codex", accountId: "00000000-0000-4000-8000-000000000001", requestId: "accounts-quota" },
      // A CLI update closes processes on one machine and replaces its binary: never a broadcast.
      { type: "machine.providerCli.plan", machineId: "b", vendor: "codex", requestId: "r-7c" },
      { type: "machine.providerCli.update", machineId: "b", vendor: "codex", command: ["codex", "update"], processes: [], sessionIds: [], requestId: "r-7d" },
      // A draft's `/` menu, read from the named machine's disk: a broadcast would answer with
      // several lists nobody could attribute to the folder the draft chose.
      { type: "commands.list", machineId: "b", vendor: "claude", cwd: "/repo", requestId: "r-10" },
      {
        type: "plugin.call",
        context: { machineId: "b", sessionId: "s-never-heard-of" },
        pluginId: "cadre.asset-studio",
        contributionId: "cadre.asset-studio.editor",
        method: "listProjects",
        requestId: "r-8",
      },
    ];
    for (const command of commands) expect(transport.send(command)).toBe(true);
    expect(clients.get("b")!.sent.map((c) => c.type)).toEqual(commands.map((c) => c.type));
    expect(clients.get("a")!.sent).toEqual([]);

    // A machine the pool does not hold: reported unsent, not broadcast and not misrouted.
    expect(transport.send({ type: "machine.plugins.read", machineId: "zz", requestId: "r-9" })).toBe(false);
    expect(transport.send({
      type: "plugin.call",
      context: { machineId: "zz", sessionId: "s-1" },
      pluginId: "cadre.asset-studio",
      contributionId: "cadre.asset-studio.editor",
      method: "listProjects",
      requestId: "r-10",
    })).toBe(false);
  });

  // #1001: an enhancement spends the addressed machine's vendor credits, so it must never fan out.
  it("routes prompt enhancement commands to the addressed machine only", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("a");
    await transport.addMachine("b");
    clients.get("a")!.sent.length = 0;
    clients.get("b")!.sent.length = 0;

    const commands: ClientCommandMsg[] = [
      { type: "machine.promptEnhancement.read", machineId: "b", requestId: "r-1" },
      {
        type: "machine.promptEnhancement.write",
        machineId: "b",
        settings: { enabled: true, vendor: "claude", model: "claude-sonnet-5" },
        requestId: "r-2",
      },
      { type: "prompt.enhance", machineId: "b", draft: "fix the bug", requestId: "r-3" },
      { type: "prompt.enhance.cancel", machineId: "b", requestId: "r-3" },
    ];
    for (const command of commands) expect(transport.send(command)).toBe(true);
    expect(clients.get("b")!.sent.map((c) => c.type)).toEqual(commands.map((c) => c.type));
    expect(clients.get("a")!.sent).toEqual([]);
    expect(transport.send({ type: "prompt.enhance", machineId: "zz", draft: "x", requestId: "r-4" })).toBe(false);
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
    transport.send({ type: "session.input", sessionId: "s-b", userId: "u-1", text: "hi", clientMsgId: "msg-2", mentions: [], queueWhenBusy: false, steer: false });

    expect(events).toEqual([
      listEvent,
      { type: "session.lifecycle", sessionId: "s-b", change: "created", summary: summary("s-b", "m-b") },
    ]);
    expect(clients.get("m-a")!.sent).toEqual([{ type: "session.attach", sessionId: "s-a", fromSeq: 0 }]);
    expect(clients.get("m-b")!.sent).toEqual([{ type: "session.input", sessionId: "s-b", userId: "u-1", text: "hi", clientMsgId: "msg-2", mentions: [], queueWhenBusy: false, steer: false }]);
  });

  /**
   * The defect: every member of a workspace saw a machine called `local` holding somebody else's
   * conversations. A daemon enrolled while it was already running goes on stamping its own work
   * `"local"` -- and so does the GUI when it spawns from the local context -- while the binding it
   * picked up at runtime publishes those sessions to the relay anyway. The claim is the daemon's;
   * the truth is which subscription the event arrived on.
   */
  it("restamps a summary's machine with the machine that sent it", async () => {
    const { transport, clients } = makeTransport();
    const events: DaemonEventMsg[] = [];
    transport.onEvent((event) => events.push(event));
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");

    clients.get("m-a")!.emit({
      type: "session.list.result",
      sessions: [summary("s-mirrored", "local"), summary("s-spawned", "m-a")],
    });
    clients.get("m-b")!.emit({
      type: "session.lifecycle",
      sessionId: "s-new",
      change: "created",
      summary: summary("s-new", "local"),
    });

    expect(events).toEqual([
      { type: "session.list.result", sessions: [summary("s-mirrored", "m-a"), summary("s-spawned", "m-a")] },
      { type: "session.lifecycle", sessionId: "s-new", change: "created", summary: summary("s-new", "m-b") },
    ]);
    // And the route follows the same attribution, so a command for the restamped session reaches the
    // machine that actually holds it rather than nothing at all.
    transport.send({ type: "session.attach", sessionId: "s-mirrored", fromSeq: 0 });
    expect(clients.get("m-a")!.sent.some((c) => c.type === "session.attach")).toBe(true);
  });

  /*
   * The channel that exists for the one frame nothing else can attribute: `session.list.result` with
   * an empty `sessions` array names no machine anywhere, so "answered with nothing" and "has not
   * answered" are byte-identical on `onEvent`. A reader deciding between a count and a spinner needs
   * them told apart, and only the pool can do it.
   */
  it("names the source machine on an event whose payload names nobody", async () => {
    const { transport, clients } = makeTransport();
    const attributed: [string, string][] = [];
    const unsubscribe = transport.onMachineEvent((machineId, event) => {
      attributed.push([machineId, event.type]);
    });
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");

    clients.get("m-a")!.emit({ type: "session.list.result", sessions: [] });
    clients.get("m-b")!.emit({ type: "session.list.result", sessions: [summary("s-b", "local")] });

    expect(attributed).toEqual([
      ["m-a", "session.list.result"],
      ["m-b", "session.list.result"],
    ]);

    unsubscribe();
    clients.get("m-a")!.emit({ type: "session.list.result", sessions: [] });
    expect(attributed).toHaveLength(2);
  });

  it("hands the attributed channel the restamped event, not the raw one", async () => {
    const { transport, clients } = makeTransport();
    const seen: DaemonEventMsg[] = [];
    transport.onMachineEvent((_machineId, event) => seen.push(event));
    await transport.addMachine("m-a");

    clients.get("m-a")!.emit({ type: "session.list.result", sessions: [summary("s-1", "local")] });

    // Both channels must agree about whose sessions these are; two answers would be the defect.
    expect(seen).toEqual([{ type: "session.list.result", sessions: [summary("s-1", "m-a")] }]);
  });

  it("leaves an event alone when every summary already names its own machine", async () => {
    const { transport, clients } = makeTransport();
    const events: DaemonEventMsg[] = [];
    transport.onEvent((event) => events.push(event));
    await transport.addMachine("m-a");

    // Identity, not equality: the copy is what costs, and the common case must not pay it.
    const listEvent: DaemonEventMsg = { type: "session.list.result", sessions: [summary("s-a", "m-a")] };
    clients.get("m-a")!.emit(listEvent);

    expect(events[0]).toBe(listEvent);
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
    transport.send({ type: "session.input", sessionId: "s-a", userId: "u-1", text: "ignored", clientMsgId: "msg-3", mentions: [], queueWhenBusy: false, steer: false });
    clients.get("m-a")!.emit({ type: "presence", sessionId: "s-a", viewers: [] });

    expect(transport.connectedMachines()).toEqual([]);
    expect(clients.get("m-a")!.closeCalls).toBe(1);
    expect(clients.get("m-b")!.closeCalls).toBe(1);
    expect(events).toEqual([{ type: "session.list.result", sessions: [summary("s-a", "m-a")] }]);
  });

  it("reports p2p only when every reporting client is p2p", async () => {
    const { transport } = makeInfoTransport({ "m-a": { mode: "p2p" }, "m-b": { mode: "p2p" } });
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");

    expect(transport.transportInfo()).toEqual({ mode: "p2p" });
  });

  it("reports relay for mixed paths and when idle", async () => {
    const { transport } = makeInfoTransport({ "m-a": { mode: "p2p" }, "m-b": { mode: "relay" } });
    const idleRelayOnly = makeInfoTransport({}, true).transport;

    expect(transport.transportInfo()).toEqual({ mode: "relay" });
    expect(idleRelayOnly.transportInfo()).toEqual({ mode: "relay", relayOnly: true });
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    expect(transport.transportInfo()).toEqual({ mode: "relay" });
  });

  it("reflects relay-only mode in aggregated transport info", async () => {
    const { transport } = makeInfoTransport({ "m-a": { mode: "p2p" } }, true);
    await transport.addMachine("m-a");

    expect(transport.transportInfo()).toEqual({ mode: "p2p", relayOnly: true });
  });

  it("routes a binary frame to the addressed machine and tags inbound frames with their source", async () => {
    const { transport, clients } = makeTransport();
    const frames: BinaryFrameMessage[] = [];
    transport.onBinary((frame) => frames.push(frame));
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");

    const payload = Uint8Array.from([1, 2, 3, 4]);
    expect(transport.sendBinary({ type: "fs.readFile.chunk", requestId: "r-1", machineId: "m-b" }, payload)).toBe(true);

    expect(clients.get("m-a")!.sentBinary).toEqual([]);
    expect(clients.get("m-b")!.sentBinary).toEqual([
      { header: { type: "fs.readFile.chunk", requestId: "r-1", machineId: "m-b" }, payload },
    ]);

    const back = Uint8Array.from([9, 9]);
    clients.get("m-b")!.emitBinary({ type: "fs.readFile.chunk", requestId: "r-1", final: true }, back);

    expect(frames).toEqual([
      { header: { type: "fs.readFile.chunk", requestId: "r-1", final: true, machineId: "m-b" }, payload: back },
    ]);
    // Passed through by reference: the pool routes, it does not reassemble or copy.
    expect(frames[0]!.payload).toBe(back);
  });

  it("attributes an inbound frame to the machine it arrived from, not to the header's claim", async () => {
    const { transport, clients } = makeTransport();
    const frames: BinaryFrameMessage[] = [];
    transport.onBinary((frame) => frames.push(frame));
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");

    const header = { type: "fs.readFile.chunk", requestId: "r-1", machineId: "m-b" };
    clients.get("m-a")!.emitBinary(header, Uint8Array.from([1]));

    expect(frames[0]!.header.machineId).toBe("m-a");
    expect(header.machineId).toBe("m-b"); // the sender's header object is not mutated
  });

  it("routes a session-scoped binary frame by the machine that owns the session", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    clients.get("m-b")!.emit({ type: "session.list.result", sessions: [summary("s-b", "m-b")] });

    const payload = Uint8Array.from([7]);
    expect(transport.sendBinary({ type: "fs.writeFile.chunk", requestId: "r-2", sessionId: "s-b" }, payload)).toBe(true);
    transport.send({ type: "binary.frame", header: { type: "fs.writeFile.chunk", requestId: "r-3", sessionId: "s-b" }, payloadB64: "" });

    expect(clients.get("m-b")!.sentBinary).toHaveLength(1);
    expect(clients.get("m-b")!.sent.some((c) => c.type === "binary.frame")).toBe(true);
    expect(clients.get("m-a")!.sentBinary).toEqual([]);
    expect(clients.get("m-a")!.sent.some((c) => c.type === "binary.frame")).toBe(false);
  });

  it("routes the session git reads by the machine that owns the session", async () => {
    // The three `vcs.*` commands carry a top-level `sessionId` and nothing else that names a
    // machine, so they must reach the `default:` arm — which looks the owning machine up from
    // `sessionMachine`. A command that fell to an arm of its own, or that grew a required
    // `machineId`, would silently go somewhere else or nowhere.
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    clients.get("m-b")!.emit({ type: "session.list.result", sessions: [summary("s-b", "m-b")] });

    for (const command of [
      { type: "vcs.summary" as const, requestId: "r-1", sessionId: "s-b" },
      { type: "vcs.diff" as const, requestId: "r-2", sessionId: "s-b", target: "worktree:a.ts" },
      { type: "vcs.remote" as const, requestId: "r-3", sessionId: "s-b" },
    ]) {
      expect(transport.send(command)).toBe(true);
    }

    // The pool's own handshake commands are on the same wire, so the assertion is on what the
    // three produced rather than on the whole array.
    const sent = clients.get("m-b")!.sent.map((c) => c.type).filter((type) => type.startsWith("vcs."));
    expect(sent).toEqual(["vcs.summary", "vcs.diff", "vcs.remote"]);
    expect(clients.get("m-a")!.sent.filter((c) => c.type.startsWith("vcs."))).toEqual([]);
  });

  /** `vcs.status` names a folder on one machine, so it goes there and nowhere else. */
  it("routes a root's VCS status by its machineId", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    expect(transport.send({ type: "vcs.status", requestId: "r-1", machineId: "m-b", root: "/work/cadre" })).toBe(true);
    expect(clients.get("m-b")!.sent.filter((c) => c.type === "vcs.status")).toHaveLength(1);
    expect(clients.get("m-a")!.sent.filter((c) => c.type === "vcs.status")).toEqual([]);
    expect(transport.send({ type: "vcs.status", requestId: "r-2", machineId: "gone", root: "/x" })).toBe(false);
  });

  it("refuses a binary frame for an unknown, unaddressed, or just-removed machine", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    const payload = Uint8Array.from([1]);

    expect(transport.sendBinary({ type: "fs.readFile.chunk", requestId: "r-1", machineId: "gone" }, payload)).toBe(false);
    // No machineId and no session route: nothing to address, so nothing is sent anywhere.
    expect(transport.sendBinary({ type: "fs.readFile.chunk", requestId: "r-2" }, payload)).toBe(false);
    expect(transport.sendBinary({ type: "fs.readFile.chunk", requestId: "r-3", sessionId: "nope" }, payload)).toBe(false);

    transport.removeMachine("m-a");
    expect(transport.sendBinary({ type: "fs.readFile.chunk", requestId: "r-4", machineId: "m-a" }, payload)).toBe(false);
    expect(clients.get("m-a")!.sentBinary).toEqual([]);
    // The removed machine's text route is gone too - one rule, both paths.
    transport.send({ type: "binary.frame", header: { type: "fs.readFile.chunk", requestId: "r-5", machineId: "m-a" }, payloadB64: "" });
    expect(clients.get("m-a")!.sent.some((c) => c.type === "binary.frame")).toBe(false);
  });

  it("releases binary subscriptions on removeMachine and on close", async () => {
    const { transport, clients } = makeTransport();
    const frames: BinaryFrameMessage[] = [];
    transport.onBinary((frame) => frames.push(frame));
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    expect(clients.get("m-a")!.subscriptionCount).toBe(4); // one event, one binary, one close, one reconnect

    transport.removeMachine("m-a");
    expect(clients.get("m-a")!.subscriptionCount).toBe(0);
    clients.get("m-a")!.emitBinary({ type: "fs.readFile.chunk", requestId: "r-1" }, Uint8Array.from([1]));
    expect(frames).toEqual([]);

    // Re-adding and removing repeatedly must not accumulate listeners on a fresh client.
    await transport.addMachine("m-a");
    transport.removeMachine("m-a");
    await transport.addMachine("m-a");
    expect(clients.get("m-a")!.subscriptionCount).toBe(4);

    await transport.close();
    expect(clients.get("m-a")!.subscriptionCount).toBe(0);
    expect(clients.get("m-b")!.subscriptionCount).toBe(0);
    clients.get("m-b")!.emitBinary({ type: "fs.readFile.chunk", requestId: "r-2" }, Uint8Array.from([2]));
    expect(frames).toEqual([]);
  });

  it("ignores a frame from a client that has since been replaced", async () => {
    // Unsubscribing does not retract a callback already in flight. Without an identity check the
    // superseded client's frame arrives stamped with the machine's own id, indistinguishable from
    // the replacement's - satisfying the wrong read, or corrupting one in progress.
    const { transport, clients } = makeTransport();
    const frames: BinaryFrameMessage[] = [];
    transport.onBinary((frame) => frames.push(frame));
    await transport.addMachine("m-a");
    const superseded = clients.get("m-a")!;
    // Keep its handler registered through the release, or this test proves nothing.
    superseded.lazyUnsubscribe = true;

    transport.removeMachine("m-a");
    await transport.addMachine("m-a");
    expect(clients.get("m-a")).not.toBe(superseded);

    // The old client emits anyway - a queued callback, or a transport whose unsubscribe is lazy.
    superseded.emitBinary({ type: "fs.readFile.chunk", requestId: "r-1", final: true }, Uint8Array.from([9]));
    expect(frames).toEqual([]);

    // The current client still delivers, so this is an identity check and not a dead route.
    clients.get("m-a")!.emitBinary({ type: "fs.readFile.chunk", requestId: "r-2", final: true }, Uint8Array.from([7]));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.header.machineId).toBe("m-a");
  });

  it("asks a pooled client whether it can receive, rather than reading its shape", async () => {
    // A transport can expose `onBinary` and still be unable to deliver - a nested pool with mixed
    // membership is exactly that. Answering from the shape reports a capability nobody has.
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    expect(transport.canReceiveBinary()).toBe(true);

    (clients.get("m-a") as unknown as { canReceiveBinary(): boolean }).canReceiveBinary = () => false;
    expect(transport.canReceiveBinary()).toBe(false);
  });

  it("drops the binary subscription when a machine fails to connect", async () => {
    const { transport, clients } = makeTransport(new Set(["denied"]));
    const frames: BinaryFrameMessage[] = [];
    transport.onBinary((frame) => frames.push(frame));

    await transport.addMachine("denied");

    const client = clients.get("denied")!;
    expect(client.subscriptionCount).toBe(0);
    client.emitBinary({ type: "fs.readFile.chunk", requestId: "r-1" }, Uint8Array.from([1]));
    expect(frames).toEqual([]);
    expect(transport.canReceiveBinary()).toBe(false);
  });

  it("reports the binary capability from the pooled clients, not from its own shape", async () => {
    const textOnly = new Map<string, TextOnlyClient>();
    const transport = new MultiMachineTransport({
      relayUrl: "http://relay.test",
      // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
      clientFactory: (machineId) => {
        if (machineId !== "text-only") return new FakeRelayClient(machineId);
        const client = new TextOnlyClient();
        textOnly.set(machineId, client);
        return client;
      },
    });

    // Empty pool: `onBinary` exists, but nothing is behind it yet.
    expect(transport.canReceiveBinary()).toBe(false);

    await transport.addMachine("m-a");
    expect(transport.canReceiveBinary()).toBe(true);

    await transport.addMachine("text-only");
    expect(transport.canReceiveBinary()).toBe(false);
    // A binary send to that machine reports failure rather than pretending, so the caller can fall
    // back to the `binary.frame` text command - which still routes.
    expect(transport.sendBinary({ type: "fs.readFile.chunk", requestId: "r-1", machineId: "text-only" }, Uint8Array.from([1]))).toBe(false);
    transport.send({ type: "binary.frame", header: { type: "fs.readFile.chunk", requestId: "r-1", machineId: "text-only" }, payloadB64: "" });
    expect(textOnly.get("text-only")!.sent.some((c) => c.type === "binary.frame")).toBe(true);

    transport.removeMachine("text-only");
    expect(transport.canReceiveBinary()).toBe(true);
  });

  it("unsubscribing one binary handler leaves the others delivering", async () => {
    const { transport, clients } = makeTransport();
    const first: BinaryFrameMessage[] = [];
    const second: BinaryFrameMessage[] = [];
    const off = transport.onBinary((frame) => first.push(frame));
    transport.onBinary((frame) => second.push(frame));
    await transport.addMachine("m-a");

    off();
    clients.get("m-a")!.emitBinary({ type: "fs.readFile.chunk", requestId: "r-1" }, Uint8Array.from([1]));

    expect(first).toEqual([]);
    expect(second).toHaveLength(1);
  });

  it("refuses local reply terminals even for a known remote session", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    clients.get("m-a")!.emit({ type: "session.list.result", sessions: [summary("s-a", "m-a")] });
    for (const client of clients.values()) client.sent.length = 0;
    const commands: ClientCommandMsg[] = [
      { type: "reply.command.run", runId: "run", sessionId: "s-a", sourceId: "message:1", command: "pwd" },
      { type: "reply.command.attach", runId: "run" },
      { type: "reply.command.detach", runId: "run" },
      { type: "reply.command.stop", runId: "run" },
      { type: "reply.command.input", runId: "run", dataB64: "eA==" },
      { type: "reply.command.resize", runId: "run", cols: 80, rows: 24 },
    ];
    for (const command of commands) expect(transport.send(command)).toBe(false);
    for (const client of clients.values()) expect(client.sent).toEqual([]);
  });

  // Local-daemon control has no meaning across a pool, and broadcasting daemon.shutdown would ask
  // every paired machine to stop its daemon. Dropping them is deliberate, not an oversight.
  it("drops local daemon control messages instead of broadcasting them", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("m-a");
    await transport.addMachine("m-b");
    for (const client of clients.values()) client.sent.length = 0;

    transport.send({ type: "daemon.info" });
    transport.send({ type: "daemon.shutdown" });

    for (const client of clients.values()) expect(client.sent).toEqual([]);
  });

  /**
   * The pool used to report a healthy connection for a fan-out that could reach nothing:
   * `connect()` resolves the instant it is called (machines join later), and nothing ever
   * contradicted it. The engine therefore showed "connected" for an all-failed or emptied pool.
   */
  describe("onReconnect and resume", () => {
    it("reports any member coming back by itself, and stops once that member is removed", async () => {
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      await transport.addMachine("m-b");
      let reconnects = 0;
      transport.onReconnect(() => { reconnects += 1; });

      clients.get("m-b")!.comeBack();
      expect(reconnects).toBe(1);

      const removed = clients.get("m-a")!;
      transport.removeMachine("m-a");
      removed.comeBack();
      expect(reconnects).toBe(1); // a member the pool let go no longer speaks for it
    });

    it("asks every member to check its connection", async () => {
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      await transport.addMachine("m-b");

      transport.resume();

      expect(clients.get("m-a")!.resumeCalls).toBe(1);
      expect(clients.get("m-b")!.resumeCalls).toBe(1);
    });
  });

  describe("onClose", () => {
    it("says the pool is closed when its last member's socket dies", async () => {
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      await transport.addMachine("m-b");
      const closes: { reason?: string }[] = [];
      transport.onClose((info) => closes.push(info));

      clients.get("m-a")!.die("machine a went away");
      // One of two is still reachable: a pool is connected while any member is.
      expect(closes).toEqual([]);
      expect(transport.connectedMachines()).toEqual(["m-b"]);

      clients.get("m-b")!.die("machine b went away");
      expect(closes).toEqual([{ reason: "machine b went away" }]);
      expect(transport.connectedMachines()).toEqual([]);
    });

    it("says so when every machine failed to connect", async () => {
      const { transport } = makeTransport(new Set(["m-a"]));
      const closes: { reason?: string }[] = [];
      transport.onClose((info) => closes.push(info));

      await transport.addMachine("m-a");

      expect(closes).toHaveLength(1);
      expect(closes[0]!.reason).toContain("m-a");
    });

    it("announces one outage through failed retries until a machine connects", async () => {
      const failures = new Set(["m-a"]);
      let now = 0;
      const { transport, clients, dials } = makeTransport(failures, { now: () => now });
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      for (let attempt = 0; attempt < 3; attempt += 1) {
        await transport.addMachine("m-a");
        now = transport.machineDialFailure("m-a")!.retryAfter;
      }
      expect(dials.get("m-a")).toBe(3);
      expect(closes).toHaveLength(1);

      failures.delete("m-a");
      await transport.addMachine("m-a");
      clients.get("m-a")!.die();
      expect(closes).toHaveLength(2);
    });

    it("does not call a pool that has never held a machine closed", async () => {
      // The boot state of every fan-out: `connect()` has resolved and the reconciler has not run
      // yet. Calling that closed would report an outage on every start - and invite the caller to
      // redial into a loop that can never terminate.
      const { transport } = makeTransport();
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      await transport.connect();

      expect(closes).toEqual([]);
    });

    it("a machine deliberately removed is not an outage", async () => {
      // `removeMachine` is the reconciler acting on a machine going offline. The caller already
      // knows; announcing a closed transport would tear down a pool it is still managing.
      const { transport } = makeTransport();
      await transport.addMachine("m-a");
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      transport.removeMachine("m-a");

      expect(closes).toEqual([]);
    });

    it("stays silent once the pool itself has been closed", async () => {
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      const client = clients.get("m-a")!;
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      await transport.close();
      client.die();

      expect(closes).toEqual([]);
    });

    it("reports a second outage after the pool refills", async () => {
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      clients.get("m-a")!.die();
      await transport.addMachine("m-b");
      clients.get("m-b")!.die();

      expect(closes).toHaveLength(2);
    });

    it("releases and closes a member that died, rather than merely forgetting it", async () => {
      // Dropping it from the maps alone leaves this pool's three subscriptions live on a dead
      // client with no disposer left to reach them - `removeMachine` and `close` both look the
      // disposer up by machine id - and leaves the client's own socket and retry timer running.
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      await transport.addMachine("m-b");
      const dead = clients.get("m-a")!;

      dead.die();

      expect(dead.subscriptionCount).toBe(0);
      expect(dead.closeCalls).toBe(1);
      // The surviving member is untouched.
      expect(clients.get("m-b")!.subscriptionCount).toBeGreaterThan(0);
      expect(clients.get("m-b")!.closeCalls).toBe(0);
    });

    it("refuses to take on machines once the pool is closed", async () => {
      // The fan-out reconciler runs off a store subscription and still holds a reference after the
      // engine has let the pool go: without this, a machine coming online during the backoff would
      // revive a transport nobody is reading from, beside the one the redial builds.
      const { transport, clients } = makeTransport();
      await transport.close();

      await transport.addMachine("m-a");

      expect(transport.connectedMachines()).toEqual([]);
      expect(clients.has("m-a")).toBe(false);
    });

    it("releases the close subscription with the rest when a machine is removed", async () => {
      const { transport, clients } = makeTransport();
      await transport.addMachine("m-a");
      const client = clients.get("m-a")!;
      expect(client.subscriptionCount).toBeGreaterThan(0);

      transport.removeMachine("m-a");

      expect(client.subscriptionCount).toBe(0);
    });
  });

  /**
   * A failed dial used to leave no trace at all: the `catch` swallowed it, so the caller re-queued
   * the machine on its very next store update - and the fan-out reconciler is subscribed to every
   * store update, transcript lines included. An unreachable-but-registry-online machine therefore
   * got a continuous HTTP challenge + verify + socket.io attempt for as long as an agent kept
   * talking, while nothing anywhere could say the machine was not reachable.
   */
  describe("dial failures", () => {
    /** A pool on a clock the test owns, with a 10 ms/40 ms backoff so the numbers are readable. */
    function makeBackoffTransport(failures: Set<string>) {
      let now = 1_000;
      const made = makeTransport(failures, {
        now: () => now,
        dialBackoff: { baseMs: 10, maxMs: 40 },
      });
      return { ...made, advance: (ms: number) => { now += ms; }, at: () => now };
    }

    it("declines to dial again while the backoff window is open", async () => {
      const { transport, dials, advance } = makeBackoffTransport(new Set(["m-a"]));

      await transport.addMachine("m-a");
      // What the reconciler does on the next transcript line, and the line after that.
      await transport.addMachine("m-a");
      advance(9);
      await transport.addMachine("m-a");

      expect(dials.get("m-a")).toBe(1);
      expect(transport.machineDialFailure("m-a")?.attempts).toBe(1);
    });

    it("widens the window with each consecutive failure, up to the cap", async () => {
      const { transport, advance, at } = makeBackoffTransport(new Set(["m-a"]));

      await transport.addMachine("m-a");
      expect(transport.machineDialFailure("m-a")!.retryAfter).toBe(at() + 10);

      advance(10);
      await transport.addMachine("m-a");
      expect(transport.machineDialFailure("m-a")!.retryAfter).toBe(at() + 20);

      advance(20);
      await transport.addMachine("m-a");
      expect(transport.machineDialFailure("m-a")!.retryAfter).toBe(at() + 40);

      // Capped: the fourth failure would otherwise ask for 80 ms.
      advance(40);
      await transport.addMachine("m-a");
      expect(transport.machineDialFailure("m-a")!.attempts).toBe(4);
      expect(transport.machineDialFailure("m-a")!.retryAfter).toBe(at() + 40);
    });

    it("dials again once the window has passed, and forgets the failure when the dial works", async () => {
      const failures = new Set(["m-a"]);
      const { transport, dials, advance } = makeBackoffTransport(failures);
      const changes: MachineDialChange[] = [];
      transport.onMachineDialChange((change) => changes.push(change));

      await transport.addMachine("m-a");
      failures.delete("m-a");
      advance(10);
      await transport.addMachine("m-a");

      expect(dials.get("m-a")).toBe(2);
      expect(transport.connectedMachines()).toEqual(["m-a"]);
      expect(transport.machineDialFailure("m-a")).toBeUndefined();
      expect(changes).toEqual([
        { machineId: "m-a", failure: expect.objectContaining({ attempts: 1, reason: "machine.join denied" }) },
        { machineId: "m-a" },
      ]);
    });

    it("reports why the machine could not be reached", async () => {
      const { transport } = makeBackoffTransport(new Set(["m-a"]));
      const changes: MachineDialChange[] = [];
      transport.onMachineDialChange((change) => changes.push(change));

      await transport.addMachine("m-a");

      expect(transport.machineDialFailures()).toEqual([
        { machineId: "m-a", attempts: 1, reason: "machine.join denied", retryAfter: 1_010 },
      ]);
      expect(changes).toHaveLength(1);
    });

    it("puts a member whose socket died into the window rather than re-dialling at once", async () => {
      // A daemon that accepts a socket and drops it is the same hot loop by another route: the dial
      // succeeded, so nothing recorded a failure, and the reconciler re-added it immediately.
      const { transport, clients, dials } = makeBackoffTransport(new Set());
      await transport.addMachine("m-a");

      clients.get("m-a")!.die("daemon restarted");
      await transport.addMachine("m-a");

      expect(dials.get("m-a")).toBe(1);
      expect(transport.machineDialFailure("m-a")?.reason).toBe("daemon restarted");
    });

    it("clears the window for a machine the caller removed", async () => {
      // `removeMachine` is the reconciler acting on a machine going offline. When it comes back the
      // registry says so, and holding it in a window it did not earn would delay the reconnect.
      const failures = new Set(["m-a"]);
      const { transport, dials } = makeBackoffTransport(failures);
      const changes: MachineDialChange[] = [];

      await transport.addMachine("m-a");
      transport.onMachineDialChange((change) => changes.push(change));
      transport.removeMachine("m-a");
      failures.delete("m-a");
      await transport.addMachine("m-a");

      expect(changes).toEqual([{ machineId: "m-a" }]);
      expect(dials.get("m-a")).toBe(2);
      expect(transport.connectedMachines()).toEqual(["m-a"]);
    });

    it("records a window when building the client throws, rather than rejecting", async () => {
      // `createClient` and `subscribe` used to sit outside the guard, so a throw from either - a
      // caller's `clientFactory`, a transport that refuses a subscription - rejected `addMachine`.
      // Every caller `void`s it, so that was an unhandled rejection *and* a machine with no window.
      const transport = new MultiMachineTransport({
        relayUrl: "http://relay.test",
        // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
        clientFactory: () => { throw new Error("no transport for this machine"); },
      });
      const changes: MachineDialChange[] = [];
      transport.onMachineDialChange((change) => changes.push(change));
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      await expect(transport.addMachine("m-a")).resolves.toBeUndefined();

      expect(transport.machineDialFailure("m-a")?.reason).toBe("no transport for this machine");
      expect(changes).toHaveLength(1);
      expect(closes).toHaveLength(1);
      expect(transport.connectedMachines()).toEqual([]);
    });

    it("releases earlier subscriptions and closes the client when the close subscription throws", async () => {
      const client = new FakeRelayClient("m-a");
      const subscribe = client.onEvent.bind(client);
      client.onEvent = (handler) => {
        const unsubscribe = subscribe(handler);
        return () => {
          unsubscribe();
          throw new Error("event cleanup failed");
        };
      };
      client.onClose = () => { throw new Error("cannot subscribe to close"); };
      const { transport } = makeTransport(new Set(), { clientFactory: () => client });

      await expect(transport.addMachine("m-a")).resolves.toBeUndefined();

      expect(transport.machineDialFailure("m-a")?.reason).toBe("cannot subscribe to close");
      expect(client.subscriptionCount).toBe(0);
      expect(client.closeCalls).toBe(1);
      expect(client.connectCalls).toBe(0);
    });

    it("does not restore readiness if the client closes while sending its hello", async () => {
      const client = new FakeRelayClient("m-a");
      client.send = () => client.die("connection ended during hello");
      const { transport } = makeTransport(new Set(), { clientFactory: () => client });

      await transport.addMachine("m-a");

      expect(transport.connectedMachines()).toEqual([]);
      expect(transport.machineReady("m-a")).toBe(false);
      expect(transport.machineDialFailure("m-a")?.reason).toBe("connection ended during hello");
    });

    it("says nothing about a dial whose machine was removed while it was in flight", async () => {
      // The removal is the caller's decision and it already knows. Recording the failure would mark
      // a machine that is simply gone as unreachable, and arm a retry for it.
      let refuse: (err: Error) => void = () => {};
      const client = new FakeRelayClient("m-a");
      client.connect = () => new Promise<void>((_resolve, reject) => { refuse = reject; });
      const transport = new MultiMachineTransport({
        relayUrl: "http://relay.test",
        // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
        clientFactory: () => client,
      });
      const changes: MachineDialChange[] = [];
      const closes: unknown[] = [];
      transport.onClose((info) => closes.push(info));

      const dial = transport.addMachine("m-a");
      transport.removeMachine("m-a");
      transport.onMachineDialChange((change) => changes.push(change));
      refuse(new Error("relay refused the join"));
      await dial;

      expect(transport.machineDialFailures()).toEqual([]);
      expect(changes).toEqual([]);
      // Nor is it an outage: the pool is empty because the caller emptied it.
      expect(closes).toEqual([]);
    });

    it("says nothing about a dial that lost its race with close()", async () => {
      let refuse: (err: Error) => void = () => {};
      const client = new FakeRelayClient("m-a");
      client.connect = () => new Promise<void>((_resolve, reject) => { refuse = reject; });
      const transport = new MultiMachineTransport({
        relayUrl: "http://relay.test",
        // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
        clientFactory: () => client,
      });

      const dial = transport.addMachine("m-a");
      await transport.close();
      refuse(new Error("relay refused the join"));
      await dial;

      // `close()` cleared the failures; a dial settling afterwards must not repopulate them.
      expect(transport.machineDialFailures()).toEqual([]);
    });

    it("stops claiming a machine is unreachable once the pool is closed", async () => {
      const { transport } = makeBackoffTransport(new Set(["m-a"]));
      await transport.addMachine("m-a");
      const changes: MachineDialChange[] = [];
      transport.onMachineDialChange((change) => changes.push(change));

      await transport.close();

      expect(changes).toEqual([{ machineId: "m-a" }]);
      expect(transport.machineDialFailures()).toEqual([]);
    });
  });

  /*
   * `clientFactory` is absent here on purpose: the pool's *default* branch is the one that ships,
   * and the callbacks it forwards are the only route by which a refused key reaches a person. A
   * fan-out client that carried them in its options and dropped them on the way to the pooled
   * client would look exactly like a working one until a machine answered 401.
   */
  describe("key-access reporting over a fan-out", () => {
    /** A relay socket that connects, acks every room join, and does nothing else. */
    function fakeSocket() {
      const emitter = new EventEmitter();
      return {
        on: (event: string, handler: (...args: never[]) => void) => { emitter.on(event, handler as (...args: unknown[]) => void); },
        once: (event: string, handler: (...args: never[]) => void) => { emitter.once(event, handler as (...args: unknown[]) => void); },
        off: (event: string, handler: (...args: never[]) => void) => { emitter.off(event, handler as (...args: unknown[]) => void); },
        emit: (event: string, _payload?: unknown, ack?: (result: never) => void) => {
          if (event === "room") ack?.({ ok: true } as never);
        },
        connect: () => undefined,
        disconnect: () => undefined,
        // The client subscribes to "connect" inside `connect()`, so the resolution has to land
        // after this turn of the loop rather than during construction.
        go: () => queueMicrotask(() => emitter.emit("connect")),
      };
    }

    function pool(keysStatus: number) {
      const failures: Array<{ machineId: string; status?: number; permanent: boolean }> = [];
      const restored: string[] = [];
      const sockets: Array<ReturnType<typeof fakeSocket>> = [];
      const transport = new MultiMachineTransport({
        relayUrl: "http://relay.test",
        // A real pair: `connect` signs the relay's nonce for real before it ever reaches `/keys`.
        identity: { userId: "u-1", ...generateSigningKeyPair() },
        fetchImpl: (async (url: string) => {
          if (String(url).endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }) };
          if (String(url).endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) };
          if (String(url).includes("/keys")) return { ok: keysStatus === 200, status: keysStatus, json: async () => [] };
          throw new Error(`unexpected fetch ${String(url)}`);
        }) as unknown as MultiMachineTransportOptions["fetchImpl"],
        socketFactory: ((): never => {
          const socket = fakeSocket();
          sockets.push(socket);
          socket.go();
          return socket as never;
        }) as unknown as MultiMachineTransportOptions["socketFactory"],
        // Signing is not what this is about, and the fake relay accepts anything.
        log: () => undefined,
        onKeyAccessFailure: (failure) => failures.push({ machineId: failure.machineId, status: failure.status, permanent: failure.permanent }),
        onKeyAccessRestored: (machineId) => restored.push(machineId),
      });
      return { transport, failures, restored };
    }

    it("names the machine whose keys were refused, from inside the pool", async () => {
      const p = pool(401);

      const dials: string[] = [];
      p.transport.onMachineDialChange((c) => { if (c.failure) dials.push(c.failure.reason); });
      await p.transport.addMachine("m-9");

      // The dial itself succeeded - which is precisely the trap: connected, joined, and unable to
      // decrypt anything. Only this callback distinguishes it from a working machine.
      expect(dials).toEqual([]);
      expect(p.transport.connectedMachines()).toContain("m-9");
      expect(p.failures).toEqual([{ machineId: "m-9", status: 401, permanent: true }]);
    });

    it("keeps a transient refusal marked retryable when it comes through the pool", async () => {
      const p = pool(503);

      await p.transport.addMachine("m-8");

      expect(p.failures).toEqual([{ machineId: "m-8", status: 503, permanent: false }]);
    });
  });
});

const projectFixture = (projectId: string) => ({
  projectId, machineId: "untrusted-payload-id", name: projectId, path: `/work/${projectId}`,
  health: "ok" as const, vcs: { kind: "git", refKind: "branch", capabilities: {
    isolation: "worktree" as const, branches: true, stage: true, fileStatus: true,
    aheadBehind: true, merge: true, needsConnection: false,
  } },
});
const worktreeFixture = (worktreeId: string, projectId = "p") => ({
  worktreeId, projectId, path: `/work/${worktreeId}`, ref: "main", isPrimary: true,
  status: { state: "clean" as const, changedFiles: 0 },
});

describe("project command ownership", () => {
  it("attributes projects from older daemons to the binding that delivered them", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("binding");
    const seen: DaemonEventMsg[] = [];
    transport.onEvent((event) => seen.push(event));
    const project = projectFixture("p");
    clients.get("binding")!.emit({ type: "project.list.result", projects: [project] });
    clients.get("binding")!.emit({ type: "project.lifecycle", change: "added", project });
    const expected = { ...project, machineId: "binding" };
    expect(seen).toEqual([
      { type: "project.list.result", projects: [expected] },
      { type: "project.lifecycle", change: "added", project: expected },
    ]);
    await transport.close();
  });

  it("learns the sender before forwarding project events and never broadcasts project writes", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("local"); await transport.addMachine("other");
    const local = clients.get("local")!; const other = clients.get("other")!;
    local.sent.length = 0; other.sent.length = 0;
    transport.onEvent((event) => {
      if (event.type === "project.lifecycle") transport.send({ type: "worktree.list", projectId: event.project.projectId });
    });
    local.emit({ type: "project.lifecycle", change: "added", project: projectFixture("p") });
    for (const command of [
      { type: "project.reconnect", projectId: "p" },
      { type: "project.remove", projectId: "p" },
      { type: "worktree.create", projectId: "p", ref: "feature" },
    ] satisfies ClientCommandMsg[]) expect(transport.send(command)).toBe(true);
    expect(local.sent).toHaveLength(4);
    expect(other.sent).toEqual([]);
    expect(transport.send({ type: "worktree.list", projectId: "unknown" })).toBe(false);
    expect(other.sent).toEqual([]);
    await transport.close();
  });

  it("routes worktree commands and forgets removed or replaced records", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("local"); await transport.addMachine("other");
    const local = clients.get("local")!; const other = clients.get("other")!;
    local.emit({ type: "project.list.result", projects: [projectFixture("p")] });
    local.emit({ type: "worktree.list.result", projectId: "p", worktrees: [worktreeFixture("w")] });
    local.sent.length = 0; other.sent.length = 0;
    for (const command of [
      { type: "worktree.remove", worktreeId: "w" },
      { type: "worktree.merge", worktreeId: "w" },
      { type: "worktree.openReview", worktreeId: "w" },
    ] satisfies ClientCommandMsg[]) expect(transport.send(command)).toBe(true);
    expect(local.sent).toHaveLength(3); expect(other.sent).toEqual([]);
    local.emit({ type: "worktree.list.result", projectId: "p", worktrees: [] });
    expect(transport.send({ type: "worktree.remove", worktreeId: "w" })).toBe(false);
    local.emit({ type: "worktree.lifecycle", change: "created", worktree: worktreeFixture("w") });
    expect(transport.send({ type: "worktree.openReview", worktreeId: "w" })).toBe(true);
    local.emit({ type: "project.list.result", projects: [] });
    expect(transport.send({ type: "worktree.list", projectId: "p" })).toBe(false);
    expect(transport.send({ type: "worktree.remove", worktreeId: "w" })).toBe(false);
    await transport.close();
  });

  /*
    **The correlation and the force flag survive routing** (#1138).

    A worktree lives on the project's machine, and the client addresses it through the *pool*: it knows
    a project id and a worktree id, never a machine. So the two fields this feature added to the wire
    are only useful if they pass through the router untouched — and they are the two that decide
    whether a form can settle and whether uncommitted files are destroyed, so a router that dropped
    either would fail silently.
  */
  it("carries requestId, base and force to the owning machine unchanged", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("local"); await transport.addMachine("other");
    const local = clients.get("local")!; const other = clients.get("other")!;
    local.emit({ type: "project.list.result", projects: [projectFixture("p")] });
    local.emit({ type: "worktree.list.result", projectId: "p", worktrees: [worktreeFixture("w")] });
    local.sent.length = 0; other.sent.length = 0;

    expect(transport.send({ type: "worktree.create", projectId: "p", ref: "feat/x", base: "main", requestId: "r-1" })).toBe(true);
    expect(transport.send({ type: "worktree.remove", worktreeId: "w", deleteRef: true, force: true, requestId: "r-2" })).toBe(true);
    expect(local.sent).toEqual([
      { type: "worktree.create", projectId: "p", ref: "feat/x", base: "main", requestId: "r-1" },
      { type: "worktree.remove", worktreeId: "w", deleteRef: true, force: true, requestId: "r-2" },
    ]);
    expect(other.sent).toEqual([]);
    await transport.close();
  });

  it("drops stale routes when a machine disconnects or a project is removed", async () => {
    const { transport, clients } = makeTransport();
    await transport.addMachine("local"); await transport.addMachine("other");
    const local = clients.get("local")!;
    local.emit({ type: "project.lifecycle", change: "added", project: projectFixture("p") });
    local.emit({ type: "worktree.lifecycle", change: "created", worktree: worktreeFixture("w") });
    local.emit({ type: "project.lifecycle", change: "removed", project: projectFixture("p") });
    expect(transport.send({ type: "worktree.openReview", worktreeId: "w" })).toBe(false);
    local.emit({ type: "project.lifecycle", change: "added", project: projectFixture("p") });
    transport.removeMachine("local");
    expect(transport.send({ type: "worktree.list", projectId: "p" })).toBe(false);
    await transport.addMachine("local");
    const redialed = clients.get("local")!;
    expect(redialed.sent).toContainEqual({ type: "project.list" });
    redialed.emit({ type: "project.list.result", projects: [projectFixture("p")] });
    expect(transport.send({ type: "worktree.list", projectId: "p" })).toBe(true);
    await transport.close();
  });

  /**
   * A factory that answers for **one** machine and leaves the rest to the pool.
   *
   * The shape the offline mode needs: the box the user is sitting at is dialled over loopback while
   * every other member stays a `RelayTransportClient`. A factory obliged to answer for every machine
   * would have to build relay clients itself, duplicating the option plumbing in `createClient` and
   * drifting from it.
   */
  it("falls through to the default client when the factory declines", async () => {
    const asked: string[] = [];
    const mine = new FakeRelayClient("m-mine");
    const transport = new MultiMachineTransport({
      relayUrl: "http://relay.test",
      identity: { userId: "u-1", ...generateSigningKeyPair() },
      clientHello: { userId: "u-1", name: "User One" },
      clientFactory: (machineId) => {
        asked.push(machineId);
        return machineId === "m-mine" ? mine : undefined;
      },
      // The declined machine reaches the real `RelayTransportClient`, whose challenge fails against
      // this relay - and a *recorded dial failure* is the only proof it was really built rather
      // than skipped. `connectedMachines()` alone cannot tell those apart.
      fetchImpl: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as MultiMachineTransportOptions["fetchImpl"],
      log: () => undefined,
    });

    await transport.addMachine("m-mine");
    await transport.addMachine("m-theirs");

    expect(asked).toEqual(["m-mine", "m-theirs"]);
    expect(transport.connectedMachines()).toEqual(["m-mine"]);
    expect(mine.sent).toContainEqual(expect.objectContaining({
      type: "client.hello",
      userId: "u-1",
      name: "User One",
      protocolVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      supportedContributionKinds: expect.arrayContaining(["editor", "panelSection", "panelView"]),
    }));
    expect(transport.machineDialFailure("m-theirs")).toBeDefined();
    await transport.close();
  });

  it("stops retrying and skips remaining machines when the relay permanently refuses the credential (#203 §F)", async () => {
    let now = 1_000;
    const dialAttempts: string[] = [];
    const changes: MachineDialChange[] = [];
    const transport = new MultiMachineTransport({
      relayUrl: "https://relay.example",
      identity: { userId: "u-1", ...generateSigningKeyPair() },
      now: () => now,
      clientFactory: (machineId) => {
        dialAttempts.push(machineId);
        const client = new FakeRelayClient(machineId);
        client.connect = async () => {
          throw new RelayCredentialRefusedError("device-revoked", "https://relay.example");
        };
        return client;
      },
    });
    transport.onMachineDialChange((c) => changes.push(c));

    await transport.addMachine("m-a");
    const failureA = transport.machineDialFailure("m-a");
    expect(failureA?.final).toBe(true);
    expect(failureA?.retryAfter).toBe(Number.POSITIVE_INFINITY);

    // Even hours later, addMachine must not redial the revoked credential.
    now += 60 * 60 * 1_000;
    await transport.addMachine("m-a");
    expect(dialAttempts).toEqual(["m-a"]);

    // Subsequent machines in the same pool are marked final immediately without hitting the network.
    await transport.addMachine("m-b");
    expect(dialAttempts).toEqual(["m-a"]);
    const failureB = transport.machineDialFailure("m-b");
    expect(failureB?.final).toBe(true);
    expect(failureB?.retryAfter).toBe(Number.POSITIVE_INFINITY);
    expect(changes.map((c) => c.machineId)).toEqual(["m-a", "m-b"]);

    await transport.close();
  });
});
