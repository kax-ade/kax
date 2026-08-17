import { describe, expect, it } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, Role, ShellErrorMsg, ShellOpenedMsg } from "@cadre/protocol";
import { ClientCommand } from "@cadre/protocol";
import type { BinaryFrameHeaderMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import type { ShellHandle } from "../adapter/index.js";
import { ShellManager } from "./manager.js";
import type { ShellRequester } from "./authorizer.js";

/**
 * A shell process, faked at the `ShellHandle` seam.
 *
 * Only the *process* is fake. Everything above it — the bridge, the ring, the coalescer, the
 * authorization, the limits — is the shipping code, which is the half these tests are about. A real
 * shell is driven in `shell.live.test.ts`.
 */
function fakeShell(overrides: { pid?: number; shell?: string } = {}) {
  let cols = 80;
  let rows = 24;
  const listeners: ((chunk: Uint8Array) => void)[] = [];
  const exits: ((e: { exitCode: number; signal?: number }) => void)[] = [];
  const state = {
    written: [] as string[],
    closed: 0,
    /** `true` for each forced close, `false` for each graceful one. See `ShellHandle.close`. */
    closedForce: [] as boolean[],
    resizedTo: undefined as { cols: number; rows: number } | undefined,
    emit(text: string) { for (const listener of [...listeners]) listener(new Uint8Array(Buffer.from(text, "utf8"))); },
    exit(code = 0) { for (const listener of [...exits]) listener({ exitCode: code }); },
  };
  const handle: ShellHandle = {
    pid: overrides.pid ?? 1234,
    shell: overrides.shell ?? "/bin/sh",
    channel: {
      get cols() { return cols; },
      get rows() { return rows; },
      pid: overrides.pid ?? 1234,
      onData(listener) {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
      write(data) { state.written.push(Buffer.from(data).toString("utf8")); },
      resize(nextCols, nextRows) { cols = nextCols; rows = nextRows; state.resizedTo = { cols: nextCols, rows: nextRows }; },
    },
    onExit(listener) { exits.push(listener); },
    close(options = {}) {
      state.closed += 1;
      state.closedForce.push(options.force === true);
    },
  };
  return { handle, state };
}

interface Conn {
  ctx: ReplyContext;
  events: DaemonEventMsg[];
  binary: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[];
  last<T extends DaemonEventMsg["type"]>(type: T): Extract<DaemonEventMsg, { type: T }> | undefined;
  errors(): ShellErrorMsg[];
}

/**
 * A connection, spelled the way one of the three transports would spell it.
 *
 * - `direct` — the loopback WebSocket: a random connection id and `local: true`, which
 *   `TransportServer` sets from the accepted socket's peer address.
 * - `direct-remote` — the same server with a peer that is *not* loopback. Unreachable while the
 *   server binds 127.0.0.1, and checked anyway because that bind address is one option away from
 *   changing.
 * - `relay` / `webrtc` — `RelayForwarder.replyContextFor` mints `relay:<machine>:<sender>` for both,
 *   and neither sets `local`.
 */
function conn(
  kind: "direct" | "direct-remote" | "relay" | "webrtc",
  userId: string,
  options: { rawBinary?: boolean } = {},
): Conn {
  const events: DaemonEventMsg[] = [];
  const binary: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
  const connectionId = kind === "relay"
    ? `relay:m-1:${userId}`
    : kind === "webrtc"
      ? `relay:m-1:${userId}`
      : `ws-${userId}-${Math.random().toString(16).slice(2)}`;
  const ctx: ReplyContext = {
    connectionId,
    identity: { userId, name: userId },
    ...(kind === "direct" ? { local: true } : kind === "direct-remote" ? { local: false } : {}),
    reply: (event) => events.push(event),
    replyBinary: (header, payload) => binary.push({ header, payload }),
    ...(options.rawBinary === true ? { rawBinary: true } : {}),
  };
  return {
    ctx,
    events,
    binary,
    last: (type) => [...events].reverse().find((e) => e.type === type) as never,
    errors: () => events.filter((e): e is ShellErrorMsg => e.type === "shell.error"),
  };
}

function makeManager(options: {
  roleFor?: (requester: ShellRequester) => Role | undefined;
  isElevated?: () => boolean;
  shells?: { handle: ShellHandle; state: ReturnType<typeof fakeShell>["state"] }[];
  limits?: ConstructorParameters<typeof ShellManager>[0]["limits"];
  onSpawn?: (index: number) => void;
  /** Leave the coalescing window on, for the one test that is about ordering around a flush. */
  coalesce?: boolean;
} = {}) {
  const spawned: ReturnType<typeof fakeShell>[] = [];
  const retired: { terminalId: string; reason: string; retainedBytes: number }[] = [];
  let ids = 0;
  const manager = new ShellManager({
    onRetired: (info) => retired.push(info),
    roleFor: options.roleFor ?? (() => "owner"),
    isElevated: options.isElevated ?? (() => false),
    newId: () => `t-${++ids}`,
    now: () => "2026-08-12T00:00:00.000Z",
    nowMs: () => 1_000_000,
    defaultCwd: () => "/work",
    // Every `p-*` is a project this daemon has, except the one named to prove an unknown one is
    // refused rather than counted.
    cwdForProject: (projectId) => (projectId === "p-nope" ? undefined : `/work/${projectId}`),
    // No coalescing window by default: a test that had to wait 8 ms for every byte would be
    // measuring the scheduler rather than the fan-out. The window itself is covered in
    // `pty/bridge.test.ts`.
    ...(options.coalesce === true ? {} : { coalesceMs: 0 }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    spawn: () => {
      options.onSpawn?.(spawned.length);
      const next = options.shells?.[spawned.length] ?? fakeShell({ pid: 1000 + spawned.length });
      spawned.push(next as ReturnType<typeof fakeShell>);
      return next.handle;
    },
  });
  return { manager, spawned, retired };
}

/** Every shell command, addressed at one terminal — the list §8 says must all be refused. */
function everyOperation(terminalId: string): ClientCommandMsg[] {
  const target = { kind: "shell", terminalId } as const;
  return [
    { type: "shell.open" },
    { type: "shell.list" },
    { type: "shell.attach", target },
    { type: "shell.detach", target },
    { type: "shell.input", target, dataB64: "aGk=" },
    { type: "shell.resize", target, cols: 100, rows: 30 },
    { type: "shell.snapshot", target },
    { type: "shell.claim", target },
    { type: "shell.close", target },
  ];
}

function openOn(manager: ShellManager, c: Conn, command: Partial<{ projectId: string; cwd: string }> = {}): string {
  manager.handle({ type: "shell.open", requestId: "r-1", ...command }, c.ctx);
  const opened = c.last("shell.opened") as ShellOpenedMsg | undefined;
  if (opened === undefined) throw new Error(`open refused: ${c.errors().map((e) => e.message).join("; ")}`);
  return opened.terminal.terminalId;
}

const outputs = (c: Conn): string[] =>
  c.events.filter((e) => e.type === "shell.output").map((e) => Buffer.from((e as { dataB64: string }).dataB64, "base64").toString("utf8"));

describe("a shell terminal, end to end through the manager", () => {
  it("opens, takes input, streams output back, resizes and closes", () => {
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c, { cwd: "/work/repo", projectId: "p-1" });
    const target = { kind: "shell", terminalId } as const;

    manager.handle({ type: "shell.attach", target }, c.ctx);
    expect(c.last("shell.snapshot")).toMatchObject({ terminalId, cols: 80, rows: 24 });

    manager.handle({ type: "shell.input", target, dataB64: Buffer.from("echo hi\r").toString("base64") }, c.ctx);
    expect(spawned[0]!.state.written).toEqual(["echo hi\r"]);

    spawned[0]!.state.emit("hi\r\n");
    expect(outputs(c)).toEqual(["hi\r\n"]);

    manager.handle({ type: "shell.resize", target, cols: 120, rows: 40 }, c.ctx);
    expect(spawned[0]!.state.resizedTo).toEqual({ cols: 120, rows: 40 });
    // Everyone watching is told, because every other view is letterboxing against a screen that
    // just changed shape.
    expect(c.last("shell.snapshot")).toMatchObject({ cols: 120, rows: 40 });

    manager.handle({ type: "shell.list" }, c.ctx);
    expect(c.last("shell.list.result")).toMatchObject({
      terminals: [{ terminalId, cwd: "/work/repo", projectId: "p-1", cols: 120, rows: 40, controlling: true }],
    });

    manager.handle({ type: "shell.close", target }, c.ctx);
    expect(c.last("shell.closed")).toMatchObject({ terminalId, reason: "closed" });
    expect(spawned[0]!.state.closed).toBe(1);
    expect(manager.count).toBe(0);
  });

  it("keeps several at once without mixing their output", () => {
    // The failure this is about: a shell arriving as `undefined` in a session-keyed map, so two
    // terminals share one bridge entry and one's bytes land on the other's screen (§3).
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    const first = openOn(manager, c);
    const second = openOn(manager, c);
    expect(first).not.toBe(second);

    const a = conn("direct", "u-1");
    const b = conn("direct", "u-1");
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId: first } }, a.ctx);
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId: second } }, b.ctx);
    spawned[0]!.state.emit("FIRST");
    spawned[1]!.state.emit("SECOND");

    expect(outputs(a)).toEqual(["FIRST"]);
    expect(outputs(b)).toEqual(["SECOND"]);
    expect(a.events.filter((e) => e.type === "shell.output").every((e) => (e as { terminalId: string }).terminalId === first)).toBe(true);
    expect(b.events.filter((e) => e.type === "shell.output").every((e) => (e as { terminalId: string }).terminalId === second)).toBe(true);
  });

  it("binds a binary frame to the terminal it was negotiated for, and never to a session", () => {
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1", { rawBinary: true });
    const first = openOn(manager, c);
    const second = openOn(manager, c);
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId: first }, binary: true }, c.ctx);
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId: second }, binary: true }, c.ctx);
    spawned[0]!.state.emit("A");
    spawned[1]!.state.emit("B");

    // Each attach answers with its terminal's snapshot (empty here — nothing had been written yet)
    // before that terminal's deltas, and both are bound to the same stream id.
    expect(c.binary.map((f) => [f.header.type, f.header.requestId, Buffer.from(f.payload).toString()])).toEqual([
      ["shell.snapshot", `shell:${first}`, ""],
      ["shell.snapshot", `shell:${second}`, ""],
      ["shell.output", `shell:${first}`, "A"],
      ["shell.output", `shell:${second}`, "B"],
    ]);
    // `sessionId` is the relay's routing scope. A sessionless stream carrying one would be routed by
    // somebody else's session membership.
    expect(c.binary.every((f) => f.header.sessionId === undefined)).toBe(true);
  });

  it("reports activity on its own channel, never as a session's", () => {
    // §6: a shell's activity must not be able to enter session bookkeeping. Structural rather than
    // remembered — the message is not the shape a session consumer accepts.
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    openOn(manager, c);
    spawned[0]!.state.emit("working");
    expect(c.events.some((e) => e.type === "shell.activity")).toBe(true);
    expect(c.events.some((e) => e.type === "pty.activity")).toBe(false);
    expect(c.events.some((e) => e.type === "turn")).toBe(false);
    expect(c.events.some((e) => e.type === "session.event")).toBe(false);
  });
});

