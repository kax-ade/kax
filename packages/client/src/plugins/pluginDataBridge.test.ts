/**
 * The `plugin.data.*` family: what a plugin may read through the bridge, and — more of this file —
 * what it may not.
 *
 * The shape assertions are thin on purpose; the *boundaries* are not. Three classes run throughout,
 * and they are the three the design says are enforced in place of permission enforcement:
 *
 * - **identity**: an anchor key in `params` that disagrees with the identity is refused before
 *   anything is read or sent, which is the check the bridge's own guard does not make;
 * - **scope**: a call naming a session, project or machine outside the caller's anchors answers
 *   nothing, and never answers with another scope's data;
 * - **routing**: a forwarded member reaches the daemon through the controller's own reader — which
 *   resolves the machine from the session's *store row* — so a relay workspace cannot serve one
 *   machine's data over another machine's connection (`#1007`'s class).
 */

import { describe, expect, it, vi } from "vitest";
import type { PresenceViewer, SessionEventMsg, SessionSummary, WorktreeInfo, WorktreeStatus } from "@cadre/protocol";
import {
  PLUGIN_DATA_EVENTS_MAX_BYTES,
  PLUGIN_DATA_PLAN_ENTRY_CHARS,
  PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES,
  PLUGIN_DATA_VCS_DIFF_MAX_BYTES,
  PLUGIN_DATA_METHODS,
  PLUGIN_DATA_SOURCES,
  isPluginDataMethod,
  pluginDataRegistration,
  type PluginDataDeps,
} from "./pluginDataBridge.js";
import type { PluginBridgeCallRequest, PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import type { SessionState } from "../store/store.js";

const MACHINE = "m-1";
const SESSION = "s-1";
const PLUGIN = "cadre.example";

function session(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: MACHINE,
    vendor: "claude",
    cwd: "/repo/alpha",
    name: sessionId,
    status: "running",
    startedAt: "2026-09-02T10:00:00Z",
    lastSeq: 3,
    state: "alive",
    ...extra,
  };
}

/** The slice of `SessionState` the family reads, built by hand so no store is involved. */
function store(over: Partial<SessionState> = {}): SessionState {
  return {
    active: { contextId: "local" },
    sessions: new Map([[SESSION, session(SESSION, { projectId: "p-1", worktreeId: "w-1" })]]),
    projects: new Map([["p-1", { projectId: "p-1", machineId: MACHINE, name: "alpha", path: "/repo/alpha" }]]),
    worktrees: new Map<string, readonly WorktreeInfo[]>([["p-1", [{
      worktreeId: "w-1", projectId: "p-1", ref: "main", path: "/repo/w-1", isPrimary: true,
      status: { state: "clean", changedFiles: 0 },
    }]]]),
    worktreeStatuses: new Map<string, WorktreeStatus>([["w-1", { state: "dirty", changedFiles: 2 }]]),
    worktreeFiles: new Map([["w-1", [{ path: "a.ts", status: "modified" }]]]),
    machines: new Map([[MACHINE, { machineId: MACHINE, name: "laptop", online: true, capabilities: [] }]]),
    presence: new Map<string, readonly PresenceViewer[]>(),
    turns: new Map(),
    transcripts: new Map<string, readonly SessionEventMsg[]>(),
    ...over,
  } as unknown as SessionState;
}

function deps(over: Partial<PluginDataDeps> = {}, overState: Partial<SessionState> = {}): PluginDataDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getState: () => store(overState) as unknown as ReturnType<PluginDataDeps["getState"]>,
    readVcsSummary: vi.fn(async (sessionId: string) => { calls.push(`summary:${sessionId}`); return { from: "summary" }; }),
    readVcsDiff: vi.fn(async (sessionId: string, target: string, maxBytes: number) => {
      calls.push(`diff:${sessionId}:${target}:${maxBytes}`);
      return { from: "diff" };
    }),
    readVcsRemote: vi.fn(async (sessionId: string) => { calls.push(`remote:${sessionId}`); return { from: "remote" }; }),
    readSessionHistory: vi.fn(async (sessionId: string, before: string | undefined, maxBytes: number) => {
      calls.push(`history:${sessionId}:${before ?? "-"}:${maxBytes}`);
      return { type: "session.history.result", requestId: "r", machineId: MACHINE, sessionId, events: [], hasMore: false };
    }),
    ...over,
  } as PluginDataDeps & { calls: string[] };
}

const SCOPE = { machineId: MACHINE, sessionId: SESSION, workspacePath: "/repo/alpha" };

function request(method: string, over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
  return {
    type: "cadre-plugin-bridge.call",
    nonce: "n-1",
    ts: Date.now(),
    pluginId: PLUGIN,
    contributionId: `${PLUGIN}.editor`,
    instanceId: "i-1",
    machineId: MACHINE,
    sessionId: SESSION,
    workspacePath: "/repo/alpha",
    ...over,
    // `method` last so a caller's override survives the spread above.
    method,
  } as PluginBridgeCallRequest;
}

