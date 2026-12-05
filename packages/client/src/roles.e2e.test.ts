/**
 * Roles, enforced by a **real `cadred`** in its own process rather than by a manager this file
 * built. What is under test is unchanged: the daemon is the only thing that may refuse a send, and
 * both clients have to hear about the role change.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, waitFor, type RunningDaemon, loopbackTokenOf } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

function roleOf(store: ReturnType<typeof createSessionStore>, sessionId: string, userId: string) {
  return (store.getState().presence.get(sessionId) ?? []).find((v) => v.userId === userId)?.role;
}
function userMessages(store: ReturnType<typeof createSessionStore>, sessionId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).filter((e) => e.event.kind === "user_message");
}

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

describe("roles end-to-end", () => {
  it("owner can demote a collaborator to observer (blocking their send) and promote back", async () => {
    // `keepOpen`: this test sends messages, and a conversation whose agent has exited is `dead` -
    // writing to a dead one awakens it rather than delivering. Keeping the agent alive is what
    // makes this a test about multi-human writing rather than about the awaken path.
    daemon = await startDaemon({ fake: { scripted: [], keepOpen: true } });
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

    // Alice is owner; Bob defaults to collaborator.
    await waitFor(
      () => roleOf(bob.store, sessionId, "u-a") === "owner" && roleOf(bob.store, sessionId, "u-b") === "collaborator",
      "the two default roles never both arrived",
    );

    // Bob (collaborator) can send.
    bob.controller.sendInput(sessionId, "bob first");
    /*
      **`flushQueued` after every send in this file, because `FakeAdapter` never settles a turn.** A
      send while the lifecycle says `running` waits for the turn boundary (design 2026-09-01), and
      this fixture's agent emits only its scripted events at start — so the first delivered message
      leaves the session `running` for ever and every later send would queue behind it. This is the
      deliberate "send it now", and it is a no-op when nothing is queued, so it changes nothing about
      what this test is checking: who is *allowed* to send.
    */
    bob.controller.flushQueued(sessionId);
    await waitFor(
      () => userMessages(bob.store, sessionId).some((e) => (e.event.data as { text?: string }).text === "bob first"),
      "a collaborator's message was not broadcast",
    );
    await waitFor(() => observed.sent().includes("bob first"), "a collaborator's message never reached the agent");

    // Alice demotes Bob to observer; both clients see the new role.
    alice.controller.grantRole(sessionId, "u-b", "observer");
    await waitFor(() => roleOf(bob.store, sessionId, "u-b") === "observer", "the demotion never reached Bob");

    // Bob's send is now rejected: no new user_message; Bob receives an error.
    const before = userMessages(bob.store, sessionId).length;
    bob.controller.sendInput(sessionId, "bob blocked");
    await waitFor(
      () =>
        (bob.store.getState().transcripts.get(sessionId) ?? []).some(
          (e) => e.event.kind === "error" && /observer/i.test(String((e.event.data as { message?: string }).message ?? "")),
        ),
      "the refusal never reached Bob",
    );
    expect(userMessages(bob.store, sessionId).length).toBe(before);
    // The refusal has to stop the message at the daemon, not merely leave it out of the broadcast:
    // an observer whose text still reached the CLI would pass every store-side assertion above.
    expect(observed.sent()).not.toContain("bob blocked");

    // Alice promotes Bob back; he can send again.
    alice.controller.grantRole(sessionId, "u-b", "collaborator");
    await waitFor(() => roleOf(bob.store, sessionId, "u-b") === "collaborator", "the promotion never reached Bob");
    bob.controller.sendInput(sessionId, "bob again");
    bob.controller.flushQueued(sessionId);
    await waitFor(
      () => userMessages(bob.store, sessionId).some((e) => (e.event.data as { text?: string }).text === "bob again"),
      "a re-promoted collaborator was still refused",
    );
    await waitFor(() => observed.sent().includes("bob again"), "the re-promoted message never reached the agent");
  }, DAEMON_TEST_TIMEOUT_MS);
});
