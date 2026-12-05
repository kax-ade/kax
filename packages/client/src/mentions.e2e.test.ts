/**
 * @-mentions end to end, two clients against a **real `cadred`** in its own process.
 *
 * Everything else about this feature is tested against a boundary: the daemon's unit tests know what
 * `FakeAdapter` received, the client's know what the store did with a hand-made event. Neither can
 * say that the two agree. This one drives the real binary through the real socket, so it is the only
 * place the whole claim is checked at once — a message addressed to a colleague is logged, badges
 * them, **does not reach the agent**, and is carried into the next turn that does.
 *
 * Small and separate from `multihuman.e2e.test.ts` deliberately: CI shards by file, and that one is
 * already the slow multi-daemon case.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, type RunningDaemon, loopbackTokenOf } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";
import { pendingFor } from "./components/transcript/mentions.js";

let daemon: RunningDaemon | undefined;
const engines: Engine[] = [];
const controllers: Controller[] = [];
afterEach(async () => {
  for (const c of controllers) c.dispose?.();
  controllers.length = 0;
  await Promise.all(engines.map((e) => e.disconnect()));
  engines.length = 0;
  await daemon?.stop();
  daemon = undefined;
});

function makeClient(url: string, userId: string, name: string) {
  const store = createSessionStore();
  store.getState().setDaemonUrl(url);
  store.getState().setUserId(userId);
  store.getState().setName(name);
  const engine = createEngine();
  engines.push(engine);
  const controller: Controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
  controllers.push(controller);
  return { store, controller };
}

/** What this client thinks it is owed in `sessionId`, through the selector the sidebar uses. */
function badge(store: ReturnType<typeof createSessionStore>, sessionId: string): number {
  const state = store.getState();
  return pendingFor(state.mentions.get(sessionId), state.userId);
}

