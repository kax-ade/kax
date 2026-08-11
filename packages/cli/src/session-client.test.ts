import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "@cadre/adapter";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { TransportClient } from "@cadre/transport";
import { runSession } from "./session-client.js";

const flush = () => new Promise((r) => setTimeout(r, 10));

function fakeClient() {
  const sent: ClientCommandMsg[] = [];
  let handler: ((e: DaemonEventMsg) => void) | undefined;
  const client = {
    async connect() {},
    send(command: ClientCommandMsg) { sent.push(command); },
    onEvent(h: (e: DaemonEventMsg) => void) { handler = h; return () => { handler = undefined; }; },
    async close() {},
  } as unknown as TransportClient;
  return { client, sent, emit: (e: DaemonEventMsg) => handler?.(e) };
}

function spawned(sessionId: string): DaemonEventMsg {
  return { type: "session.event", sessionId, seq: 0, ts: "T", event: { kind: "status", data: { phase: "spawned" } } };
}
function text(sessionId: string, t: string): DaemonEventMsg {
  return { type: "session.event", sessionId, seq: 1, ts: "T", event: { kind: "assistant_text", data: { text: t } } };
}
function perm(sessionId: string, requestId: string): DaemonEventMsg {
  return { type: "session.event", sessionId, seq: 2, ts: "T", event: { kind: "permission_request", data: { requestId, tool: "Bash" } } };
}

