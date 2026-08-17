/**
 * Two viewers, one question, and a **real `cadred`** deciding who answered it.
 *
 * The daemon is the Rust binary in its own process (see `test-support/rust-daemon.ts`); the agent
 * is scripted through `CADRE_FAKE_ADAPTER`. Everything above the socket — three engines, three
 * stores, three controllers — is the shipping client, which is the half this suite is about.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, waitFor, type RunningDaemon } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

function resolvedIn(store: ReturnType<typeof createSessionStore>, sessionId: string, requestId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
}

let daemon: RunningDaemon | undefined;
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.map((e) => e.disconnect()));
  engines.length = 0;
  await daemon?.stop();
  daemon = undefined;
});

function makeClient(url: string, userId: string, name: string): { store: ReturnType<typeof createSessionStore>; controller: Controller } {
  const store = createSessionStore();
  store.getState().setDaemonUrl(url);
  store.getState().setUserId(userId);
  store.getState().setName(name);
  const engine = createEngine();
  engines.push(engine);
  const controller = createController(store, engine);
  return { store, controller };
}

describe("multi-viewer approval end-to-end", () => {
  it("attributes the decision, ignores the loser, and replays for late-joiners", async () => {
    // Scripted adapter emits one permission_request when the session starts.
    daemon = await startDaemon({
      fake: {
        scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
        // Kept alive across the approval round-trip: a stream that closes in the same tick as the
        // request is a CLI that exited holding it, and the daemon withdraws a departed agent's
        // questions rather than letting a decision be recorded against nothing.
        keepOpen: true,
      },
    });
    const observed = daemon;
    const url = daemon.url;

    const alice = makeClient(url, "u-a", "Alice");
    const bob = makeClient(url, "u-b", "Bob");
    await alice.controller.connect();
    await bob.controller.connect();

    alice.controller.spawn("local", "claude", process.cwd());
    await waitFor(() => alice.store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...alice.store.getState().sessions.keys()][0];
    await waitFor(() => bob.store.getState().sessions.has(sessionId), "Bob never heard about the session");

    alice.controller.openSession(sessionId);
    bob.controller.openSession(sessionId);

    // Both viewers see the pending permission_request.
    await waitFor(
      () => (bob.store.getState().transcripts.get(sessionId) ?? []).some((e) => e.event.kind === "permission_request"),
      "Bob never saw the pending request",
    );

    /*
      Alice approves; both clients see the resolution attributed to Alice.

      **Waited on both stores, and that is a fix rather than belt-and-braces.** This waited on Bob's
      alone and then read Alice's, which assumes the daemon's broadcast reaches the two sockets in a
      known order. It does not: `emit_session_event` fans out over the session's subscribers and
      nothing orders Alice before Bob, so a 10 ms poll landing between the two writes saw Bob's copy
      and asserted against Alice's `undefined`. It failed once in CI (run 32049581536) and passed in
      the two runs either side of it on the same code, which is the signature.
    */
    alice.controller.decide(sessionId, "r-1", "allow");
    await waitFor(
      () => !!resolvedIn(bob.store, sessionId, "r-1") && !!resolvedIn(alice.store, sessionId, "r-1"),
      "the resolution never reached both viewers",
    );
    const ev = resolvedIn(alice.store, sessionId, "r-1");
    expect(ev && (ev.event.data as { name: string; decision: string })).toMatchObject({ name: "Alice", decision: "allow" });
    // ...and the agent was told, attributed to the same person. Read from the fake's observation
    // file, which is where `fake.decisions` used to be read off the object.
    expect(observed.decisions()).toEqual([
      { requestId: "r-1", decision: "allow", scope: "once", by: { userId: "u-a", name: "Alice" } },
    ]);

    // Bob's late duplicate decision is ignored - still exactly one approval_resolved.
    bob.controller.decide(sessionId, "r-1", "deny");
    await new Promise((r) => setTimeout(r, 250));
    const count = (bob.store.getState().transcripts.get(sessionId) ?? []).filter(
      (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === "r-1",
    ).length;
    expect(count).toBe(1);
    // The stronger form of the same claim, and the one the store alone cannot make: the *agent* was
    // never told twice, so a duplicate that was merely not broadcast would still fail here.
    expect(observed.decisions()).toHaveLength(1);

    // A late-joiner replays the resolution on attach.
    const carol = makeClient(url, "u-c", "Carol");
    await carol.controller.connect();
    carol.controller.openSession(sessionId);
    await waitFor(() => !!resolvedIn(carol.store, sessionId, "r-1"), "the late joiner replayed no resolution");
    expect((resolvedIn(carol.store, sessionId, "r-1")!.event.data as { name: string }).name).toBe("Alice");
  }, DAEMON_TEST_TIMEOUT_MS);
});