describe("§8: a remote owner is refused, over every transport", () => {
  it.each(["direct-remote", "relay", "webrtc"] as const)("refuses an owner arriving over %s", (kind) => {
    // The whole point of role and locality being independent: this principal *is* the owner. What it
    // is not is on this machine.
    const { manager } = makeManager({ roleFor: () => "owner" });
    const c = conn(kind, "u-1");
    manager.handle({ type: "shell.open" }, c.ctx);
    expect(c.last("shell.opened")).toBeUndefined();
    expect(c.errors()[0]?.message).toContain("local-only");
    expect(manager.count).toBe(0);
  });

  it("refuses a remote owner every operation, not only open", () => {
    const { manager } = makeManager();
    const local = conn("direct", "u-1");
    const terminalId = openOn(manager, local);
    for (const kind of ["direct-remote", "relay", "webrtc"] as const) {
      for (const command of everyOperation(terminalId)) {
        const c = conn(kind, "u-1");
        manager.handle(command, c.ctx);
        expect(c.errors()[0]?.message, `${kind} ${command.type}`).toContain("local-only");
        expect(c.events.some((e) => e.type !== "shell.error"), `${kind} ${command.type}`).toBe(false);
      }
    }
    // And the terminal it could not reach is untouched.
    expect(manager.count).toBe(1);
  });
});