describe("runSession", () => {
  it("sends spawn, captures sessionId, renders text, routes input", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const out: string[] = [];
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: ".", adapterId: "fake" },
      permissions: "allow", userId: "u", name: "cli", lock: false, stdout: (l) => out.push(l), stderr: () => {}, input,
    });
    await flush();
    expect(sent[1]).toEqual({ type: "session.spawn", machineId: "cli", vendor: "claude", cwd: ".", args: { adapterId: "fake" } });

    emit(spawned("s-1"));
    emit(text("s-1", "hi"));
    await flush();
    expect(out).toContain("hi");

    input.push("hello");
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toEqual({
      type: "session.input", sessionId: "s-1", userId: "u", text: "hello", clientMsgId: "u-0",
    });

    input.close();
    await done;
  });

  it("carries the binding's model and endpoint into session.spawn args", async () => {
    const { client, sent } = fakeClient();
    const run = runSession({
      client,
      start: { mode: "spawn", vendor: "claude", cwd: ".", model: "opus", endpoint: "https://p.test" },
      permissions: "allow", userId: "u", name: "cli", lock: false,
      stdout: () => {}, stderr: () => {}, input: (async function* () {})(),
    });
    await run;
    expect(sent.find((c) => c.type === "session.spawn")).toMatchObject({
      args: { model: "opus", endpoint: "https://p.test" },
    });
  });

  it("buffers input that arrives before the spawned status", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "allow", userId: "u", name: "cli", lock: false,
      stdout: () => {}, stderr: () => {}, input,
    });
    await flush();
    input.push("early");
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toBeUndefined(); // buffered
    emit(spawned("s-9"));
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toEqual({
      type: "session.input", sessionId: "s-9", userId: "u", text: "early", clientMsgId: "u-0",
    });
    input.close();
    await done;
  });

  it("attaches to a known session, routes input immediately, and answers permission prompts", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const errs: string[] = [];
    const done = runSession({
      client,
      start: { mode: "attach", sessionId: "s-existing" },
      permissions: "prompt",
      userId: "u",
      name: "cli",
      lock: false,
      stdout: () => {},
      stderr: (l) => errs.push(l),
      input,
    });
    await flush();

    expect(sent[0]).toEqual({ type: "client.hello", userId: "u", name: "cli" });
    expect(sent[1]).toEqual({ type: "session.attach", sessionId: "s-existing", fromSeq: 0 });
    expect(sent.some((c) => c.type === "session.spawn")).toBe(false);

    input.push("hello");
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toEqual({
      type: "session.input", sessionId: "s-existing", userId: "u", text: "hello", clientMsgId: "u-0",
    });

    emit(perm("s-existing", "r-attach"));
    await flush();
    expect(errs.some((l) => l.includes("approve?"))).toBe(true);
    input.push("yes");
    await flush();
    expect(sent.find((c) => c.type === "permission.decision")).toEqual({
      type: "permission.decision", sessionId: "s-existing", requestId: "r-attach", userId: "u", decision: "allow", scope: "once",
    });

    input.close();
    await done;
  });

  it("auto-allows and auto-denies permission requests per policy", async () => {
    for (const policy of ["allow", "deny"] as const) {
      const { client, sent, emit } = fakeClient();
      const input = new AsyncEventQueue<string>();
      const done = runSession({
        client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: policy, userId: "u", name: "cli", lock: false,
        stdout: () => {}, stderr: () => {}, input,
      });
      await flush();
      emit(spawned("s-1"));
      emit(perm("s-1", "r-1"));
      await flush();
      expect(sent.find((c) => c.type === "permission.decision")).toEqual({
        type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u", decision: policy, scope: "once",
      });
      input.close();
      await done;
    }
  });

  it("prompt policy consumes the next input line as the answer", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const errs: string[] = [];
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "prompt", userId: "u", name: "cli", lock: false,
      stdout: () => {}, stderr: (l) => errs.push(l), input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(perm("s-1", "r-1"));
    await flush();
    expect(errs.some((l) => l.includes("approve?"))).toBe(true);
    input.push("y");
    await flush();
    expect(sent.find((c) => c.type === "permission.decision")).toEqual({
      type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u", decision: "allow", scope: "once",
    });
    // the "y" line was consumed as the answer, not sent as session input
    expect(sent.find((c) => c.type === "session.input")).toBeUndefined();
    input.close();
    await done;
  });

  /**
   * **A withdrawn request must take the y/N back, or the next thing typed answers a dead prompt.**
   *
   * `--permissions prompt` parks the *next input line* as the answer. When the gate's deadline
   * refuses the call, that parked handler is still armed: the user's next message - a message, most
   * likely, since they have given up waiting - would be eaten as a decision, sent as a
   * `permission.decision`, and refused by the daemon for an id that is no longer pending. The
   * message is gone and nothing explains where it went.
   */
  it("takes the y/N prompt back when the request is withdrawn, and says so", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const errs: string[] = [];
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "prompt", userId: "u", name: "cli", lock: false,
      stdout: () => {}, stderr: (l) => errs.push(l), input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(perm("s-1", "r-1"));
    await flush();
    expect(errs.some((l) => l.includes("approve?"))).toBe(true);

    emit({
      type: "session.event", sessionId: "s-1", seq: 3, ts: "T",
      event: {
        kind: "permission_withdrawn",
        data: { requestId: "r-1", cause: "expired", reason: "nobody answered within 600s, so Bash was refused" },
      },
    });
    await flush();
    expect(errs.some((l) => l.includes("withdrawn") && l.includes("nobody answered within 600s"))).toBe(true);

    // The next line is the user's message again, not an answer to a question that no longer exists.
    input.push("y");
    await flush();
    expect(sent.find((c) => c.type === "permission.decision")).toBeUndefined();
    expect(sent.find((c) => c.type === "session.input")).toMatchObject({ text: "y" });
    input.close();
    await done;
  });

  it("prompt policy sends deny when the answer is 'n'", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "prompt", userId: "u", name: "cli", lock: false,
      stdout: () => {}, stderr: () => {}, input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(perm("s-1", "r-2"));
    await flush();
    input.push("n");
    await flush();
    expect(sent.find((c) => c.type === "permission.decision")).toEqual({
      type: "permission.decision", sessionId: "s-1", requestId: "r-2", userId: "u", decision: "deny", scope: "once",
    });
    input.close();
    await done;
  });

  it("unsubscribes even when connect() rejects", async () => {
    const out: string[] = [];
    let handler: ((e: DaemonEventMsg) => void) | undefined;
    const badClient = {
      async connect() { throw new Error("refused"); },
      send(_command: ClientCommandMsg) {},
      onEvent(h: (e: DaemonEventMsg) => void) { handler = h; return () => { handler = undefined; }; },
      async close() {},
    } as unknown as TransportClient;

    const input = new AsyncEventQueue<string>();
    await expect(
      runSession({
        client: badClient,
        start: { mode: "spawn", vendor: "claude", cwd: "." },
        permissions: "allow",
        userId: "u",
        name: "cli",
        lock: false,
        stdout: (l) => out.push(l),
        stderr: () => {},
        input,
      })
    ).rejects.toThrow("refused");

    // handler must have been cleared by unsubscribe()
    // emitting an event after rejection must not reach stdout
    handler?.({ type: "session.event", sessionId: "s-1", seq: 0, ts: "T", event: { kind: "assistant_text", data: { text: "leaked" } } });
    expect(out).toHaveLength(0);
  });
});

describe("runSession identity", () => {
  it("sends client.hello with the provided name before spawning", async () => {
    const sent: ClientCommandMsg[] = [];
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: () => () => {},
      send: (c: ClientCommandMsg) => sent.push(c),
    } as unknown as TransportClient;

    async function* noInput(): AsyncIterable<string> {}

    await runSession({
      client,
      start: { mode: "spawn", vendor: "claude", cwd: "." },
      permissions: "deny",
      userId: "u-1",
      name: "Alice",
      lock: false,
      stdout: () => {},
      stderr: () => {},
      input: noInput(),
    });

    expect(sent[0]).toEqual({ type: "client.hello", userId: "u-1", name: "Alice" });
    expect(sent[1]?.type).toBe("session.spawn");
  });
});

