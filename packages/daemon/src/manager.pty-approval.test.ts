/**
 * **A terminal-backed session's tool call, gated, routed and answered — through the real daemon.**
 *
 * Every other approval test in this package drives `FakeAdapter`, which *scripts* a
 * `permission_request` into the stream. That proves the routing but says nothing about the defect
 * this file exists for: in `pty` mode no `permission_request` was ever produced, so
 * `manager.ts`'s `trackPendingRequest` and `scheduleEscalation` — both gated on that event kind —
 * never armed, and Phase 3c routing and 3e escalation were **inert rather than degraded**.
 *
 * So the agent here is the *real* `ClaudePtyAdapter` with a fake PTY under it. The CLI is faked (a
 * real one is exercised in `adapter/src/pty/adapter.live.test.ts` and
 * `client/e2e/pty-live-sync.spec.ts`); what is real is the whole CADRE side: the loopback approval
 * gate over a real socket, the adapter's event stream, `SessionManager`'s pending-request ledger,
 * the escalation timer, the audit event, and the reply that goes back to the blocked hook.
 */
import { describe, it, expect } from "vitest";
import { ClaudePtyAdapter } from "@cadre/adapter";
import { APPROVAL_TOKEN_HEADER } from "@cadre/adapter";
import type { PtyHandle, SpawnPtyOptions } from "@cadre/adapter";
import type { DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { InMemoryContactChannel } from "./contact-channel.js";

const flush = (): Promise<void> => new Promise((r) => { setTimeout(r, 15); });

function ctxFor(connectionId: string, identity?: { userId: string; name: string }): ReplyContext {
  return { connectionId, identity, reply: () => {} };
}

function eventsOfKind(out: DaemonEventMsg[], kind: string): SessionEventMsg[] {
  return out.filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === kind);
}

/** A PTY that owns no process — the CLI's behaviour is proven live, not here. */
function fakePty(): { spawnPty: (o: SpawnPtyOptions) => PtyHandle; calls: SpawnPtyOptions[] } {
  const calls: SpawnPtyOptions[] = [];
  return {
    calls,
    spawnPty(options) {
      calls.push(options);
      return {
        channel: {
          cols: options.cols,
          rows: options.rows,
          pid: 9001,
          onData: () => () => {},
          write: () => {},
        },
        onExit: () => {},
        kill: () => {},
      };
    },
  };
}

/** The manual timer harness from `manager.escalation.test.ts`: one shot per timer, no cascade. */
function timerHarness(): { scheduleTimeout: (cb: () => void, ms: number) => () => void; fire: () => void } {
  const timers: { cb: () => void; canceled: boolean; fired: boolean }[] = [];
  return {
    scheduleTimeout: (cb) => {
      const timer = { cb, canceled: false, fired: false };
      timers.push(timer);
      return () => { timer.canceled = true; };
    },
    fire: () => {
      for (const timer of [...timers]) {
        if (timer.canceled || timer.fired) continue;
        timer.fired = true;
        timer.cb();
      }
    },
  };
}

interface Harness {
  mgr: SessionManager;
  out: DaemonEventMsg[];
  /** POST a `PreToolUse` payload the way the shim does. Resolves when the hook is answered. */
  hook: (over?: Record<string, unknown>) => Promise<Response>;
  stop: () => Promise<void>;
}

