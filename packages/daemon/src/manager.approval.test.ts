import { describe, it, expect } from "vitest";
import { AsyncEventQueue, FakeAdapter } from "./adapter/index.js";
import type { AgentAdapter, NormalizedEvent } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((r) => setTimeout(r, 10));
function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}
function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}
function resolvedEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "approval_resolved");
}

function errorEvents(out: DaemonEventMsg[]) {
  return out.filter((e) => e.type === "session.event" && e.event.kind === "error");
}

/**
 * A session whose agent has two outstanding permission requests, `r-1` and `r-2`.
 *
 * Scripted deliberately: a decision is only recorded for a request the agent actually raised, so a
 * harness that spawned an empty session would let every test below pass against a manager that
 * accepted any `requestId` at all — which is precisely the hole these tests are meant to fence.
 */
async function managerWithSession(): Promise<{ mgr: SessionManager; out: DaemonEventMsg[] }> {
  const fake = new FakeAdapter({
    scripted: [
      { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
      { kind: "permission_request", data: { requestId: "r-2", tool: "Write" } },
    ],
    // The agent stays alive, because every test below answers one of those requests. A fake that
    // closed its stream would be an agent that exited holding them, and the daemon withdraws a
    // departed agent's questions rather than letting a decision be recorded against nothing.
    keepOpen: true,
  });
  const registry = new AdapterRegistry();
  registry.register(fake);
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
  mgr.onEvent((e) => out.push(e));
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
  await flush();
  return { mgr, out };
}

describe("SessionManager approval attribution", () => {
  it("emits an attributed approval_resolved using ctx identity", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && ev.event.data).toEqual({
      requestId: "r-1", userId: "u-1", name: "Alice", decision: "allow", scope: "once",
    });
  });

  it("falls back to the command userId as the name when no identity is present", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-2", userId: "u-9", decision: "deny", scope: "once" },
      ctxFor("c-9"),
    );
    await flush();
    const ev = resolvedEvents(out).at(-1);
    expect(ev?.type === "session.event" && ev.event.data).toEqual({
      requestId: "r-2", userId: "u-9", name: "u-9", decision: "deny", scope: "once",
    });
  });
});

describe("SessionManager approval request validation", () => {
  it("refuses a decision for a requestId the agent never raised, and records no audit entry", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "made-up", userId: "u-1", decision: "allow", scope: "once" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    await flush();
    // No attributed audit record for a question nobody asked.
    expect(resolvedEvents(out)).toHaveLength(0);
    const refusal = errorEvents(replies).at(-1);
    expect(refusal?.type === "session.event" && (refusal.event.data as { message: string }).message)
      .toContain("no permission request made-up is awaiting a decision");
  });

  it("refuses a *second* decision on a resolved requestId silently (no error, no second audit entry)", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    const ctx: ReplyContext = { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) };
    const decide = { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" } as const;
    mgr.handle(decide, ctx);
    await flush();
    replies.length = 0;
    mgr.handle(decide, ctx);
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    // A double-click is not an error: the caller already saw the approval_resolved it is repeating.
    expect(errorEvents(replies)).toHaveLength(0);
  });

});

/**
 * **A scope the agent cannot keep is refused, not quietly downgraded.**
 *
 * `scope: "session"` means "allow, and stop asking". Only `codex-app-server` can do that (the
 * vendor's `acceptForSession`); the Claude SDK's `canUseTool` and the `pty` adapter's `PreToolUse`
 * hook have nowhere to put it. It used to be accepted anyway: the tool call was allowed *once*, and
 * `approval_resolved` recorded `scope: "session"` — an audit entry asserting a standing rule that
 * was never applied, and a user who would be asked again on the next call with no explanation.
 */
describe("SessionManager approval scope", () => {
  it("refuses scope \"session\" for an agent that cannot persist a rule, and records nothing", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "session" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("cannot persist an approval rule");
    // Named the way out, rather than only the refusal.
    expect(JSON.stringify(replies)).toContain('Resend with scope');
    expect(resolvedEvents(out)).toEqual([]);

    // ...and the request is untouched, so the resend the message asks for works.
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    await mgr.stopAll();
  });

  /**
   * The refusal is for a request that is *open*. Told to resend, a caller whose id was withdrawn,
   * expired or already decided would resend and be refused again for the real reason — so the
   * message would have pointed them at a door that is not there. Found by review.
   */
  it("leaves an unknown requestId to the path that can explain it", async () => {
    const { mgr, out } = await managerWithSession();
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-never", userId: "u-1", decision: "allow", scope: "session" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("no permission request r-never is awaiting a decision");
    expect(JSON.stringify(replies)).not.toContain("cannot persist an approval rule");
    expect(resolvedEvents(out)).toEqual([]);
    await mgr.stopAll();
  });

  /** An agent that *can* keep it is unaffected — the fence is on the capability, not on the value. */
  it("accepts scope \"session\" from an agent that persists rules", async () => {
    const fake = new FakeAdapter({
      scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
      keepOpen: true,
      sessionScopedApprovals: true,
    });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "session" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    expect(fake.decisions).toEqual([{ requestId: "r-1", decision: "allow", scope: "session" }]);
    await mgr.stopAll();
  });
});