describe("§8: every operation is refused for an unauthorized principal, not just open", () => {
  it.each(["collaborator", "observer", undefined] as const)("refuses a local %s", (role) => {
    const { manager } = makeManager({
      roleFor: (requester) => (requester.identity?.userId === "owner" ? "owner" : role),
    });
    const owner = conn("direct", "owner");
    const terminalId = openOn(manager, owner);
    for (const command of everyOperation(terminalId)) {
      const c = conn("direct", "agent");
      manager.handle(command, c.ctx);
      expect(c.errors()[0]?.message, command.type).toContain("role does not permit");
      expect(c.events.length, command.type).toBe(1);
    }
    expect(manager.count).toBe(1);
  });

  it("refuses an anonymous caller: an absent principal cannot own anything", () => {
    const { manager } = makeManager();
    const c = conn("direct", "u-1");
    delete (c.ctx as { identity?: unknown }).identity;
    manager.handle({ type: "shell.open" }, c.ctx);
    expect(c.errors()[0]?.message).toContain("client.hello");
  });

  it("refuses everything while cadred is elevated", () => {
    // §4: elevation is refused rather than handled. Every operation, so an already-open terminal
    // from a de-escalated moment cannot be driven either.
    const { manager } = makeManager({ isElevated: () => true });
    for (const command of everyOperation("t-1")) {
      const c = conn("direct", "u-1");
      manager.handle(command, c.ctx);
      expect(c.errors()[0]?.message, command.type).toContain("elevated");
    }
  });

  it("refuses another owner-role principal's terminal, and says only 'no such terminal'", () => {
    // A terminal id is an address, not a capability. And the refusal must not distinguish
    // "does not exist" from "not yours", or it is an enumeration oracle.
    const { manager } = makeManager({ roleFor: () => "owner" });
    const alice = conn("direct", "alice");
    const terminalId = openOn(manager, alice);
    const bob = conn("direct", "bob");
    // `shell.close` is excluded here and checked immediately below: it must *not* refuse, because a
    // refusal that distinguishes "not yours" from "gone" is the same oracle by a different route.
    const addressed = everyOperation(terminalId)
      .filter((c) => c.type !== "shell.open" && c.type !== "shell.list" && c.type !== "shell.close");
    for (const command of addressed) {
      const c = conn("direct", "bob");
      manager.handle(command, c.ctx);
      expect(c.errors()[0]?.message, command.type).toBe("no such terminal");
    }
    // `close` answers identically for "gone" and for "not yours". Idempotency that distinguished
    // them would be an oracle: a caller would learn which ids exist by watching which are refused.
    manager.handle({ type: "shell.close", target: { kind: "shell", terminalId: "t-does-not-exist" } }, bob.ctx);
    const missing = bob.last("shell.closed");
    const notMine = conn("direct", "bob");
    manager.handle({ type: "shell.close", target: { kind: "shell", terminalId } }, notMine.ctx);
    expect(notMine.events).toEqual([{ ...missing, terminalId }]);
    expect(notMine.errors()).toEqual([]);
    // Bob's list is his own, and it does not mention Alice's terminal.
    manager.handle({ type: "shell.list" }, bob.ctx);
    expect(bob.last("shell.list.result")).toMatchObject({ terminals: [] });
    expect(manager.count).toBe(1);
  });

  it("stops delivering output the moment a role is withdrawn, not at the next command", () => {
    // §4 puts *delivery* inside the authorization boundary. A subscription established while
    // authorized would otherwise keep streaming for the life of the socket.
    let role: Role | undefined = "owner";
    const { manager, spawned } = makeManager({ roleFor: () => role });
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId } }, c.ctx);
    spawned[0]!.state.emit("before");
    role = "observer";
    spawned[0]!.state.emit("after");
    expect(outputs(c)).toEqual(["before"]);
  });

  it("refuses a cross-kind or mixed address before any lookup", () => {
    // Enforced by the schema, which is what "before any lookup" means: these never reach the
    // manager at all, because `decodeClientCommand` does not produce them.
    const { manager } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    for (const target of [
      { kind: "agent", sessionId: "s-1" },
      { kind: "shell", terminalId, sessionId: "s-1" },
      { terminalId },
      {},
    ]) {
      expect(ClientCommand.safeParse({ type: "shell.input", target, dataB64: "" }).success).toBe(false);
    }
    void manager;
  });
});