/** Run a method through its registration, the way the bridge would. */
async function call(method: string, params: unknown, dependencies: PluginDataDeps, contextId = "local"): Promise<unknown> {
  return await callAs(method, params, dependencies, SCOPE, contextId);
}

/**
 * {@link call} with the identity's anchors spelled out.
 *
 * Needed by the scope cases: a call bound to session A that names session B in `params` is refused
 * by the *params* check, so a test of the scope filter has to move the identity itself — otherwise
 * it proves the wrong one of the two rules is working.
 */
async function callAs(
  method: string,
  params: unknown,
  dependencies: PluginDataDeps,
  scope: { sessionId?: string; workspacePath?: string; machineId?: string },
  contextId = "local",
): Promise<unknown> {
  const registration = pluginDataRegistration(request(method), dependencies);
  if (registration === undefined) throw new Error(`refused by name: ${method}`);
  const identity = { pluginId: PLUGIN, contributionId: `${PLUGIN}.editor`, instanceId: "i-1", ...SCOPE, ...scope, contextId } as PluginMachineBridgeIdentity;
  return await registration.handler(params, identity, { canWrite: true, takeBlob: () => undefined, registerCleanup: () => () => {} });
}

describe("the family's shape", () => {
  it("names every method under the family's prefix, and answers each from a declared source", () => {
    for (const method of Object.values(PLUGIN_DATA_METHODS)) {
      expect(method.startsWith("plugin.data.")).toBe(true);
      expect(PLUGIN_DATA_SOURCES[method]).toBeDefined();
      expect(isPluginDataMethod(method)).toBe(true);
    }
    expect(isPluginDataMethod("plugin.data.unknown")).toBe(false);
    expect(isPluginDataMethod("constructor")).toBe(false);
    expect(isPluginDataMethod("generate")).toBe(false);
  });

  it("refuses a method this build does not answer, rather than registering a guess", () => {
    // `undefined` is what lets the ordinary service forward and its refusal stand: the family must
    // not claim a name it cannot answer, or a typo would read as "there is nothing here".
    expect(pluginDataRegistration(request("plugin.data.unknown"), deps())).toBeUndefined();
    expect(pluginDataRegistration(request("generate"), deps())).toBeUndefined();
  });

  it("refuses an app-level frame, which has no machine to read from", () => {
    expect(pluginDataRegistration(request(PLUGIN_DATA_METHODS.machine, { machineId: undefined }), deps())).toBeUndefined();
  });
});

describe("identity, never the payload", () => {
  it("refuses a params anchor that disagrees with the identity, before anything is read", async () => {
    const dependencies = deps();
    await expect(call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION, machineId: "m-2" }, dependencies)).rejects.toThrow(/machineId/);
    await expect(call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION, workspacePath: "/elsewhere" }, dependencies)).rejects.toThrow(/workspacePath/);
    // Nothing reached the daemon, and nothing was read: the refusal is the first statement.
    expect(dependencies.calls).toEqual([]);
  });

  it("accepts the identity's own values, and plugin fields", async () => {
    await expect(call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION, machineId: MACHINE }, deps())).resolves.toBeDefined();
    await expect(call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "commit:deadbee" }, deps())).resolves.toBeDefined();
  });

  it("refuses a context that is not the one the store is showing", async () => {
    await expect(call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION }, deps(), "relay-a")).rejects.toThrow(/usable machine or chat/);
  });

  it("refuses a plugin that is not enabled on this machine", async () => {
    const dependencies = deps({ isPluginInstalled: () => false });
    await expect(call(PLUGIN_DATA_METHODS.machine, undefined, dependencies)).rejects.toThrow(/not enabled/);
  });
});