/**
 * **The no-identity rule is enforced, not merely intended.**
 *
 * `Session.emitEvent` validates nothing — no event kind is parsed on the way out — so "a withdrawal
 * never names anybody" was true only because every emitter in this repo happens to write the right
 * shape. That is a convention, and the design's whole claim is an *invariant*: a withdrawal must
 * stay distinguishable from a decision for as long as the record exists, and the record is the seq
 * stream, the replay ring and the archive. Found by review.
 */
describe("SessionManager narrowing a withdrawal from an agent", () => {
  it("strips an identity an adapter put on a permission_withdrawn", async () => {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    const adapter: AgentAdapter = {
      id: "rogue",
      vendor: "claude",
      capabilities: { interactiveApprovals: true },
      async start() {
        return {
          events: queue,
          async send() {},
          async respondPermission() {},
          async stop() { queue.close(); },
        };
      },
    };
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "rogue" } });
    await flush();
    queue.push({
      kind: "permission_withdrawn",
      data: {
        requestId: "r-1", cause: "expired", reason: "nobody answered",
        userId: "u-ghost", name: "Nobody At All", decision: "allow", scope: "session",
      },
    });
    await flush();
    const withdrawn = out.filter((e) => e.type === "session.event" && e.event.kind === "permission_withdrawn");
    expect(withdrawn).toHaveLength(1);
    const data = withdrawn[0]!.type === "session.event" ? withdrawn[0]!.event.data as Record<string, unknown> : {};
    expect(data).toEqual({ requestId: "r-1", cause: "expired", reason: "nobody answered" });
    // What reaches the wire is what reaches the archive, so the assertion is on the emitted event.
    expect(JSON.stringify(withdrawn)).not.toContain("u-ghost");
    expect(JSON.stringify(withdrawn)).not.toContain("decision");
    await mgr.stopAll();
  });
});

describe("SessionManager approval idempotency", () => {
  it("ignores a second decision for the same requestId (no duplicate approval_resolved)", async () => {
    const { mgr, out } = await managerWithSession();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-2", decision: "deny", scope: "once" },
      ctxFor("c-2", { userId: "u-2", name: "Bob" }),
    );
    await flush();
    const resolved = resolvedEvents(out);
    expect(resolved.length).toBe(1);
    expect(resolved[0]?.type === "session.event" && (resolved[0].event.data as { name: string }).name).toBe("Alice");
  });
});

/**
 * **The agent goes away with a question open — the general case of the same defect.**
 *
 * A `pty` gate's expiry was where this was found, but the shape is not specific to `pty` or to
 * deadlines: an SDK query that is aborted, a CLI that crashes, a person typing `/exit` in the TUI
 * all leave a `permission_request` on every attached screen with an Allow button under it and
 * nothing left that could act on a click. The daemon owns this one, because no adapter is left to.
 */
describe("SessionManager when an agent ends holding a question", () => {
  it("withdraws its open requests, and refuses a decision that arrives afterwards", async () => {
    // No `keepOpen`: the stream closes after the scripted request, which is exactly a CLI that
    // exited between asking and being answered.
    const fake = new FakeAdapter({
      scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
    });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();

    const withdrawn = out.filter((e) => e.type === "session.event" && e.event.kind === "permission_withdrawn");
    expect(withdrawn.map((e) => e.type === "session.event" && e.event.data)).toEqual([{
      requestId: "r-1",
      cause: "session_ended",
      reason: "the session ended before anyone answered",
    }]);

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("no permission request r-1 is awaiting a decision");
    // The audit trail stays honest: nothing claims Alice approved a call no agent ever received.
    expect(resolvedEvents(out)).toEqual([]);
    expect(fake.decisions).toEqual([]);
    await mgr.stopAll();
  });

  /** A session that ends with nothing open adds no event: withdrawal is news, not bookkeeping. */
  it("says nothing when a session ends with no open request", async () => {
    const fake = new FakeAdapter({ scripted: [{ kind: "assistant_text", data: { text: "hi" } }] });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "fake" } });
    await flush();
    expect(out.filter((e) => e.type === "session.event" && e.event.kind === "permission_withdrawn")).toEqual([]);
    await mgr.stopAll();
  });
});