describe("writer arbitration is explicit (§6)", () => {
  it("gives the keyboard to the opener and refuses a second view until it claims", () => {
    const { manager, spawned } = makeManager();
    const first = conn("direct", "u-1");
    const terminalId = openOn(manager, first);
    const target = { kind: "shell", terminalId } as const;
    const second = conn("direct", "u-1");
    manager.handle({ type: "shell.attach", target }, second.ctx);
    expect(second.last("shell.writer")).toMatchObject({ controlling: false });

    manager.handle({ type: "shell.input", target, dataB64: Buffer.from("x").toString("base64") }, second.ctx);
    expect(second.errors()[0]?.message).toContain("another view holds");
    manager.handle({ type: "shell.resize", target, cols: 10, rows: 10 }, second.ctx);
    expect(second.errors()[1]?.message).toContain("another view holds");
    expect(spawned[0]!.state.written).toEqual([]);
    expect(spawned[0]!.state.resizedTo).toBeUndefined();

    manager.handle({ type: "shell.claim", target }, second.ctx);
    expect(second.last("shell.writer")).toMatchObject({ controlling: true });
    expect(first.last("shell.writer")).toMatchObject({ controlling: false });
    manager.handle({ type: "shell.input", target, dataB64: Buffer.from("x").toString("base64") }, second.ctx);
    expect(spawned[0]!.state.written).toEqual(["x"]);
  });

  it("never touches the agent turn lease, and refuses when nobody holds the keyboard", () => {
    const { manager } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    const target = { kind: "shell", terminalId } as const;
    manager.onDisconnect(c.ctx.connectionId);
    const back = conn("direct", "u-1");
    manager.handle({ type: "shell.input", target, dataB64: "aGk=" }, back.ctx);
    expect(back.errors()[0]?.message).toContain("no view holds");
    expect(back.events.some((e) => e.type === "turn")).toBe(false);
  });
});