async function spawnPtySession(opts: {
  channel?: InMemoryContactChannel;
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
} = {}): Promise<Harness> {
  const pty = fakePty();
  const registry = new AdapterRegistry();
  registry.register(new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" }));
  const out: DaemonEventMsg[] = [];
  const mgr = new SessionManager({
    registry,
    newId: () => "s-1",
    now: () => "2026-08-12T00:00:00.000Z",
    contactChannel: opts.channel,
    escalationGraceMs: 30_000,
    scheduleTimeout: opts.scheduleTimeout,
  });
  mgr.onEvent((e) => out.push(e));
  mgr.handle(
    { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "claude-pty", mode: "pty" } },
    ctxFor("c-owner", { userId: "u-owner", name: "Owner" }),
  );
  await flush();
  const env = pty.calls[0]?.env ?? {};
  const url = String(env["CADRE_APPROVAL_URL"]);
  const token = String(env["CADRE_APPROVAL_TOKEN"]);
  return {
    mgr,
    out,
    hook: (over = {}) => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", [APPROVAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        // The daemon passes its own session id as `--session-id`, so the CLI reports it back here.
        session_id: "s-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" },
        tool_use_id: "toolu_01",
        ...over,
      }),
    }),
    stop: async () => { await mgr.stopAll(); },
  };
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((r) => { setTimeout(r, 10); });
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("SessionManager with a gated pty session", () => {
  /**
   * The defect, inverted. `manager.ts` arms `trackPendingRequest` on `permission_request` alone, so
   * "the event exists" and "the decision is accepted" are the same claim — which is why the second
   * half of this test is the load-bearing one: an id the daemon never tracked is refused outright.
   */
  it("raises a permission_request for a blocked tool call, and accepts a decision on it", async () => {
    const harness = await spawnPtySession();
    try {
      const pending = harness.hook();
      await waitFor(() => eventsOfKind(harness.out, "permission_request").length === 1, "the permission_request");
      const raised = eventsOfKind(harness.out, "permission_request")[0]!;
      expect(raised.event.data).toEqual({
        requestId: "toolu_01", tool: "Bash", input: { command: "rm -rf /" },
      });

      harness.mgr.handle(
        {
          type: "permission.decision", sessionId: "s-1", requestId: "toolu_01",
          userId: "u-1", decision: "allow", scope: "once",
        },
        ctxFor("c-1", { userId: "u-1", name: "Alice" }),
      );

      // The blocked hook is released...
      const reply = await pending;
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "CADRE: Alice (u-1) approved this tool call in CADRE",
        },
      });
      // ...and the decision is on the record, attributed, in the session's own stream.
      await flush();
      expect(eventsOfKind(harness.out, "approval_resolved").at(-1)?.event.data).toEqual({
        requestId: "toolu_01", userId: "u-1", name: "Alice", decision: "allow", scope: "once",
      });
    } finally {
      await harness.stop();
    }
  });

  /**
   * **Attribution reaches the model, which is the half §8.1 said `pty` mode could not have.**
   *
   * A keystroke in the TUI is anonymous by construction. A decision that arrives over the protocol
   * is not, and `permissionDecisionReason` is shown in the TUI *and* handed to the model verbatim —
   * so "Bob denied this" is what the agent reads back, rather than an unexplained block.
   */
  it("names the denier in the reason the CLI and the model both see", async () => {
    const harness = await spawnPtySession();
    try {
      const pending = harness.hook();
      await waitFor(() => eventsOfKind(harness.out, "permission_request").length === 1, "the permission_request");
      harness.mgr.handle(
        {
          type: "permission.decision", sessionId: "s-1", requestId: "toolu_01",
          userId: "u-2", decision: "deny", scope: "once",
        },
        ctxFor("c-2", { userId: "u-2", name: "Bob" }),
      );
      const body = await (await pending).json() as { hookSpecificOutput: { permissionDecisionReason: string } };
      expect(body.hookSpecificOutput.permissionDecisionReason)
        .toBe("CADRE: Bob (u-2) denied this tool call in CADRE");
    } finally {
      await harness.stop();
    }
  });

  /**
   * Phase 3e. The escalation timer is armed by `permission_request` and by nothing else, so before
   * this change a terminal session could never escalate — the branch was unreachable.
   */
  it("escalates a terminal session's tool call to the contact channel, and injects the answer", async () => {
    const channel = new InMemoryContactChannel();
    const { scheduleTimeout, fire } = timerHarness();
    const harness = await spawnPtySession({ channel, scheduleTimeout });
    try {
      const pending = harness.hook();
      await waitFor(() => eventsOfKind(harness.out, "permission_request").length === 1, "the permission_request");
      // Nobody is attached, so the grace timer runs out and the channel is asked.
      fire();
      await waitFor(() => channel.requests.length === 1, "the escalation");
      expect(channel.requests[0]).toMatchObject({ sessionId: "s-1", requestId: "toolu_01", tool: "Bash" });
      channel.answer("toolu_01", "deny", { userId: "slack:carol", name: "Carol (Slack)" });

      const body = await (await pending).json() as {
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
      };
      expect(body.hookSpecificOutput.permissionDecision).toBe("deny");
      /*
        `Carol (Slack)` / `slack:carol` reach the model as `Carol Slack (slackcarol)`: the clamp in
        `describeDecider` keeps only name-shaped characters, so the parentheses and the namespace
        colon are dropped. That is a deliberate trade — this string is a path into the model's
        context and `:` is one of the characters that lets a name imitate a system frame — and it
        costs nothing that matters, because the **audit** record below carries `slack:carol`
        untouched. Identity precision lives there; the model-facing text is a courtesy label.
      */
      expect(body.hookSpecificOutput.permissionDecisionReason)
        .toBe("CADRE: Carol Slack (slackcarol) denied this tool call in CADRE");
      await flush();
      expect(eventsOfKind(harness.out, "approval_resolved").at(-1)?.event.data).toMatchObject({
        requestId: "toolu_01", userId: "slack:carol", decision: "deny",
      });
    } finally {
      await harness.stop();
    }
  });

  it("refuses a decision for an id no tool call is waiting on", async () => {
    const harness = await spawnPtySession();
    try {
      const replies: DaemonEventMsg[] = [];
      harness.mgr.handle(
        {
          type: "permission.decision", sessionId: "s-1", requestId: "toolu_never",
          userId: "u-1", decision: "allow", scope: "once",
        },
        { connectionId: "c-1", identity: { userId: "u-1", name: "Alice" }, reply: (e) => replies.push(e) },
      );
      await flush();
      expect(JSON.stringify(replies)).toContain("no permission request toolu_never is awaiting a decision");
      expect(eventsOfKind(harness.out, "approval_resolved")).toEqual([]);
    } finally {
      await harness.stop();
    }
  });

  /**
   * Ending the session refuses everything it was holding, rather than leaving the shim on an open
   * socket until its own deadline. The refusal is what the hook turns into a blocked tool call.
   */
  it("refuses an open question when the session is stopped", async () => {
    const harness = await spawnPtySession();
    const pending = harness.hook();
    await waitFor(() => eventsOfKind(harness.out, "permission_request").length === 1, "the permission_request");
    await harness.stop();
    const body = await (await pending).json() as { hookSpecificOutput: { permissionDecision: string } };
    expect(body.hookSpecificOutput.permissionDecision).toBe("deny");
  });
});