describe("scope", () => {
  it("answers for a session inside the caller's anchors", async () => {
    await expect(call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION }, deps())).resolves.toMatchObject({ sessionId: SESSION });
  });

  it("never answers with another session's data", async () => {
    /*
      A frame bound to `s-2` while the store holds `s-1`: the read is for a session that is not
      here, so the answer is nothing. This is the scope filter doing its work — the identity is what
      moves, so the params check (which is about a *disagreement* between the two) is not what
      refuses it.
    */
    await expect(callAs(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: "s-2" }, deps(), { sessionId: "s-2" })).resolves.toBeUndefined();
  });

  it("narrows a project-scoped read to that directory, so another checkout's sessions are invisible", async () => {
    // The filter that matters for a project-level pane: the machine-scoped frames may see both, and
    // this one may see exactly one of them.
    const both = store({ sessions: new Map([
      [SESSION, session(SESSION, { cwd: "/repo/alpha" })],
      ["s-2", session("s-2", { cwd: "/repo/beta" })],
    ]) });
    const atProject = await callAs(PLUGIN_DATA_METHODS.sessionsList, undefined, deps({}, both), { sessionId: undefined }) as { sessionId: string }[];
    expect(atProject.map((entry) => entry.sessionId)).toEqual([SESSION]);
    const atMachine = await callAs(PLUGIN_DATA_METHODS.sessionsList, undefined, deps({}, both), { sessionId: undefined, workspacePath: undefined }) as { sessionId: string }[];
    expect(atMachine.map((entry) => entry.sessionId)).toEqual([SESSION, "s-2"]);
  });

  it("refuses a params session that disagrees with the identity, before reading anything", async () => {
    const dependencies = deps();
    await expect(call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: "s-2" }, dependencies)).rejects.toThrow(/params.sessionId/);
    expect(dependencies.calls).toEqual([]);
  });

  it("redacts paths by default and leaves prompts alone unless asked", async () => {
    const summary = await call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION }, deps()) as { cwd: string };
    expect(summary.cwd).toBe("…/alpha");
    const asked = await call(PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION, redactPrompts: true }, deps());
    expect(asked).toBeDefined();
  });

  it("redacts a round's prompt unless the caller explicitly opts out", async () => {
    // The opposite default from a session projection, decided rather than inherited: a round's whole
    // point is its prompt, so a caller reading one has already asked about the conversation.
    const events = [{
      type: "session.event", sessionId: SESSION, seq: 0, ts: "2026-09-02T10:00:00Z",
      event: { kind: "user_message", data: { text: "fix the router" } },
    }] as unknown as readonly SessionEventMsg[];
    const source = store({ transcripts: new Map([[SESSION, events]]) as unknown as SessionState["transcripts"] });
    const redacted = await call(PLUGIN_DATA_METHODS.sessionsRounds, { sessionId: SESSION }, deps({}, source)) as { prompt: string }[];
    expect(redacted[0]?.prompt).toBe("[redacted]");
    const shown = await call(PLUGIN_DATA_METHODS.sessionsRounds, { sessionId: SESSION, redactPrompts: false }, deps({}, source)) as { prompt: string }[];
    expect(shown[0]?.prompt).toBe("fix the router");
  });
});