describe("ownership is by principal, not by connection (§4)", () => {
  it("survives the opening connection going away, and the same principal finds it again", () => {
    const { manager } = makeManager();
    const opener = conn("direct", "u-1");
    const terminalId = openOn(manager, opener);
    manager.onDisconnect(opener.ctx.connectionId);
    expect(manager.count).toBe(1);

    // A reload: a brand-new connection, same principal.
    const reloaded = conn("direct", "u-1");
    manager.handle({ type: "shell.list" }, reloaded.ctx);
    expect(reloaded.last("shell.list.result")).toMatchObject({ terminals: [{ terminalId }] });
    // And the keyboard is free, rather than held by a socket that no longer exists.
    manager.handle({ type: "shell.claim", target: { kind: "shell", terminalId } }, reloaded.ctx);
    expect(reloaded.last("shell.writer")).toMatchObject({ controlling: true });
  });
});

describe("limits and containment (§5)", () => {
  it("holds the per-principal cap against opens arriving in one tick", () => {
    // Atomic because nothing between the count and the insert is asynchronous — see `open`.
    const { manager } = makeManager({ limits: { perPrincipal: 3, openBurst: 100 } });
    const c = conn("direct", "u-1");
    for (let i = 0; i < 10; i += 1) manager.handle({ type: "shell.open" }, c.ctx);
    expect(manager.count).toBe(3);
    expect(c.errors().at(-1)?.message).toContain("3 terminals open");
  });

  it("holds the per-project cap beneath the per-principal one", () => {
    const { manager } = makeManager({ limits: { perPrincipal: 8, perProject: 2, openBurst: 100 } });
    const c = conn("direct", "u-1");
    for (let i = 0; i < 4; i += 1) manager.handle({ type: "shell.open", projectId: "p-1" }, c.ctx);
    expect(manager.count).toBe(2);
    // A different project still has room, which is what makes this a *per-project* cap.
    manager.handle({ type: "shell.open", projectId: "p-2" }, c.ctx);
    expect(manager.count).toBe(3);
  });

  it("holds the global cap across principals", () => {
    // Individually bounded rings are collectively unbounded: a per-principal cap alone multiplies by
    // however many principals exist.
    const { manager } = makeManager({ limits: { perPrincipal: 4, global: 5, openBurst: 100 } });
    for (const userId of ["u-1", "u-2", "u-3"]) {
      const c = conn("direct", userId);
      for (let i = 0; i < 4; i += 1) manager.handle({ type: "shell.open" }, c.ctx);
    }
    expect(manager.count).toBe(5);
  });

  it("rate-limits opens even under the count caps", () => {
    const { manager } = makeManager({ limits: { perPrincipal: 100, global: 100, openBurst: 3 } });
    const c = conn("direct", "u-1");
    for (let i = 0; i < 6; i += 1) manager.handle({ type: "shell.open" }, c.ctx);
    expect(manager.count).toBe(3);
    expect(c.errors().at(-1)?.message).toContain("too many terminals opened just now");
  });

  it("reaps a natural exit exactly as an explicit close does", () => {
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    spawned[0]!.state.exit(3);
    expect(c.last("shell.closed")).toMatchObject({ terminalId, reason: "exited", exitCode: 3 });
    expect(manager.count).toBe(0);
    expect(spawned[0]!.state.closed).toBe(1);
  });

  it("is idempotent on close, including a close that races the shell exiting", () => {
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    const target = { kind: "shell", terminalId } as const;
    manager.handle({ type: "shell.close", target }, c.ctx);
    manager.handle({ type: "shell.close", target }, c.ctx);
    spawned[0]!.state.exit(0);
    expect(c.errors()).toEqual([]);
    expect(c.events.filter((e) => e.type === "shell.closed")).toHaveLength(2);
    expect(spawned[0]!.state.closed).toBe(1);
  });

  it("kills every shell when the daemon stops", async () => {
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    openOn(manager, c);
    openOn(manager, c);
    await manager.stopAll();
    expect(manager.count).toBe(0);
    expect(spawned.map((s) => s.state.closed)).toEqual([1, 1]);
    expect(c.events.filter((e) => e.type === "shell.closed").every((e) => (e as { reason: string }).reason === "daemon-stopping")).toBe(true);
  });

  it("refuses to open once the daemon is stopping", async () => {
    const { manager } = makeManager();
    const c = conn("direct", "u-1");
    await manager.stopAll();
    manager.handle({ type: "shell.open" }, c.ctx);
    expect(c.errors()[0]?.message).toContain("shutting down");
  });

  it("reports a spawn failure rather than throwing out of the command", () => {
    const manager = new ShellManager({
      roleFor: () => "owner",
      isElevated: () => false,
      spawn: () => { throw new Error("node-pty is not installed"); },
    });
    const c = conn("direct", "u-1");
    manager.handle({ type: "shell.open", requestId: "r-9" }, c.ctx);
    expect(c.errors()[0]).toMatchObject({ requestId: "r-9" });
    expect(c.errors()[0]?.message).toContain("node-pty is not installed");
  });
});