/**
 * **The gap between "the decision left the ledger" and "the agent confirmed it".**
 *
 * `resolveDecision` drops the id from `pendingRequests` and writes the audit entry *before* the
 * agent has accepted anything, and retracts on rejection (`unrecordDecision`). So there is a window
 * in which the id is in neither place — and if the agent dies inside it, the lifecycle sweep finds
 * nothing to withdraw (the id is not pending) and the rollback then re-opens a request that nothing
 * can ever answer. A later click on it would be *accepted*, recorded, routed to a dead agent, and
 * rejected again. Found by review; these two tests hold the window open on purpose.
 */
describe("SessionManager rolling a decision back after its agent has gone", () => {
  /** An agent whose `respondPermission` neither resolves nor rejects until the test says so. */
  function stallingAdapter(): { adapter: AgentAdapter; queue: AsyncEventQueue<NormalizedEvent>; reject: (why: string) => void } {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    let fail: (err: Error) => void = () => {};
    const adapter: AgentAdapter = {
      id: "stalling",
      vendor: "claude",
      capabilities: { interactiveApprovals: true },
      async start() {
        return {
          events: queue,
          async send() {},
          respondPermission: () => new Promise<void>((_resolve, rejectIt) => { fail = rejectIt; }),
          async stop() { queue.close(); },
        };
      },
    };
    return { adapter, queue, reject: (why: string) => fail(new Error(why)) };
  }

  async function spawnStalling(): Promise<{
    mgr: SessionManager; out: DaemonEventMsg[]; queue: AsyncEventQueue<NormalizedEvent>; reject: (why: string) => void;
  }> {
    const { adapter, queue, reject } = stallingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: seqIds(["s-1"]), now: () => "T" });
    mgr.onEvent((e) => out.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "stalling" } });
    await flush();
    queue.push({ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } });
    await flush();
    return { mgr, out, queue, reject };
  }

  it("withdraws the request instead of re-opening it on a dead session", async () => {
    const { mgr, out, queue, reject } = await spawnStalling();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    // The id is in neither the pending ledger nor a confirmed state — and now the CLI dies.
    queue.close();
    await flush();
    // Nothing to sweep: the sweep only sees `pendingRequests`, and this id left it a moment ago.
    expect(out.filter((e) => e.type === "session.event" && e.event.kind === "permission_withdrawn")).toHaveLength(0);

    // *Then* the agent refuses the decision it never applied.
    reject("app-server closed");
    await flush();

    const withdrawn = out.filter((e) => e.type === "session.event" && e.event.kind === "permission_withdrawn");
    expect(withdrawn.map((e) => e.type === "session.event" && e.event.data)).toEqual([{
      requestId: "r-1",
      cause: "session_ended",
      reason: "the session ended before this decision reached the agent",
    }]);
    // ...and the correction says the request is gone, not that it is "still pending".
    const correction = out.filter((e) => e.type === "session.event" && e.event.kind === "error").at(-1);
    expect(correction?.type === "session.event" && (correction.event.data as { message: string }).message)
      .toContain("the agent it was meant for is gone");

    // The decisive part: the id was not put back, so a click on the stale prompt is refused rather
    // than recorded against a process that no longer exists.
    const replies: DaemonEventMsg[] = [];
    out.length = 0;
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-2", decision: "allow", scope: "once" },
      { connectionId: "c-2", identity: { userId: "u-2", name: "Bob" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("no permission request r-1 is awaiting a decision");
    expect(resolvedEvents(out)).toEqual([]);
    await mgr.stopAll();
  });

  /** A live session whose agent is still there keeps the old behaviour: the request re-opens. */
  it("still re-opens the request when the agent is alive and merely refused the decision", async () => {
    const { mgr, out, reject } = await spawnStalling();
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" },
      ctxFor("c-1", { userId: "u-1", name: "Alice" }),
    );
    await flush();
    reject("app-server busy");
    await flush();
    expect(out.filter((e) => e.type === "session.event" && e.event.kind === "permission_withdrawn")).toHaveLength(0);
    const correction = out.filter((e) => e.type === "session.event" && e.event.kind === "error").at(-1);
    expect(correction?.type === "session.event" && (correction.event.data as { message: string }).message)
      .toContain("it is still pending");
    // Decidable again, which is what "still pending" has to mean.
    out.length = 0;
    mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-2", decision: "deny", scope: "once" },
      ctxFor("c-2", { userId: "u-2", name: "Bob" }),
    );
    await flush();
    expect(resolvedEvents(out)).toHaveLength(1);
    await mgr.stopAll();
  });
});