describe("routing", () => {
  it("reaches the daemon through the controller's own reader, for the session the caller named", async () => {
    const dependencies = deps();
    await expect(call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION }, dependencies)).resolves.toEqual({ from: "summary" });
    expect(dependencies.calls).toEqual([`summary:${SESSION}`]);
  });

  it("refuses a session outside the caller's anchors rather than forwarding it", async () => {
    /*
      The per-machine routing rule's first half: a call naming a session the caller cannot read is
      refused **before** any command is built, so there is no request to route wrongly. The second
      half -- which machine it travels over -- is the controller's own reader, reusing `askVcs`,
      which resolves the machine from the session's store row.
    */
    const dependencies = deps({}, { sessions: new Map([["s-9", session("s-9", { machineId: "m-9" })]] ) });
    await expect(callAs(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: "s-9" }, dependencies, { sessionId: "s-9" }))
      .rejects.toThrow(/cannot read that session/);
    expect(dependencies.calls).toEqual([]);
  });

  it("refuses a forwarded member with no session, rather than reading the whole machine", async () => {
    const dependencies = deps();
    await expect(call(PLUGIN_DATA_METHODS.vcsRemote, {}, dependencies)).rejects.toThrow(/needs a sessionId/);
    expect(dependencies.calls).toEqual([]);
  });

  it("passes a diff target through verbatim, because the daemon owns that grammar", async () => {
    const dependencies = deps();
    await call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "worktree:src/a b.ts" }, dependencies);
    expect(dependencies.calls).toEqual([
      `diff:${SESSION}:worktree:src/a b.ts:${PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES}`,
    ]);
  });

  it("bounds a diff's patch bytes, because the bridge refuses an oversized result", async () => {
    // **The gap this closes.** The handler used to call `readVcsDiff(sessionId, target)` with no
    // budget, so a plugin got the daemon's own 512 KiB default — a reply the frame bridge refuses
    // outright above 64 KiB, after a full round trip across the relay. The budget was added to the
    // protocol for exactly this caller and this caller was not passing it.
    const big = deps();
    await call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "commit:deadbee", maxBytes: 10 * 1024 * 1024 }, big);
    expect(big.calls).toEqual([`diff:${SESSION}:commit:deadbee:${PLUGIN_DATA_VCS_DIFF_MAX_BYTES}`]);

    const small = deps();
    await call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "commit:deadbee", maxBytes: 512 }, small);
    expect(small.calls).toEqual([`diff:${SESSION}:commit:deadbee:512`]);

    // Absent means the family's own default, which is well under the bridge's bound rather than
    // the daemon's — the daemon cannot know which transport is asking.
    const absent = deps();
    await call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "commit:deadbee" }, absent);
    expect(absent.calls).toEqual([`diff:${SESSION}:commit:deadbee:${PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES}`]);
    // **What these establish, stated rather than implied.** The constants are under the bridge's
    // bound, which is necessary and *not* sufficient: the bridge measures the serialised reply, and
    // a diff's own file records sit outside the patch budget this field controls, so a reply inside
    // this budget can still be refused. That is the documented limitation on the constant rather
    // than something this test can assert away — an assertion claiming deliverability here would
    // be checking a number rather than a property, which is what this test used to do.
    expect(PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES).toBeLessThanOrEqual(PLUGIN_DATA_VCS_DIFF_MAX_BYTES);
    expect(PLUGIN_DATA_VCS_DIFF_MAX_BYTES).toBeLessThan(64 * 1024);

    // A fractional budget is floored rather than forwarded: the wire field is an integer, and a
    // fraction would be refused by a schema the caller cannot see.
    const fractional = deps();
    await call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "commit:deadbee", maxBytes: 512.5 }, fractional);
    expect(fractional.calls).toEqual([`diff:${SESSION}:commit:deadbee:512`]);

    // Nonsense is treated as absent rather than floored to one byte: a reply of one byte reads as
    // "this file did not change" rather than as "you asked a question that was not one".
    for (const nonsense of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const floored = deps();
      await call(PLUGIN_DATA_METHODS.vcsDiff, { sessionId: SESSION, target: "commit:deadbee", maxBytes: nonsense }, floored);
      expect(floored.calls).toEqual([`diff:${SESSION}:commit:deadbee:${PLUGIN_DATA_VCS_DIFF_DEFAULT_BYTES}`]);
    }
  });

  it("clamps a page's byte bound to the family's ceiling, and defaults it below that", async () => {
    const big = deps();
    await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, maxBytes: 10 * 1024 * 1024 }, big);
    expect(big.calls).toEqual([`history:${SESSION}:-:${PLUGIN_DATA_EVENTS_MAX_BYTES}`]);
    const small = deps();
    await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, maxBytes: 128 }, small);
    expect(small.calls).toEqual([`history:${SESSION}:-:128`]);
    const none = deps();
    await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION }, none);
    expect(none.calls).toEqual([`history:${SESSION}:-:16384`]);
  });

  it("round-trips the daemon's own cursor opaquely", async () => {
    const dependencies = deps();
    await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, cursor: "b:1234" }, dependencies);
    expect(dependencies.calls).toEqual([`history:${SESSION}:b:1234:16384`]);
  });

  it("reports `skipped` when a page is clamped, and says nothing when it is not", async () => {
    /*
      The honesty the owner's answer asks for: one transcript line reaches 1.35 MB against a 48 KiB
      ceiling, so a page *is* clamped in practice. A caller summing events must be able to tell a
      clamped page from a short session — otherwise it concludes the conversation ended early, which
      is the same failure the history seam flag exists to prevent.
    */
    const wide = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: true,
      events: Array.from({ length: 40 }, (_, index) => ({
        seq: index, ts: "2026-09-02T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: "x".repeat(4000) } },
      })),
    }) });
    const clamped = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, maxBytes: 1024 }, wide) as { events: unknown[]; skipped?: number };
    expect(clamped.events.length).toBeGreaterThan(0);
    expect(clamped.events.length).toBeLessThan(40);
    expect(clamped.skipped).toBe(40 - clamped.events.length);

    const narrow = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: false,
      events: [{ seq: 0, ts: "2026-09-02T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: "short" } } }],
    }) });
    const whole = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION }, narrow) as { events: unknown[]; skipped?: number };
    expect(whole.events).toHaveLength(1);
    // Absent, not zero: a caller checks for the field, and a `0` would make every page look clamped.
    expect(whole.skipped).toBeUndefined();
    expect((whole as { skippedKinds?: unknown }).skippedKinds).toBeUndefined();
  });

  it("drops a superseded plan rather than keep it when the newest one does not fit (#1162)", async () => {
    /*
      The other half of the replacement rule: placing the newest plan first is not enough on its
      own, because a newest plan too large for the envelope is stepped over and an older, smaller
      one would then fill in behind it -- a superseded checklist presented as the state, which is
      the outcome #1162 exists to rule out. So an earlier plan goes with it, and `skippedKinds`
      says a plan was dropped: the caller knows not to page back for one, since anything further
      back is older still.
    */
    const page = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: true,
      events: [
        { seq: 0, ts: "2026-09-02T10:00:00Z", event: { kind: "plan" as const, data: { entries: [{ content: "STALE", priority: "high", status: "pending" }] } } },
        { seq: 1, ts: "2026-09-02T10:00:01Z", event: { kind: "assistant_text" as const, data: { text: "working" } } },
        { seq: 2, ts: "2026-09-02T10:00:02Z", event: { kind: "plan" as const, data: { entries: [{ content: "x".repeat(70_000), priority: "high", status: "pending" }] } } },
      ],
    }) });
    const answer = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION }, page) as {
      events: { seq: number; event: { kind: string } }[]; skipped?: number; skippedKinds?: string[];
    };
    expect(answer.events.map((event) => event.seq)).toEqual([1]);
    expect(answer.skipped).toBe(2);
    expect(answer.skippedKinds).toEqual(["plan"]);
  });

  it("places the newest replacement event of each kind first, and answers in the file's order (#1162)", async () => {
    // A small budget and filler large enough that an oldest-first fill keeps the first one (under the
    // one-event exemption) and nothing else. The two replacement kinds near the tail are placed
    // first instead -- `mcp_status` before `plan`, since it is newer -- a small trailing event fills
    // in after them, and the answer reads in the file's order rather than in placement order.
    const page = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: true,
      events: [
        ...Array.from({ length: 10 }, (_, index) => ({
          seq: index, ts: "2026-09-02T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: "x".repeat(1000) } },
        })),
        { seq: 10, ts: "2026-09-02T10:00:01Z", event: { kind: "plan" as const, data: { entries: [] } } },
        { seq: 11, ts: "2026-09-02T10:00:02Z", event: { kind: "mcp_status" as const, data: { servers: [] } } },
        { seq: 12, ts: "2026-09-02T10:00:03Z", event: { kind: "assistant_text" as const, data: { text: "tail" } } },
      ],
    }) });
    const answer = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, maxBytes: 1024 }, page) as {
      events: { seq: number; event: { kind: string } }[]; skippedKinds?: string[];
    };
    expect(answer.events.map((event) => event.seq)).toEqual([10, 11, 12]);
    expect(answer.skippedKinds).toEqual(["assistant_text"]);
  });

  it("never answers with a page larger than the envelope, not even for one event", async () => {
    /*
      The hole an earlier version left: the first event was exempt from the byte check so that a
      small `maxBytes` could not answer with an empty page. That exemption let an event bigger than
      the whole envelope through, the answer then exceeded the bridge's hard limit, and the frame
      got a generic failure instead of the bounded page it asked for — with nothing to tell it why.
      The exemption now applies to the caller's budget only.
    */
    const huge = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: true,
      events: [{ seq: 0, ts: "2026-09-02T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: "x".repeat(200_000) } } }],
    }) });
    const page = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION }, huge) as { events: unknown[]; skipped?: number };
    expect(page.events).toHaveLength(0);
    expect(page.skipped).toBe(1);
    // And the answer the frame is handed fits, measured the way the bridge measures it.
    expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThan(64 * 1024);
  });

  it("counts the envelope in bytes rather than UTF-16 code units", async () => {
    // A transcript is full of non-ASCII; a budget measured in `String.length` under-counts every
    // one of those, and admits an oversized page exactly when it matters.
    const wide = "。".repeat(20_000);
    const emoji = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: true,
      events: [
        { seq: 0, ts: "2026-09-02T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: wide } } },
        { seq: 1, ts: "2026-09-02T10:00:01Z", event: { kind: "assistant_text" as const, data: { text: wide } } },
      ],
    }) });
    const page = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION }, emoji) as { events: unknown[]; skipped?: number };
    // Two 60 KB-as-UTF-8 events cannot both fit in 56 KiB, whatever `.length` says about them.
    expect(page.events.length).toBeLessThan(2);
    expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThan(64 * 1024);
  });

  it("keeps one event that overflows a merely-small bound, rather than answering empty", async () => {
    // An empty page is indistinguishable from the end of the conversation, so a bound too small for
    // even one event still returns that event: the alternative is a caller concluding there is
    // nothing left to read.
    const dependencies = deps({ readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result" as const, requestId: "r", machineId: MACHINE, sessionId, hasMore: true,
      events: [{ seq: 0, ts: "2026-09-02T10:00:00Z", event: { kind: "assistant_text" as const, data: { text: "x".repeat(5000) } } }],
    }) });
    const page = await call(PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, maxBytes: 1 }, dependencies) as { events: unknown[] };
    expect(page.events).toHaveLength(1);
  });
});

