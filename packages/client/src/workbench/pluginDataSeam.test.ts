/**
 * The seam between the host's `plugin.data.*` family and a frame: what a frame is actually handed.
 *
 * # Why this file exists
 *
 * Nothing crossed this boundary before it. The host's tests drive
 * `pluginDataRegistration(...).handler` directly (`pluginDataBridge.test.ts`) and the frame
 * runtime's tests feed `CadreBridge` hand-rolled `MessagePort` stubs (`frameRuntimeBinary.test.ts`,
 * `frameRuntimeIdentity.test.ts`), so each half was verified against its own idea of the contract
 * and never against the other. That is how the reference consumer shipped reading nothing:
 * `cadre.git-panel` unwraps an `{ok, value}` envelope no host path produces (P1-03 in
 * `docs/reviews/2026-10-01-plugin-api-security-review.md`), and neither side could see it.
 *
 * # The contract, as one sentence
 *
 * **A `plugin.data.*` call resolves to the reader's value, bare.** No wrapper, no `ok` flag, no
 * `value` field: the message on the wire is a `type`-discriminated `PluginBridgeCallResult` and
 * `frame-runtime/index.ts` resolves `result` from it directly. A refusal is not an envelope either —
 * it is a `cadre-plugin-bridge.error`, which the runtime **rejects**, so a frame tells "answered"
 * from "refused" by whether its `await` threw, never by inspecting a resolved object.
 *
 * This is the shape `npm view`-style authoring docs describe and the one every other plugin reads
 * (`desktop-pet`'s `PetState`, `3d-previewer`'s asset answers, `ui-studio`'s `{ sent }`), and the two
 * assertions that matter most below are the *negative* ones: a host-side wrapper would leave every
 * positive assertion here passing while handing a frame an object it cannot read.
 *
 * # Scope
 *
 * These cases assert the **shape at the boundary** and nothing else. The family's boundaries —
 * scope, per-machine routing, the byte budgets, the redaction rules per method — are
 * `pluginDataBridge.test.ts`'s subject, and a stub store is used here for that reason: what is under
 * test is the frame end of the wire, so the value is arbitrary and this file should not care what a
 * real `vcs.summary` contains. `cwd` is the exception, asserted once, because redaction surviving
 * the structured clone is a property of *this* boundary.
 *
 * # Why a real `MessageChannel`
 *
 * A stub port would let this file encode the same assumption the bug came from — that the reply is
 * whatever the test author imagined. The channel carries what `postPluginBridgeOutcome` actually
 * posts, through the same `PluginBridgeSession.handle` the live bridge calls, so an envelope the
 * host does not send cannot be "read" here either.
 */

import { describe, expect, it } from "vitest";
import { CadreBridge } from "@cadre/plugin-frame-runtime";
import {
  PluginBridgeSession,
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  postPluginBridgeOutcome,
  type PluginBridgeIdentity,
} from "./pluginBridge.js";
import {
  PLUGIN_DATA_METHODS,
  pluginDataRegistration,
  type PluginDataDeps,
} from "../plugins/pluginDataBridge.js";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { bundledPluginManifest, declaresDataPermission } from "./pluginFrames.js";
import type { SessionState } from "../store/store.js";

const MACHINE = "m-1";
const SESSION = "s-1";
const PLUGIN = "cadre.git-panel";
const CONTRIBUTION = "cadre.git-panel.summary";

const IDENTITY: PluginBridgeIdentity = {
  pluginId: PLUGIN,
  contributionId: CONTRIBUTION,
  instanceId: "instance-1",
  machineId: MACHINE,
  sessionId: SESSION,
};

function summary(): SessionSummary {
  return {
    sessionId: SESSION,
    machineId: MACHINE,
    vendor: "claude",
    cwd: "/repo/alpha",
    name: SESSION,
    status: "running",
    startedAt: "2026-09-02T10:00:00Z",
    lastSeq: 3,
    state: "alive",
  };
}

/**
 * The slice of `SessionState` the family reads, and nothing else.
 *
 * `sessions.summary` is the member driven here: its reader is a pure projection of the store, so
 * the seam can be crossed end to end with no controller, no daemon and no fake transport.
 */
