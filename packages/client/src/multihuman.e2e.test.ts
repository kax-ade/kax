/**
 * Two people in one conversation, against a **real `cadred`** in its own process.
 *
 * The daemon used to be constructed here; it is now the Rust binary, driven through the same socket
 * the app uses (see `test-support/rust-daemon.ts`). What is under test is unchanged: presence
 * dedup, attribution, and that both clients converge on the same roster.
 *
 * # It caught a real race, and here is what it was (#371)
 *
 * This case failed once under full-suite load and passed alone, which reads exactly like the
 * contention story it was first filed as. It was not one. Reproduced at **four failures in 1,719
 * runs** (eight copies of this body looping in parallel, with CPU hogs alongside) and diagnosed by
 * adding a third, passive connection that recorded the wire: the daemon computed the right
 * `[Alice, Bob]` roster and *sent* it, but two clients received it **before** the older `[Alice]`
 * snapshot rather than after — the same two events in two different orders on two sockets. The
 * daemon delivered outside its state lock, so two concurrent attaches interleaved their per-socket
 * sends; `presence` carries no sequence number and the store keeps the last one, so the roster
 * stayed wrong and this wait timed out. Fixed in `cadre-daemon` (one ordered outbox drained by one
 * thread at a time), with a forced-interleaving regression test in
 * `crates/cadre-daemon/tests/roles.rs`.
 *
 * What the investigation **ruled out**, so the next reader does not re-run it: the harness already
 * isolates every daemon (`--port 0`, its own state dir, its own home, `CADRE_CONFIG_DIR` cleared),
 * so a second daemon on the machine cannot collide with one of these — and a concurrently running
 * daemon from another session was in fact present throughout. Load alone was ruled out by
 * measurement too: 40 full-suite runs (20 of them against 24 busy cores) passed this case in
 * 256-1,706 ms against a 15 s wait, while a dozen 5 s-budget jsdom tests failed around it.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, type RunningDaemon, loopbackTokenOf } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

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
    // `observed.waitFor` rather than the free one throughout: it puts the daemon's own log, port and
    // directories into the failure. This case *was* an intermittent failure reported with none of
    // that, and the diagnosis needed a second run to recover what the first had already printed.
    await observed.waitFor(() => alice.store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...alice.store.getState().sessions.keys()][0];
    // Bob learns about the session via the lifecycle broadcast.
    await observed.waitFor(() => bob.store.getState().sessions.has(sessionId), "Bob never heard about the session");

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Both clients converge on a 2-viewer presence snapshot.
    await observed.waitFor(
      () => (alice.store.getState().presence.get(sessionId)?.length ?? 0) === 2,
      "the two viewers never appeared in one presence snapshot",
    );
    const names = (alice.store.getState().presence.get(sessionId) ?? []).map((v) => v.name).sort();
    expect(names).toEqual(["Alice", "Bob"]);

    // Alice sends; Bob sees an attributed user_message.
    alice.controller.sendInput(sessionId, "hello team");
    await observed.waitFor(
      () =>
        (bob.store.getState().transcripts.get(sessionId) ?? []).some(
          (e) => e.event.kind === "user_message" && (e.event.data as { text?: string }).text === "hello team",
        ),
      "Bob never saw Alice's message",
    );
    const um = (bob.store.getState().transcripts.get(sessionId) ?? []).find((e) => e.event.kind === "user_message");
    // The id is Alice's own send's (#1503): opaque to Bob, and present so Alice can confirm it.
    expect(um?.event.data).toEqual({ userId: "u-a", name: "Alice", text: "hello team", clientMsgId: expect.stringMatching(/^u-a-/) });
    // ...and it reached the agent, once. The broadcast and the delivery are two different paths,
    // and only this one says the message was actually spoken to the CLI.
    await observed.waitFor(() => observed.sent().includes("hello team"), "the message never reached the agent");
    expect(observed.sent()).toEqual(["hello team"]);

    // Deduplication: Alice attaching a second connection keeps her as one viewer.
    const alice2 = makeClient(url, "u-a", "Alice");
    await alice2.controller.connect();
    alice2.controller.attach(sessionId);
    /**
     * The **roster**, not its length, and that is diagnosability rather than strictness.
     *
     * A dedup failure is a third viewer, and "expected 3 to be 2" does not say who it was — where
     * `anon-1a2b3c/anonymous` beside the two names would have said, in one line, that a connection's
     * `client.hello` had not been applied when its attach was. Sorted, because the assertion is about
     * who is in the room; the daemon's insertion order is its own business.
     */
    const roster = (store: typeof alice2.store): string[] =>
      (store.getState().presence.get(sessionId) ?? []).map((v) => `${v.userId}/${v.name}`).sort();
    /*
      Waited for on **both** stores before either is asserted, rather than asserted cold once
      alice2's own snapshot has landed. Nothing here orders two sockets against each other: the
      broadcast alice2's attach produces reaches Bob on Bob's own socket, whenever that socket is
      read. Bob's roster having been right *earlier* is not the same claim and would leave this
      spec asserting one client's convergence while naming two.

      The condition is "the two agree", not "the two are right", deliberately: a dedup regression
      makes both of them the same *wrong* roster, so this converges and the assertion below reports
      the third viewer by name. Waiting for the right answer instead would report it as a timeout.
    */
    await observed.waitFor(
      () => roster(bob.store).length > 0 && roster(alice2.store).join() === roster(bob.store).join(),
      "Alice's second connection and Bob never agreed on one roster",
    );
    // Dedup: Alice's second connection is the same person, so the roster is still exactly the two.
    expect(roster(alice2.store)).toEqual(["u-a/Alice", "u-b/Bob"]);
    expect(roster(bob.store)).toEqual(["u-a/Alice", "u-b/Bob"]);
  }, DAEMON_TEST_TIMEOUT_MS);
});