/**
 * `#1120`: the redaction is a property of the **family**, not of the branch a member happens to be
 * answered on.
 *
 * The defect these cases pin down was not "a missing `case`" — it was that the projection lived on
 * one of the two `return`s in `answer`, so the daemon-sourced members skipped it by position. A test
 * that only checked `vcs.summary` would pass again after any future member was added on the other
 * branch, which is why the last two cases here ask the question of the *table* rather than of a
 * single member.
 */
describe("redaction covers both sources", () => {
  /** A daemon answer carrying the absolute paths `vcs.summary` really returns. */
  const HOME = process.platform === "win32" ? "C:\\Users\\someone" : "/Users/someone";
  const summaryResult = {
    type: "vcs.summary.result" as const,
    requestId: "r-1",
    sessionId: SESSION,
    repo: {
      repoName: "gear-cadre",
      root: `${HOME}/gear/gear-cadre`,
      branch: "main",
      isWorktree: true,
      mainRoot: `${HOME}/gear/gear-cadre`,
      commits: [],
      changes: [{ path: "crates/cadred/src/git_view.rs", status: "modified" }],
    },
  };

  it("redacts a daemon-sourced read's absolute paths, which the forwarded branch used to skip", async () => {
    /*
      The whole finding, end to end. `root` and `mainRoot` are documented as absolute
      (`packages/protocol/src/vcs.ts`) and `vcs.summary` is forwarded, so before the fix this call
      handed a plugin the reader's home directory while `sessions.summary` — client-sourced, and
      redacted — withheld it. Both are asserted here so the asymmetry itself is the test.
    */
    const dependencies = deps({ readVcsSummary: async () => summaryResult });
    const summary = await call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION }, dependencies) as
      { repo: { root: string; mainRoot?: string; changes: { path: string }[] } };

    expect(summary.repo.root).toBe("…/gear-cadre");
    expect(summary.repo.mainRoot).toBe("…/gear-cadre");
    expect(JSON.stringify(summary)).not.toContain(HOME);
    // The repository-relative path beside them is **untouched**, and that is the assertion that
    // stops a future "redact every path" from corrupting a git answer rather than withholding one.
    expect(summary.repo.changes[0]?.path).toBe("crates/cadred/src/git_view.rs");
  });

  it("redacts a client-sourced vcs.status, which no branch covered at all", async () => {
    /*
      `vcs.status` is client-sourced, so the daemon branch was never its problem: the old `switch`
      simply had no case for it. Its rows carry `WorktreeInfo.path`, which is the checkout directory.
      Note the two arms answer **different cardinalities** — `sessionId` gives one `PluginWorktree`,
      `projectId` gives the project's list — and both are driven, because a fix written against one
      shape is exactly how the other stays leaking.
    */
    const worktree = await call(PLUGIN_DATA_METHODS.vcsStatus, { sessionId: SESSION }, deps()) as { path: string; files: { path: string }[] };
    expect(worktree.path).toBe("…/w-1");
    // The changed-file rows are git-relative (`git status` from the root): left alone, as above.
    expect(worktree.files[0]?.path).toBe("a.ts");
    const byProject = await call(PLUGIN_DATA_METHODS.vcsStatus, { projectId: "p-1" }, deps()) as { path: string }[];
    expect(byProject[0]?.path).toBe("…/w-1");
  });

  it("leaves a relative value alone even where the field name is a path one", async () => {
    /*
      Guards the guard. The key list is by *name*, so a machine whose answer has a relative value
      under a path-named key must pass through — otherwise `redactedPath` would fold `src/a.rs` into
      `…/a.rs`, which is a wrong answer wearing the costume of a privacy fix.
    */
    const relative = deps({ readVcsSummary: async () => ({
      ...summaryResult,
      repo: { ...summaryResult.repo, root: "gear-cadre", mainRoot: "gear-cadre" },
    }) });
    const summary = await call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION }, relative) as { repo: { root: string } };
    expect(summary.repo.root).toBe("gear-cadre");
  });

  it("redacts a local clone's origin, which is a filesystem path rather than a URL", async () => {
    /*
      Found by the independent review of this change, and it is the case the first version of the fix
      missed: `VcsRemoteResult.remoteUrl` is the origin **verbatim** (`git remote get-url origin`),
      and a repository cloned from another directory on the same machine has a *path* there --
      `/Users/someone/code/x.git`, or the same behind `file://`. Redacting every remote would corrupt
      the ordinary GitHub case; redacting none leaks the layout. So the decision is per value.

      A network remote is asserted **unchanged** in the same case, because that is the half a
      later "redact everything" would break and nothing else here would notice.
    */
    const cases: [string, string][] = [
      [`${HOME}/code/x.git`, "…/x.git"],
      [`file://${HOME}/code/x.git`, "file://…/x.git"],
      ["C:\\code\\x.git", "…/x.git"],
      // The four an independent review of this fix found, each a way the first version leaked or
      // mis-folded. They are here rather than in a separate case because they are the same question:
      // what does this string name, and is the tree above it the machine's?
      //
      // A `file://` URL may percent-encode its separators, and git accepts one. Folding the raw
      // string finds no `/` to split on and returns it whole, tree intact.
      // Built from the placeholder rather than spelled out, so the encoded separators are the only
      // thing new about it -- and so the repo's public-scrub gate reads a placeholder, not a user.
      // A POSIX path whatever the host, because percent-encoding is a `file:` URL spelling and this
      // case is about the encoding rather than about the platform's own separators.
      [`file:///${encodeURIComponent("Users/someone/code/x.git")}`, "file://…/x.git"],
      // A Windows `file:` spelling puts the drive where a naive split looks for an authority, so the
      // "host" it keeps is the user's home directory.
      ["file://C:\\Users\\someone/code/x.git", "file://…/x.git"],
      // A drive letter matches `scheme://` too, and a bypass is worse than a leak: the value is left
      // exactly as it was *because* it looked like a network URL.
      ["C://Users/someone/code/x.git", "…/x.git"],
      // An SCP-style remote has no `//` at all, and is a host rather than a path.
      ["github.com:o/r.git", "github.com:o/r.git"],
    ];
    for (const [remote, expected] of cases) {
      const dependencies = deps({ readVcsRemote: async () => ({
        type: "vcs.remote.result", requestId: "r", sessionId: SESSION, remoteUrl: remote,
      }) });
      const answer = await call(PLUGIN_DATA_METHODS.vcsRemote, { sessionId: SESSION }, dependencies) as { remoteUrl?: string };
      expect(answer.remoteUrl, remote).toBe(expected);
    }

    // The network spellings, verbatim -- `https://`, an SCP-style host, and a bare `ssh://`.
    for (const remote of [
      "https://github.com/o/r.git",
      "git@github.com:o/r.git",
      "ssh://git@github.com/o/r.git",
      // A *host's* path is not the machine's, however much it looks like one.
      "https://example.test/Users/someone/code/x.git",
    ]) {
      const dependencies = deps({ readVcsRemote: async () => ({
        type: "vcs.remote.result", requestId: "r", sessionId: SESSION, remoteUrl: remote,
      }) });
      const answer = await call(PLUGIN_DATA_METHODS.vcsRemote, { sessionId: SESSION }, dependencies) as { remoteUrl?: string };
      expect(answer.remoteUrl, remote).toBe(remote);
    }
  });

  it("drives every member and finds no absolute path in any answer it can reach", async () => {
    /*
      Drives every member through the *public* entry and walks the answer recursively, requiring
      every path-named field it finds not to be absolute.

      **What this does and does not establish, stated because an earlier version of this comment
      claimed more.** It does not catch a member the author forgot to add to
      `PLUGIN_DATA_REDACTIONS`: such a member falls through to `redactionFor`'s default and is
      redacted anyway, so the case would pass. That gap is closed by the **type** — the annotated
      `Record<PluginDataMethod, …>` fails to compile on an omission — and not by this test, which is
      why the two are worth having together rather than either alone. What this case *does* catch is
      a member whose redaction is declared but ineffective (a path under a key the walk does not
      consider a path, a value nested where `redactEntry` does not reach), and it is where the
      `vcs.status` half of `#1120` was found.

      The walk is by field *name*, mirroring `redactEntry`'s own rule, so it asserts the property the
      fix actually has rather than a coincidence of one member's shape. `remoteUrl` is checked by the
      case above instead: a URL is the remote's, not the checkout's, and folding
      `https://github.com/o/r.git` would corrupt the answer rather than withhold anything. `error` is
      a stated gap — see `redactEntry`'s comment.

      The walk is by field *name*, mirroring `redactEntry`'s own rule, so it asserts the property the
      fix actually has rather than a coincidence of one member's shape. `remoteUrl` is deliberately
      not one of the names: a URL is the remote's, not the checkout's, and folding
      `https://github.com/o/r.git` to `…/r.git` would corrupt the answer rather than withhold
      anything about the machine.
    */
    const PATH_KEYS = ["cwd", "repoRoot", "path", "root", "mainRoot"] as const;
    const absolutePathsIn = (value: unknown, trail: string): string[] => {
      if (Array.isArray(value)) return value.flatMap((entry, index) => absolutePathsIn(entry, `${trail}[${index}]`));
      if (value === null || typeof value !== "object") return [];
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => [
        ...(PATH_KEYS.includes(key as (typeof PATH_KEYS)[number])
          && typeof child === "string" && /^([\\/]|[A-Za-z]:[\\/])/.test(child) ? [`${trail}.${key}=${child}`] : []),
        ...absolutePathsIn(child, `${trail}.${key}`),
      ]);
    };

    const probe = deps({
      readVcsSummary: async () => summaryResult,
      readVcsRemote: async () => ({ type: "vcs.remote.result", requestId: "r", sessionId: SESSION, remoteUrl: "https://github.com/o/r.git" }),
      readVcsDiff: async () => ({
        type: "vcs.diff.result", requestId: "r", sessionId: SESSION, target: "commit:deadbee",
        files: [{ path: "crates/cadred/src/git_view.rs", status: "modified", patch: "diff --git a/x b/x" }],
      }),
    });
    for (const method of Object.values(PLUGIN_DATA_METHODS)) {
      // `vcs.diff` is the one member whose params name a target the family refuses to guess; every
      // other member is driven exactly as a frame drives it.
      const params = method === PLUGIN_DATA_METHODS.vcsDiff
        ? { sessionId: SESSION, target: "commit:deadbee" }
        : { sessionId: SESSION };
      const answer = await call(method, params, probe);
      const leaked = absolutePathsIn(answer ?? null, method);
      expect(leaked, `${method} answers with an absolute path: ${leaked.join(", ")}`).toEqual([]);
    }
  });
});