describe("the ring holds secrets (§7)", () => {
  it("clears the retained bytes on close, and never reuses the terminal id", () => {
    const { manager, spawned, retired } = makeManager();
    const c = conn("direct", "u-1");
    const first = openOn(manager, c);
    spawned[0]!.state.emit("export TOKEN=sk-secret\r\n");
    manager.handle({ type: "shell.close", target: { kind: "shell", terminalId: first } }, c.ctx);
    // Measured, not asserted by argument: "nobody holds a reference to it any more" is a statement
    // about this process's object graph rather than about what is in its heap.
    expect(retired).toEqual([{ terminalId: first, reason: "closed", retainedBytes: 0 }]);

    // The id is gone with it, so a later `shell.snapshot` naming it is refused rather than answered.
    const after = conn("direct", "u-1");
    manager.handle({ type: "shell.snapshot", target: { kind: "shell", terminalId: first } }, after.ctx);
    expect(after.errors()[0]?.message).toBe("no such terminal");
    const second = openOn(manager, c);
    expect(second).not.toBe(first);
  });

  it("refuses replay after revocation, and drops what it was holding", () => {
    const { manager, spawned, retired } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId } }, c.ctx);
    spawned[0]!.state.emit("export TOKEN=sk-secret\r\n");

    manager.revoke("u-1");
    expect(c.last("shell.closed")).toMatchObject({ reason: "revoked" });
    // §7: cleared on revocation as well as on close. A role that is taken away has to take the
    // retained output with it, or regaining access hands back the pre-revocation screen.
    expect(retired).toEqual([{ terminalId, reason: "revoked", retainedBytes: 0 }]);
    const back = conn("direct", "u-1");
    manager.handle({ type: "shell.snapshot", target: { kind: "shell", terminalId } }, back.ctx);
    expect(back.errors()[0]?.message).toBe("no such terminal");
    expect(back.events.some((e) => e.type === "shell.snapshot")).toBe(false);
    expect(spawned[0]!.state.closed).toBe(1);
  });

  it("replays only to the principal that was authorized when the bytes were captured", () => {
    const { manager, spawned } = makeManager({ roleFor: () => "owner" });
    const alice = conn("direct", "alice");
    const terminalId = openOn(manager, alice);
    spawned[0]!.state.emit("secret");
    const bob = conn("direct", "bob");
    manager.handle({ type: "shell.snapshot", target: { kind: "shell", terminalId } }, bob.ctx);
    expect(bob.events.some((e) => e.type === "shell.snapshot")).toBe(false);
    manager.handle({ type: "shell.snapshot", target: { kind: "shell", terminalId } }, alice.ctx);
    expect(alice.last("shell.snapshot")).toBeDefined();
  });
});