function store(over: Partial<SessionState> = {}): SessionState {
  return {
    active: { contextId: "local" },
    sessions: new Map([[SESSION, summary()]]),
    projects: new Map(),
    worktrees: new Map(),
    worktreeStatuses: new Map(),
    worktreeFiles: new Map(),
    machines: new Map([[MACHINE, { machineId: MACHINE, name: "laptop", online: true, capabilities: [] }]]),
    presence: new Map(),
    turns: new Map(),
    transcripts: new Map<string, readonly SessionEventMsg[]>(),
    ...over,
  } as unknown as SessionState;
}

/** The one transcript event the history stub answers with: a `pr` record, which is what the panel reads. */
const HISTORY_EVENT = {
  seq: 0,
  ts: "2026-09-02T10:00:00Z",
  event: { kind: "pr", data: { number: 1053, repository: "o/r", url: "https://github.com/o/r/pull/1053" } },
};

/** The real family's registration, over the stub store above. */
function deps(over: Partial<PluginDataDeps> = {}, overState: Partial<SessionState> = {}): PluginDataDeps {
  return {
    getState: () => store(overState) as unknown as ReturnType<PluginDataDeps["getState"]>,
    readVcsSummary: async () => ({ from: "summary" }),
    readVcsDiff: async () => ({ from: "diff" }),
    readVcsRemote: async () => ({ from: "remote" }),
    // A real page, because the family clamps one: `undefined` would exercise the clamp's refusal
    // rather than the seam. It carries **one event** so the case below can tell a delivered page
    // from one whose `events` was dropped on the way -- an empty list cannot.
    readSessionHistory: async (sessionId: string) => ({
      type: "session.history.result",
      requestId: "r-1",
      machineId: MACHINE,
      sessionId,
      events: [HISTORY_EVENT],
      hasMore: false,
    }),
    ...over,
  };
}

/**
 * The three methods `cadre.git-panel`'s manifest actually reads, as that plugin names them.
 *
 * Spelled as literals rather than through {@link PLUGIN_DATA_METHODS} on purpose: these strings are
 * the *other* repo's side of the contract, and a test that derives them from this repo's constants
 * would rename both halves together and prove nothing. A rename here is a breaking change to a
 * published plugin, and this is the file that says so.
 */
const GIT_PANEL_READS = [
  "plugin.data.vcs.summary",
  "plugin.data.vcs.remote",
  "plugin.data.sessions.events",
] as const;

/**
 * Wire one `PluginBridgeSession` to one `CadreBridge` over a real channel, and resolve the bridge.
 *
 * The host half is `pluginBridge.ts`'s `grantChannel`, reduced to what the seam needs: the session
 * owns `port1`, every frame it produces goes through `postPluginBridgeOutcome` (the same helper the
 * live bridge uses, so a binary result's buffer is moved and `transfer` never reaches the frame),
 * and the runtime is handed `port2` on the `init` it waits for. `window.parent` is `window` at the
 * top level under jsdom, which is what `connect()` checks, so the dispatch the identity tests use
 * applies here too.
 */
async function seam(dependencies: PluginDataDeps = deps()): Promise<{ bridge: CadreBridge; session: PluginBridgeSession }> {
  /*
    The data-permission gate (#1113) is answered the way the live host answers it: from the plugin's
    **real** manifest, the one this build bundles. So this seam is crossed with `cadre.git-panel`'s
    own declared permissions rather than a stubbed `true` — if that manifest ever stopped declaring a
    `data:*` value, the panel would read nothing again, and this file would say so.
  */
  const manifest = bundledPluginManifest(PLUGIN);
  const session = new PluginBridgeSession(
    IDENTITY, () => true, Date.now, undefined,
    (request) => pluginDataRegistration(request, dependencies),
    undefined,
    () => declaresDataPermission(manifest?.permissions),
  );
  const channel = new MessageChannel();
  channel.port1.onmessage = (event: MessageEvent) => {
    void session.handle(event.data).then((response) => {
      if (response !== undefined) postPluginBridgeOutcome(channel.port1, response);
    });
  };
  channel.port1.start();

  const bridge = new CadreBridge({ label: "git-panel", callTimeoutMs: 2_000 });
  const connected = bridge.connect();
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent,
    ports: [channel.port2],
    data: { type: "cadre-plugin-bridge.init", ...IDENTITY },
  }));
  await connected;
  return { bridge, session };
}