describe("sessions.plan: the plan as the host holds it", () => {
  const planEvent = (seq: number, contents: string[]): SessionEventMsg => ({
    type: "session.event",
    sessionId: SESSION,
    seq,
    ts: "2026-10-20T10:00:00Z",
    event: { kind: "plan", data: { entries: contents.map((content) => ({ content, status: "pending" })) } },
  } as SessionEventMsg);
  const slice = (events: SessionEventMsg[], over: Record<string, unknown> = {}) => ({ events, hasMore: false, ...over });

  it("answers the newest plan, the live stream's before paged-in history's", async () => {
    const answer = await call(PLUGIN_DATA_METHODS.sessionsPlan, { sessionId: SESSION }, deps({}, {
      transcripts: new Map([[SESSION, [planEvent(1, ["live"])]]]),
      history: new Map([[SESSION, slice([planEvent(900, ["older"])])]]),
    } as never));
    expect(answer).toEqual({ sessionId: SESSION, entries: [{ content: "live", status: "pending" }], history: "complete" });
  });

  it("falls back to paged-in history when the live stream holds no plan", async () => {
    const answer = await call(PLUGIN_DATA_METHODS.sessionsPlan, { sessionId: SESSION }, deps({}, {
      history: new Map([[SESSION, slice([planEvent(900, ["older"])], { hasMore: true })]]),
      historyReading: new Set([SESSION]),
    } as never));
    expect(answer).toMatchObject({ entries: [{ content: "older" }], history: "reading" });
  });

  it.each([
    ["complete", { history: new Map([[SESSION, slice([])]]) }],
    ["reading", { historyReading: new Set([SESSION]) }],
    ["partial", { history: new Map([[SESSION, slice([], { hasMore: true, capped: true })]]) }],
    ["partial", { history: new Map([[SESSION, slice([], { hasMore: true, evicted: true })]]) }],
    ["unread", {}],
  ])("says how much history is held when there is no plan: %s", async (coverage, over) => {
    const answer = await call(PLUGIN_DATA_METHODS.sessionsPlan, { sessionId: SESSION }, deps({}, over as never));
    expect(answer).toEqual({ sessionId: SESSION, history: coverage });
  });

  it("fits a plan inside the bridge envelope and says it was cut", async () => {
    const huge = Array.from({ length: 200 }, (_, index) => `${index}:${"x".repeat(5000)}`);
    const answer = await call(PLUGIN_DATA_METHODS.sessionsPlan, { sessionId: SESSION }, deps({}, {
      transcripts: new Map([[SESSION, [planEvent(1, huge)]]]),
    } as never)) as { entries: { content: string }[]; truncated?: boolean };
    expect(answer.truncated).toBe(true);
    expect(answer.entries.length).toBeGreaterThan(0);
    expect(answer.entries.length).toBeLessThan(200);
    expect(answer.entries[0]!.content.length).toBe(PLUGIN_DATA_PLAN_ENTRY_CHARS);
    expect(new TextEncoder().encode(JSON.stringify(answer)).byteLength).toBeLessThanOrEqual(PLUGIN_DATA_EVENTS_MAX_BYTES);
  });

  it("refuses a session outside the caller's scope", async () => {
    await expect(call(PLUGIN_DATA_METHODS.sessionsPlan, { sessionId: "s-other" }, deps())).rejects.toThrow(/sessionId/);
  });

  it("enforces declared manifest permissions for plugin.data.* (#120)", async () => {
    const readVcsSummary = vi.fn(async () => ({ type: "vcs.summary.result", sessionId: SESSION }));
    const deniedGit = deps({
      readVcsSummary,
      getPluginPermissions: () => ["panel", "data:sessions"],
    });
    await expect(call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION }, deniedGit)).rejects.toThrow(/data:git/);
    expect(readVcsSummary).not.toHaveBeenCalled();

    const allowedGit = deps({
      readVcsSummary,
      getPluginPermissions: () => ["panel", "data:git"],
    });
    await expect(call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION }, allowedGit)).resolves.toBeDefined();
    expect(readVcsSummary).toHaveBeenCalledTimes(1);

    const deniedSessions = deps({
      getPluginPermissions: () => ["panel", "data:git"],
    });
    await expect(call(PLUGIN_DATA_METHODS.sessionsList, {}, deniedSessions)).rejects.toThrow(/data:sessions/);

    // Fail closed when the manifest is unknown/uninstalled on the target machine.
    const unknownManifest = deps({
      getPluginPermissions: () => undefined,
    });
    await expect(call(PLUGIN_DATA_METHODS.sessionsList, {}, unknownManifest)).rejects.toThrow(/data:sessions/);
    await expect(call(PLUGIN_DATA_METHODS.vcsSummary, { sessionId: SESSION }, unknownManifest)).rejects.toThrow(/data:git/);
  });
});
