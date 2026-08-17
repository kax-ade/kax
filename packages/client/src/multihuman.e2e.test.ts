/**
 * Two people in one conversation, against a **real `cadred`** in its own process.
 *
 * The daemon used to be constructed here; it is now the Rust binary, driven through the same socket
 * the app uses (see `test-support/rust-daemon.ts`). What is under test is unchanged: presence
 * dedup, attribution, and that both clients converge on the same roster.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, waitFor, type RunningDaemon } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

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

describe("multi-human end-to-end", () => {
  it("two clients see each other's presence (deduped) and attributed messages", async () => {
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
    // Bob learns about the session via the lifecycle broadcast.
    await waitFor(() => bob.store.getState().sessions.has(sessionId), "Bob never heard about the session");

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Both clients converge on a 2-viewer presence snapshot.
    await waitFor(
      () => (alice.store.getState().presence.get(sessionId)?.length ?? 0) === 2,
      "the two viewers never appeared in one presence snapshot",
    );
    const names = (alice.store.getState().presence.get(sessionId) ?? []).map((v) => v.name).sort();
    expect(names).toEqual(["Alice", "Bob"]);

    // Alice sends; Bob sees an attributed user_message.
    alice.controller.sendInput(sessionId, "hello team");
    await waitFor(
      () =>
        (bob.store.getState().transcripts.get(sessionId) ?? []).some(
          (e) => e.event.kind === "user_message" && (e.event.data as { text?: string }).text === "hello team",
        ),
      "Bob never saw Alice's message",
    );
    const um = (bob.store.getState().transcripts.get(sessionId) ?? []).find((e) => e.event.kind === "user_message");
    expect(um?.event.data).toEqual({ userId: "u-a", name: "Alice", text: "hello team" });
    // ...and it reached the agent, once. The broadcast and the delivery are two different paths,
    // and only this one says the message was actually spoken to the CLI.
    await waitFor(() => observed.sent().includes("hello team"), "the message never reached the agent");
    expect(observed.sent()).toEqual(["hello team"]);

    // Deduplication: Alice attaching a second connection keeps her as one viewer.
    const alice2 = makeClient(url, "u-a", "Alice");
    await alice2.controller.connect();
    alice2.controller.attach(sessionId);
    // Wait until alice2's own attach has round-tripped (it receives a presence snapshot);
    // dedup means that snapshot still lists exactly 2 distinct users, not 3.
    await waitFor(
      () => (alice2.store.getState().presence.get(sessionId)?.length ?? 0) > 0,
      "the second connection never received a presence snapshot",
    );
    expect(alice2.store.getState().presence.get(sessionId)?.length).toBe(2);
    expect(bob.store.getState().presence.get(sessionId)?.length).toBe(2);
  }, DAEMON_TEST_TIMEOUT_MS);
});