describe("the fixes an independent review asked for", () => {
  it("counts the per-project cap across principals, not per principal", () => {
    // A per-project cap that stopped at the caller's own terminals would be a second per-principal
    // cap wearing a project's name: two principals sharing a machine could open twice the number a
    // user reads as the limit.
    const { manager } = makeManager({
      roleFor: () => "owner",
      limits: { perPrincipal: 8, perProject: 2, openBurst: 100 },
    });
    const alice = conn("direct", "alice");
    const bob = conn("direct", "bob");
    manager.handle({ type: "shell.open", projectId: "p-1" }, alice.ctx);
    manager.handle({ type: "shell.open", projectId: "p-1" }, bob.ctx);
    manager.handle({ type: "shell.open", projectId: "p-1" }, alice.ctx);
    expect(manager.count).toBe(2);
    expect(alice.errors().at(-1)?.message).toContain("this project already has 2");
  });

  it("spends a rate token on an open that failed, not only on one that worked", () => {
    // The one case with no other bound: a caller whose every open fails adds nothing to the count
    // caps, so nothing else would ever engage.
    let ids = 0;
    const manager = new ShellManager({
      roleFor: () => "owner",
      isElevated: () => false,
      newId: () => `t-${++ids}`,
      nowMs: () => 1_000_000,
      limits: { openBurst: 3 },
      spawn: () => { throw new Error("no node-pty here"); },
    });
    const c = conn("direct", "u-1");
    for (let i = 0; i < 6; i += 1) manager.handle({ type: "shell.open" }, c.ctx);
    expect(c.errors().filter((e) => e.message.includes("no node-pty here"))).toHaveLength(3);
    expect(c.errors().at(-1)?.message).toContain("too many terminals opened just now");
  });

  it("refuses a project this daemon does not have, rather than counting it", () => {
    // `projectId` is what the per-project cap counts against and it arrives from the client, so an
    // unchecked one is a cap a caller opts out of by inventing a project per terminal.
    const { manager } = makeManager();
    const c = conn("direct", "u-1");
    manager.handle({ type: "shell.open", projectId: "p-nope" }, c.ctx);
    expect(c.errors()[0]?.message).toContain("no project p-nope");
    expect(manager.count).toBe(0);
  });

  it("delivers the last of the output before it says the terminal closed", () => {
    // A client is entitled to tear its panel down the instant it sees `shell.closed`, so bytes that
    // arrive afterwards land on a view that has gone.
    const { manager, spawned } = makeManager({ coalesce: true });
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    manager.handle({ type: "shell.attach", target: { kind: "shell", terminalId } }, c.ctx);
    spawned[0]!.state.emit("first");   // sent immediately, opens the coalescing window
    spawned[0]!.state.emit("last line"); // held by the window
    manager.handle({ type: "shell.close", target: { kind: "shell", terminalId } }, c.ctx);
    const types = c.events.map((e) => e.type);
    const lastOutput = types.lastIndexOf("shell.output");
    expect(types.indexOf("shell.closed")).toBeGreaterThan(lastOutput);
    expect(outputs(c).join("")).toContain("last line");
  });

  it("kills forcefully when the daemon is stopping, because escalation is a timer", () => {
    // A process about to exit cannot promise to still be here when a 2 s escalation fires.
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    openOn(manager, c);
    void manager.stopAll();
    expect(spawned[0]!.state.closedForce).toEqual([true]);
  });

  it("closes gracefully when a user closes one panel", () => {
    const { manager, spawned } = makeManager();
    const c = conn("direct", "u-1");
    const terminalId = openOn(manager, c);
    manager.handle({ type: "shell.close", target: { kind: "shell", terminalId } }, c.ctx);
    expect(spawned[0]!.state.closedForce).toEqual([false]);
  });
});