describe("@-mentions end-to-end", () => {
  it("refreshes a saved local display name for every viewer without reconnecting", async () => {
    daemon = await startDaemon({ fake: { scripted: [], keepOpen: true } });
    const observed = daemon;
    const alice = makeClient(daemon.url, "u-a", "Alice");
    const bob = makeClient(daemon.url, "u-b", "Bob");
    try {
      await alice.controller.connect();
      await bob.controller.connect();
      alice.controller.spawn("local", "claude", process.cwd());
      await observed.waitFor(() => alice.store.getState().sessions.size === 1, "no session was created");
      const sessionId = [...alice.store.getState().sessions.keys()][0];
      await observed.waitFor(() => bob.store.getState().sessions.has(sessionId), "Bob did not see the session");
      alice.controller.attach(sessionId);
      bob.controller.attach(sessionId);
      await observed.waitFor(
        () => (bob.store.getState().presence.get(sessionId)?.length ?? 0) === 2,
        "both clients did not attach",
      );
      alice.store.getState().setName("Ada Lovelace");
      await observed.waitFor(
        () => bob.store.getState().presence.get(sessionId)?.find((viewer) => viewer.userId === "u-a")?.name === "Ada Lovelace",
        "the daemon did not broadcast the changed local name",
      );
      expect(alice.store.getState().connection).toBe("connected");
      expect(bob.store.getState().knownUsers.get("u-a")?.name).toBe("Ada Lovelace");
    } finally {
      alice.controller.dispose?.();
      bob.controller.dispose?.();
    }
  }, DAEMON_TEST_TIMEOUT_MS);

  it("holds a mention back from the agent, badges the recipient, and carries it on the next turn", async () => {
    // `keepOpen`, for the reason `multihuman.e2e.test.ts` gives: a conversation whose agent has
    // exited is `dead`, and writing to a dead one awakens it rather than delivering — which would
    // make this a test of the awaken path instead.
    daemon = await startDaemon({ fake: { scripted: [], keepOpen: true } });
    const observed = daemon;
    const url = daemon.url;

    const alice = makeClient(url, "u-a", "Alice");
    const bob = makeClient(url, "u-b", "Bob");
    await alice.controller.connect();
    await bob.controller.connect();

    alice.controller.spawn("local", "claude", process.cwd());
    await observed.waitFor(() => alice.store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...alice.store.getState().sessions.keys()][0];
    await observed.waitFor(() => bob.store.getState().sessions.has(sessionId), "Bob never heard about the session");

    // Both attached, so Bob is somebody the daemon has heard of and may therefore be mentioned.
    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);
    await observed.waitFor(
      () => (alice.store.getState().presence.get(sessionId)?.length ?? 0) === 2,
      "the two viewers never appeared in one presence snapshot",
    );

    // --- the mention: logged, badged, and withheld ---
    alice.controller.sendInput(sessionId, "@Bob can you check the staging creds?", [
      { userId: "u-b", name: "Bob", start: 0, len: 4 },
    ]);

    await observed.waitFor(() => badge(bob.store, sessionId) === 1, "Bob was never badged");
    // Alice sent it, so Alice is owed nothing by it.
    expect(badge(alice.store, sessionId)).toBe(0);
    // Everyone can read it...
    await observed.waitFor(
      () =>
        (bob.store.getState().transcripts.get(sessionId) ?? []).some(
          (e) =>
            e.event.kind === "user_message" &&
            (e.event.data as { text?: string }).text === "@Bob can you check the staging creds?",
        ),
      "Bob never saw the mention in the transcript",
    );
    // ...and the agent has not. **The assertion the whole feature exists for**, and the one no
    // store-level test can make: `sent()` is what the binary actually handed to the CLI.
    expect(observed.sent()).toEqual([]);

    // --- the reply: clears the sender's own badge, still withheld ---
    bob.controller.sendInput(sessionId, "@Alice rotated them, they're in 1Password", [
      { userId: "u-a", name: "Alice", start: 0, len: 6 },
    ]);
    await observed.waitFor(() => badge(bob.store, sessionId) === 0, "Bob's badge never cleared after he replied");
    await observed.waitFor(() => badge(alice.store, sessionId) === 1, "Alice was never badged by the reply");
    expect(observed.sent()).toEqual([]);

    // --- the flush: one turn, carrying both ---
    alice.controller.sendInput(sessionId, "ok, deploy to staging");
    /*
      **`flushQueued` because this fixture's agent never settles a turn.** A send while the lifecycle
      says `running` now waits for the turn boundary (design 2026-09-01), and `FakeAdapter` emits only
      its scripted events at start. It is a no-op when nothing is queued, so the two queues stay
      independent here: the *held* exchange this test is about is drained by the message reaching the
      agent, whichever route it took.
    */
    alice.controller.flushQueued(sessionId);
    await observed.waitFor(() => observed.sent().length === 1, "the flushing message never reached the agent");

    const [turn] = observed.sent();
    expect(turn).toContain("<human-side-conversation>");
    expect(turn).toContain("not addressed to you");
    // Carried **without** the `@` runs, and attributed on the left of each line instead.
    expect(turn).toContain("Alice -> @Bob: can you check the staging creds?");
    expect(turn).toContain("Bob -> @Alice: rotated them, they're in 1Password");
    expect(turn.endsWith("ok, deploy to staging")).toBe(true);
    // Alice spoke, so her badge went with it.
    await observed.waitFor(() => badge(alice.store, sessionId) === 0, "Alice's badge never cleared");

    // And the queue is drained: a second plain message carries nothing.
    alice.controller.sendInput(sessionId, "and restart the workers");
    alice.controller.flushQueued(sessionId);
    await observed.waitFor(() => observed.sent().length === 2, "the second message never arrived");
    expect(observed.sent()[1]).toBe("and restart the workers");
  }, DAEMON_TEST_TIMEOUT_MS);

  it("delivers a message whose mention names somebody the session has never heard of", async () => {
    // The failure direction that matters most: a stale roster must cost the *mention*, never the
    // message. If this regresses, somebody's typed sentence disappears into a queue nobody drains
    // and they are told it was sent.
    daemon = await startDaemon({ fake: { scripted: [], keepOpen: true } });
    const observed = daemon;
    const alice = makeClient(daemon.url, "u-a", "Alice");
    await alice.controller.connect();

    alice.controller.spawn("local", "claude", process.cwd());
    await observed.waitFor(() => alice.store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...alice.store.getState().sessions.keys()][0];
    alice.controller.attach(sessionId);

    alice.controller.sendInput(sessionId, "@Nobody are you there?", [
      { userId: "u-ghost", name: "Nobody", start: 0, len: 7 },
    ]);
    await observed.waitFor(() => observed.sent().length === 1, "the message was held for a mention nobody honoured");
    expect(observed.sent()).toEqual(["@Nobody are you there?"]);
  }, DAEMON_TEST_TIMEOUT_MS);
});