describe("runSession lock", () => {
  it("acquires the turn on spawn and releases on exit when lock is set", async () => {
    const sent: ClientCommandMsg[] = [];
    let emit: ((e: DaemonEventMsg) => void) | undefined;
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: (h: (e: DaemonEventMsg) => void) => {
        emit = h;
        return () => {};
      },
      send: (c: ClientCommandMsg) => sent.push(c),
    } as unknown as TransportClient;

    // Gate input so it only ends AFTER we've emitted the spawned event — this makes
    // "acquire happens before release" deterministic rather than timing-dependent.
    let endInput!: () => void;
    const inputDone = new Promise<void>((r) => {
      endInput = r;
    });
    async function* gatedInput(): AsyncIterable<string> {
      await inputDone;
    }

    const run = runSession({
      client,
      start: { mode: "spawn", vendor: "claude", cwd: "." },
      permissions: "deny",
      userId: "u-1",
      name: "Alice",
      lock: true,
      stdout: () => {},
      stderr: () => {},
      input: gatedInput(),
    });

    // Let connect + client.hello + spawn run, then report the session spawned.
    await new Promise((r) => setTimeout(r, 0));
    emit?.({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "T",
      event: { kind: "status", data: { phase: "spawned" } },
    });
    await new Promise((r) => setTimeout(r, 0)); // let the spawned handler send turn.acquire
    endInput(); // now input ends → finally → turn.release
    await run;

    expect(sent.some((c) => c.type === "turn.acquire" && c.sessionId === "s-1")).toBe(true);
    expect(sent.some((c) => c.type === "turn.release" && c.sessionId === "s-1")).toBe(true);
  });

  it("sends no turn commands without lock", async () => {
    const sent: ClientCommandMsg[] = [];
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: () => () => {},
      send: (c: ClientCommandMsg) => sent.push(c),
    } as unknown as TransportClient;
    async function* noInput(): AsyncIterable<string> {}
    await runSession({
      client,
      start: { mode: "spawn", vendor: "claude", cwd: "." },
      permissions: "deny",
      userId: "u-1",
      name: "Alice",
      lock: false,
      stdout: () => {},
      stderr: () => {},
      input: noInput(),
    });
    expect(sent.some((c) => c.type === "turn.acquire" || c.type === "turn.release")).toBe(false);
  });
});

describe("runSession approval audit", () => {
  it("prints who decided on an approval_resolved event", async () => {
    const out: string[] = [];
    let emit: ((e: DaemonEventMsg) => void) | undefined;
    const client = {
      connect: async () => {},
      close: async () => {},
      onEvent: (h: (e: DaemonEventMsg) => void) => {
        emit = h;
        return () => {};
      },
      send: () => {},
    } as unknown as TransportClient;

    let endInput!: () => void;
    const inputDone = new Promise<void>((r) => {
      endInput = r;
    });
    async function* gatedInput(): AsyncIterable<string> {
      await inputDone;
    }

    const run = runSession({
      client,
      start: { mode: "spawn", vendor: "claude", cwd: "." },
      permissions: "deny",
      userId: "u-1",
      name: "Alice",
      lock: false,
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(l),
      input: gatedInput(),
    });

    await new Promise((r) => setTimeout(r, 0));
    emit?.({
      type: "session.event",
      sessionId: "s-1",
      seq: 1,
      ts: "T",
      event: { kind: "approval_resolved", data: { requestId: "r-1", userId: "u-2", name: "Bob", decision: "allow", scope: "once" } },
    });
    endInput();
    await run;

    expect(out.some((l) => l.includes("Bob") && /approved/i.test(l))).toBe(true);
  });

  it("says nothing about its own decision", async () => {
    const { client, emit } = fakeClient();
    const out: string[] = [];
    const input = new AsyncEventQueue<string>();
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "allow",
      userId: "u-1", name: "Alice", lock: false, stdout: (l) => out.push(l), stderr: (l) => out.push(l), input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(perm("s-1", "r-1")); // auto-allowed by the `allow` policy
    emit({
      type: "session.event", sessionId: "s-1", seq: 3, ts: "T",
      event: { kind: "approval_resolved", data: { requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once" } },
    });
    await flush();
    // The run already knows: it made the decision itself a moment ago.
    expect(out.some((l) => /approved/i.test(l))).toBe(false);
    input.close();
    await done;
  });
});

describe("runSession turn reporting", () => {
  const turn = (holder: { userId: string; name: string } | null): DaemonEventMsg =>
    ({ type: "turn", sessionId: "s-1", holder, expiresAt: holder === null ? null : "2026-01-01T00:00:00.000Z" });

  it("reports turn changes when locking", async () => {
    const { client, emit } = fakeClient();
    const errs: string[] = [];
    const input = new AsyncEventQueue<string>();
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "allow",
      userId: "u-1", name: "Alice", lock: true, stdout: () => {}, stderr: (l) => errs.push(l), input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(turn({ userId: "u-2", name: "Bob" }));
    await flush();
    expect(errs.some((l) => l.includes("Bob"))).toBe(true);
    input.close();
    await done;
  });

  it("stays quiet about a lock it is not playing for", async () => {
    const { client, emit } = fakeClient();
    const errs: string[] = [];
    const input = new AsyncEventQueue<string>();
    const done = runSession({
      client, start: { mode: "spawn", vendor: "claude", cwd: "." }, permissions: "allow",
      userId: "u-1", name: "Alice", lock: false, stdout: () => {}, stderr: (l) => errs.push(l), input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(turn({ userId: "u-2", name: "Bob" }));
    emit(turn(null));
    await flush();
    expect(errs.filter((l) => l.includes("🔑"))).toEqual([]);
    input.close();
    await done;
  });
});