/** One `plugin.data.*` call, made the way the panel makes it — through the frame's own runtime. */
function read(bridge: CadreBridge, method: string, params: unknown): Promise<unknown> {
  return bridge.call(method, params);
}

describe("plugin.data.* across the host-frame seam", () => {
  it("resolves the reader's value bare, with no envelope around it", async () => {
    const { bridge, session } = await seam();
    try {
      const answer = await read(bridge, PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION });
      /*
        The finding, as an assertion. `answer` is the projection itself -- an object whose keys are
        the reader's own fields -- so a frame reads `answer.cwd` and `answer.name` directly, exactly
        as the panel's `contract.ts` types describe them.

        The two negatives are the load-bearing ones. `cadre.git-panel`'s `read()`
        (`git-panel/view.ts:45`) tests `envelope?.ok === true` and yields `{ ok: false }` for every
        reply that fails it, which is every reply this host sends -- so it draws its failure copy for
        a read that succeeded. Whoever next reaches for a status field has this case to argue with.
      */
      expect(answer).toMatchObject({ sessionId: SESSION, name: SESSION });
      expect(answer).not.toHaveProperty("ok");
      expect(answer).not.toHaveProperty("value");
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("rejects with the host's own refusal rather than resolving an envelope", async () => {
    const { bridge, session } = await seam();
    try {
      /*
        A refusal is an error frame, not a resolved `{ ok: false }`. That is why a frame needs no
        status field to inspect: the rejection *is* the signal, and catching it is the whole of what
        a caller has to do to tell "answered" from "refused".

        **The message is asserted, not just that something threw**, and that is not pedantry:
        `rejects.toThrow()` alone is satisfied by the runtime's own `"… call timed out."`, so a host
        that stopped answering refusals altogether would leave this case green after a four-second
        wait. Pin whichever refusal the host actually produces:

        - an **unknown family member** is refused by name -- `no handler registered for "…"`, which
          is *not* a leak despite naming the method, because the frame chose that string itself;
        - a member called with a session **outside the caller's anchors** is refused with the
          bridge's generic failure, the same string a thrown handler gets, because here the frame
          must learn nothing about why.

        Before this the first assertion expected {@link PLUGIN_BRIDGE_GENERIC_FAILURE} for both, and
        the mismatch is worth keeping in mind: the two refusals are deliberately different kinds of
        message, and the test now says which is which rather than accepting either.
      */
      await expect(read(bridge, `${PLUGIN_DATA_METHODS.machine}.nope`, {}))
        .rejects.toThrow(/no handler registered/);
      await expect(read(bridge, PLUGIN_DATA_METHODS.sessionsSubagents, { sessionId: "s-other" }))
        .rejects.toThrow(PLUGIN_BRIDGE_GENERIC_FAILURE);
      // And neither by timing out: a slow failure and a refusal must not be one observation.
      await expect(read(bridge, `${PLUGIN_DATA_METHODS.machine}.nope`, {})).rejects.not.toThrow(/timed out/);
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("keeps a redacted path redacted across the channel", async () => {
    const { bridge, session } = await seam();
    try {
      // `redactionFor` declares `{ paths: true }` for a session projection and `cwd` is the field it
      // acts on. The projection has to survive the structured clone un-undone -- the seam is the one
      // place a redaction could be reversed by a re-read, and this is that place, asserted.
      const answer = await read(bridge, PLUGIN_DATA_METHODS.sessionsSummary, { sessionId: SESSION }) as { cwd?: string };
      expect(answer.cwd).toBe("…/alpha");
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("carries every method the reference consumer's manifest declares, bare", async () => {
    const { bridge, session } = await seam();
    try {
      /*
        The whole of what the reference consumer does, end to end: `cadre.git-panel`'s three reads,
        driven through its own runtime call. Two of the three are daemon-forwarded and one is
        client-sourced, and the point of driving all three here is that a frame does not have to
        know which -- both sources resolve to their reader's value and nothing else. That uniformity
        is what makes a wrapper on one arm only (the shape a partial fix would take) a defect rather
        than a preference, so it is asserted rather than assumed.
      */
      for (const method of GIT_PANEL_READS) {
        const answer = await read(bridge, method, { sessionId: SESSION });
        /*
          **The stub's own value, not merely "something arrived".** `toBeDefined()` plus two negative
          checks would be satisfied by `{}`, by `{ data: … }`, or by the wire frame itself — so the
          case would not actually establish the contract it is named for. Each method's stub returns
          a distinguishable marker, and this is what says the reader's value is what arrived.
        */
        const expected = method === PLUGIN_DATA_METHODS.sessionsEvents
          // A page: the family clamps it, so the shape that survives is the daemon's own record.
          ? { type: "session.history.result", sessionId: SESSION, hasMore: false, events: [HISTORY_EVENT] }
          : { from: method.split(".").pop() };
        expect(answer, method).toMatchObject(expected);
        expect(answer, method).not.toHaveProperty("ok");
        expect(answer, method).not.toHaveProperty("value");
      }
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });
});

/**
 * The three surfaces the `cadre.core` pane renders — subagents, the plan and loop status — read the
 * way that pane's frame will read them: through `CadreBridge.call`, over the real channel.
 *
 * The contract cases above establish the *shape* of the boundary with `cadre.git-panel`'s reads. The
 * cases here are about what the data actually says for a session with an agent running and a plan on
 * the board, because that is the answer the pane's designer needs and the one that decides whether
 * the plugin can be built at all. What each is *for* is stated with it.
 */
describe("the three surfaces a session pane renders", () => {
  const CHILD = "s-child";

  /** A parent with one child, the parent's transcript holding a live `subagent` snapshot. */
  function withChild(): PluginDataDeps {
    return deps({}, {
      sessions: new Map([
        [SESSION, summary()],
        [CHILD, {
          sessionId: CHILD,
          machineId: MACHINE,
          vendor: "claude",
          cwd: "/repo/alpha",
          name: CHILD,
          status: "running",
          startedAt: "2026-09-02T10:00:01Z",
          lastSeq: 1,
          state: "alive",
          parentSessionId: SESSION,
          parentToolCallId: "toolu_1",
        }],
      ]),
      transcripts: new Map([[SESSION, [{
        type: "session.event",
        sessionId: SESSION,
        seq: 4,
        ts: "2026-09-02T10:02:00Z",
        event: {
          kind: "subagent",
          data: {
            subagentId: "a-1",
            toolCallId: "toolu_1",
            status: "running",
            agentType: "Explore",
            description: "find the router",
            totalTokens: 4200,
            toolUses: 7,
            durationMs: 12_000,
            lastToolName: "Grep",
            canStop: true,
            canBackground: false,
          },
        },
      } as unknown as SessionEventMsg]]]),
    });
  }

  it("delivers a subagent's live progress and the flags a display draws controls from", async () => {
    /*
      **What this settles for the pane.** `sessions.subagents` is a *live* read — the child's roster
      row joined to the newest `subagent` snapshot on the parent's transcript — so status, activity,
      token count and elapsed time are all present and current, and a pane polling it shows progress
      rather than a list of names.

      The two flags are the part a display cannot do without: `status: "running"` does not tell you
      whether stopping the agent would be accepted, and the host's own header reads `canStop` /
      `canBackground` off the same fold to decide whether to draw the buttons
      (`components/SubagentHeader.tsx`). They are asserted here rather than in the layer's test
      because a field the layer carries and the *bridge* drops is a field the pane never sees.
    */
    const { bridge, session } = await seam(withChild());
    try {
      const answer = await read(bridge, PLUGIN_DATA_METHODS.sessionsSubagents, { sessionId: SESSION }) as Record<string, unknown>[];
      expect(answer).toHaveLength(1);
      expect(answer[0]).toMatchObject({
        sessionId: CHILD,
        status: "running",
        agentType: "Explore",
        description: "find the router",
        activity: "Grep",
        toolCalls: 7,
        totalTokens: 4200,
        durationMs: 12_000,
        canStop: true,
      });
      // `false` arrives as `false`, not as an absent key: the vendor said "not in the background",
      // and a pane deciding whether to offer that control needs the difference.
      expect(answer[0]).toHaveProperty("canBackground", false);
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("delivers a plan through `sessions.events` with the entry shape a checklist renders", async () => {
    const plan = { entries: [{ content: "wire the router", priority: "high", status: "in_progress" }] };
    const { bridge, session } = await seam(deps({
      readSessionHistory: async (sessionId: string) => ({
        type: "session.history.result",
        requestId: "r-1",
        machineId: MACHINE,
        sessionId,
        events: [
          { seq: 1, ts: "2026-09-02T10:00:00Z", event: { kind: "user_message", data: { text: "go" } } },
          { seq: 2, ts: "2026-09-02T10:01:00Z", event: { kind: "plan", data: plan } },
        ],
        hasMore: false,
      }),
    }));
    try {
      const answer = await read(bridge, PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION }) as {
        events: { event: { kind: string; data: unknown } }[];
      };
      const entry = answer.events.find((item) => item.event.kind === "plan");
      expect(entry).toBeDefined();
      // The ACP entry shape, unchanged: `content` / `priority` / `status`.
      expect(entry?.event.data).toEqual(plan);
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("keeps the current plan, never a superseded one, when a page is over budget (#1162)", async () => {
    /*
      **The hazard a plan-reading pane used to have to design around, closed at the boundary.**

      A `plan` is a *replacement*: the newest event is the whole state and every earlier one is
      superseded. `clampHistoryPage` used to fit a page by keeping events from the head of the array,
      and the daemon returns history **oldest first** — so an over-budget page kept the older plan
      and dropped the newer one, and paging could not recover it because the daemon's cursor is the
      window's *oldest* line (`cadre-adapter/src/history.rs`: `start = lines.first().offset`).

      The clamp now places the newest event of each replacement kind first and drops an earlier one
      whenever the newest did not fit, so a page that holds a plan holds the window's newest — and
      `skippedKinds` says whether a plan was among what went. Driven through a real `MessageChannel`
      and the frame's own `CadreBridge`, the same page that used to deliver only STALE.
    */
    const stale = { entries: Array.from({ length: 30 }, (_, i) => ({ content: `STALE ${i}`, priority: "high", status: "pending" })) };
    const current = { entries: Array.from({ length: 30 }, (_, i) => ({ content: `CURRENT ${i}`, priority: "high", status: "in_progress" })) };
    const { bridge, session } = await seam(deps({
      readSessionHistory: async (sessionId: string) => ({
        type: "session.history.result",
        requestId: "r-1",
        machineId: MACHINE,
        sessionId,
        hasMore: true,
        events: [
          { seq: 1, ts: "2026-09-02T10:00:00Z", event: { kind: "user_message", data: { text: "go" } } },
          { seq: 2, ts: "2026-09-02T10:01:00Z", event: { kind: "plan", data: stale } },
          ...Array.from({ length: 5 }, (_, i) => ({
            seq: 3 + i,
            ts: "2026-09-02T10:02:00Z",
            event: { kind: "tool_call", data: { name: "Bash", input: { command: "y".repeat(3000) } } },
          })),
          { seq: 9, ts: "2026-09-02T10:03:00Z", event: { kind: "plan", data: current } },
        ],
      }),
    }));
    try {
      const answer = await read(bridge, PLUGIN_DATA_METHODS.sessionsEvents, { sessionId: SESSION, maxBytes: 16 * 1024 }) as {
        events: { event: { kind: string; data: { entries: { content: string }[] } } }[];
        skipped?: number;
        skippedKinds?: string[];
      };
      expect(answer.skipped).toBeGreaterThan(0);
      const plans = answer.events.filter((item) => item.event.kind === "plan");
      // The current plan survived, and a fold over this page ("the last plan in it") shows the
      // checklist the agent is working. The superseded one may stay beside it as history -- it is
      // older than the current one, so it cannot be mistaken for the state -- and what went to make
      // room is tool output, which `skippedKinds` says.
      expect(plans.at(-1)?.event.data.entries[0]?.content).toBe("CURRENT 0");
      expect(answer.skippedKinds).toEqual(["tool_call"]);
      expect(answer.events.map((item) => (item as unknown as { seq: number }).seq)).toEqual(
        [...answer.events.map((item) => (item as unknown as { seq: number }).seq)].sort((a, b) => a - b),
      );
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("delivers the session's loop, folded the way the Summary card folds it (#1161)", async () => {
    /*
      **The loop-status answer.** The engine emits a `loop` event on the daemon's numbered live
      stream only (`cadre-daemon`'s `publish_loop` -> `emit_in_stream`), never into the vendor
      transcript `sessions.events` pages, so the only place a client holds one is its live stream.
      `sessions.loop` folds that with `automationOf` -- the Summary card's own fold -- and answers the
      newest well-formed loop in the protocol's `LoopData` shape: `schedule` nested, as on the wire.

      Two loop events are on the stream, the older one superseded; a malformed third (an `interval`
      with no period) must not replace the good one, which is the card's rule too.
    */
    const loopEvent = (seq: number, data: unknown) => ({
      type: "session.event", sessionId: SESSION, seq, ts: "2026-09-02T10:05:00Z", event: { kind: "loop", data },
    } as unknown as SessionEventMsg);
    const { bridge, session } = await seam(deps({}, {
      transcripts: new Map([[SESSION, [
        loopEvent(5, { status: "active", source: "cadre", schedule: { mode: "interval", everySeconds: 60 }, prompt: "old", fires: 0 }),
        loopEvent(6, {
          status: "active", source: "cadre", schedule: { mode: "interval", everySeconds: 300 }, prompt: "check the build",
          fires: 2, maxFires: 10, nextFireAt: "2026-09-02T10:10:00Z", lastFireAt: "2026-09-02T10:05:00Z",
        }),
        loopEvent(7, { status: "active", source: "cadre", schedule: { mode: "interval" }, prompt: "broken", fires: 3 }),
      ]]]),
    }));
    try {
      const answer = await read(bridge, PLUGIN_DATA_METHODS.sessionsLoop, { sessionId: SESSION });
      expect(answer).toEqual({
        sessionId: SESSION,
        held: true,
        loop: {
          status: "active",
          source: "cadre",
          schedule: { mode: "interval", everySeconds: 300 },
          prompt: "check the build",
          fires: 2,
          maxFires: 10,
          nextFireAt: "2026-09-02T10:10:00Z",
          lastFireAt: "2026-09-02T10:05:00Z",
        },
      });
      // A prompt is the conversation, so it is withheld only on request -- as `sessions.summary`'s is.
      const redacted = await read(bridge, PLUGIN_DATA_METHODS.sessionsLoop, { sessionId: SESSION, redactPrompts: true }) as { loop: { prompt: string } };
      expect(redacted.loop.prompt).toBe("[redacted]");
      // And behind the same scope as its siblings: a session outside the anchors is refused.
      await expect(read(bridge, PLUGIN_DATA_METHODS.sessionsLoop, { sessionId: "s-other" }))
        .rejects.toThrow(PLUGIN_BRIDGE_GENERIC_FAILURE);
    } finally {
      bridge.dispose();
      session.dispose();
    }
  });

  it("says whether an absent loop means anything", async () => {
    // No live stream held: this client never attached, so "no loop" is not an answer.
    const unheld = await seam();
    try {
      expect(await read(unheld.bridge, PLUGIN_DATA_METHODS.sessionsLoop, { sessionId: SESSION })).toEqual({ sessionId: SESSION, held: false });
    } finally {
      unheld.bridge.dispose();
      unheld.session.dispose();
    }
    // A live stream with no loop on it: none that the client holds -- the Summary card's answer too.
    // Not proof of none: the daemon's replay ring is bounded, so a loop event can age out of it.
    const held = await seam(deps({}, { transcripts: new Map([[SESSION, []]]) }));
    try {
      expect(await read(held.bridge, PLUGIN_DATA_METHODS.sessionsLoop, { sessionId: SESSION })).toEqual({ sessionId: SESSION, held: true });
    } finally {
      held.bridge.dispose();
      held.session.dispose();
    }
  });
});
