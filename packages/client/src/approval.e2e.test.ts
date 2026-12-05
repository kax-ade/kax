/**
 * Two viewers, one question, and a **real `cadred`** deciding who answered it.
 *
 * The daemon is the Rust binary in its own process (see `test-support/rust-daemon.ts`); the agent
 * is scripted through `CADRE_FAKE_ADAPTER`. Everything above the socket — three engines, three
 * stores, three controllers — is the shipping client, which is the half this suite is about.
 */
import { describe, it, expect, afterEach } from "vitest";
import {
  DAEMON_TEST_TIMEOUT_MS,
  interceptingProxy,
  startDaemon,
  waitFor,
  type InterceptingProxy,
  type RunningDaemon,
  loopbackTokenOf,
} from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

function resolvedIn(store: ReturnType<typeof createSessionStore>, sessionId: string, requestId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
}

let daemon: RunningDaemon | undefined;
let proxy: InterceptingProxy | undefined;
const engines: Engine[] = [];
const controllers: Controller[] = [];
afterEach(async () => {
  for (const c of controllers) c.dispose?.();
  controllers.length = 0;
  await Promise.all(engines.map((e) => e.disconnect()));
  engines.length = 0;
  await proxy?.close();
  proxy = undefined;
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
  const controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
  controllers.push(controller);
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
    // The claimed name, marked as claimed: both viewers are on the daemon's own socket (#893).
    expect(ev && (ev.event.data as { name: string; decision: string })).toMatchObject({
      name: "Alice",
      decision: "allow",
      origin: "local",
    });
    /*
      ...and the agent was told, attributed to the same person. Read from the fake's observation
      file, which is where `fake.decisions` used to be read off the object.

      **Waited for, and for the same reason the store wait above is waited for.** The broadcast the
      two viewers just observed orders nothing against this: `state.rs::resolve_decision` hands the
      delivery to `spawn_decision_delivery` — a fire-and-forget `tokio::spawn` — and only *then*
      calls `emit_session_event`. So a store event is once again a proxy for a third party's state,
      and this third party is a **different process** writing a file. Reading it the instant the
      broadcast lands asserts against whatever the fake had flushed by then.
    */
    await waitFor(() => observed.decisions().length === 1, "the agent was never told about the decision");
    expect(observed.decisions()).toEqual([
      { requestId: "r-1", decision: "allow", scope: "once", by: { userId: "u-a", name: "Alice (local, unverified)" } },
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

  /*
    **The flake above, made deterministic** — which is the part of #250 that a corrected assertion
    cannot supply on its own. The test before this one now waits on both stores; that it *passes*
    is no evidence, because the broken version passed too on all but one CI run.

    So take the interleaving out of the scheduler's hands entirely. Alice reaches the daemon through
    a proxy, and `proxy.hold()` stops delivering to her: not "later than Bob" but **nothing at all**
    until this test says so. The middle assertion is literally the one #250 was filed about — "wait
    on Bob, read Alice" — and it is now false by construction on every machine at every load, which
    is what says the two-store wait above is load-bearing rather than decorative.

    A 400 ms delay on Alice's link was the first attempt and is worth naming as the wrong answer:
    it made the demonstration of a race depend on Bob's arrival being *observed* inside a wall-clock
    window, so a busy runner could deliver Alice's copy before the poll saw Bob's and the
    demonstration would flake. Proving a race with a race is the original bug one layer down.

    Note what is *not* being claimed: nothing here asserts a bound on how far apart two viewers may
    be. Delivery order between subscribers is unspecified by design (`emit_session_event` fans out
    and orders nothing), and this test asserts only that a spec must not depend on it.
  */
  it("does not let one viewer's copy stand in for another's", async () => {
    daemon = await startDaemon({
      fake: { scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }], keepOpen: true },
    });
    proxy = await interceptingProxy(daemon.url);

    const alice = makeClient(proxy.url, "u-a", "Alice");
    const bob = makeClient(daemon.url, "u-b", "Bob");
    await alice.controller.connect();
    await bob.controller.connect();

    // Bob spawns rather than Alice, so the session id is readable from a store this test is about
    // to stop feeding.
    bob.controller.spawn("local", "claude", process.cwd());
    await waitFor(() => bob.store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...bob.store.getState().sessions.keys()][0];
    await waitFor(() => alice.store.getState().sessions.has(sessionId), "Alice never heard about the session");

    alice.controller.openSession(sessionId);
    bob.controller.openSession(sessionId);
    await waitFor(
      () => (alice.store.getState().transcripts.get(sessionId) ?? []).some((e) => e.event.kind === "permission_request"),
      "Alice never saw the pending request",
    );

    // From here Alice hears nothing. Her *commands* still reach the daemon — the link is one-way
    // silent, not the client stalled — so she is still the one who decides.
    proxy.hold();
    alice.controller.decide(sessionId, "r-1", "allow");
    await waitFor(() => !!resolvedIn(bob.store, sessionId, "r-1"), "the resolution never reached Bob");
    // The removed assertion, at the instant the removed version ran it.
    expect(resolvedIn(alice.store, sessionId, "r-1")).toBeUndefined();

    // The replacement converges once the link is restored, and on the store it goes on to read.
    proxy.release();
    await waitFor(() => !!resolvedIn(alice.store, sessionId, "r-1"), "the resolution never reached Alice");
    expect(resolvedIn(alice.store, sessionId, "r-1")!.event.data as { name: string; decision: string }).toMatchObject({
      name: "Alice",
      decision: "allow",
    });
  }, DAEMON_TEST_TIMEOUT_MS);
});
