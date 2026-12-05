/**
 * The turn lease, against a **real `cadred`** in its own process.
 *
 * The lease is 60 s in production, which no test may wait for — so the daemon is started with
 * `CADRE_TURN_TIMEOUT_MS`, the out-of-process spelling of the `turnTimeoutMs: 80` this file used to
 * hand a `SessionManager` it constructed itself. See `cadred::daemon::turn_timeout_override` for
 * why that knob exists and why, unlike the fake adapter's, it needs no compile-time gate.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, waitFor, type RunningDaemon, loopbackTokenOf } from "./test-support/rust-daemon.js";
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

describe("turn-lock end-to-end", () => {
  it("broadcasts the holder, lets a non-holder still send, and auto-releases on idle", async () => {
    // `keepOpen`: this test sends messages, and a conversation whose agent has exited is `dead` -
    // writing to a dead one awakens it rather than delivering. Keeping the agent alive is what
    // makes this a test about multi-human writing rather than about the awaken path.
    //
    // The short lease is the whole of what makes the idle auto-release observable, and the number
    // is chosen against the *other* assertion rather than for the wait.
    //
    // The in-process version used 80 ms, where every step was a function call. Across a socket the
    // acquire, its broadcast, Bob's send and its delivery are four round trips, and a lease that
    // lapses inside them would make "a non-holder can still send" pass for the wrong reason —
    // nobody held the turn by the time the daemon read the input. Three seconds is comfortably
    // more than those trips take on a loaded CI box, and `stillHeld` below turns what is left of
    // that race into a checked precondition rather than an assumption.
    daemon = await startDaemon({ fake: { scripted: [], keepOpen: true }, turnTimeoutMs: 3_000 });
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

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Alice takes the keyboard; both clients see her as holder.
    alice.controller.acquireTurn(sessionId);
    await waitFor(
      () => bob.store.getState().turns.get(sessionId)?.holder?.userId === "u-a",
      "the holder was never broadcast to the other viewer",
    );
    await waitFor(
      () => alice.store.getState().turns.get(sessionId)?.holder?.name === "Alice",
      "the holder never reached the client that took it",
    );

    // Advisory: Bob can STILL send while Alice holds the turn.
    bob.controller.sendInput(sessionId, "bob speaks");
    await waitFor(
      () =>
        (bob.store.getState().transcripts.get(sessionId) ?? []).some(
          (e) => e.event.kind === "user_message" && (e.event.data as { text?: string }).text === "bob speaks",
        ),
      "a non-holder's message was refused, which would make an advisory lock a mandatory one",
    );
    // ...and it was *delivered*, not merely echoed: a lock that quietly swallowed the non-holder's
    // text would satisfy the broadcast assertion above and nothing else.
    await waitFor(() => observed.sent().includes("bob speaks"), "the non-holder's message never reached the agent");
    // The precondition, checked rather than assumed. Everything above is asynchronous, so a lease
    // that had already lapsed would make all of it a test about an *unheld* turn — which passes on
    // a daemon that refuses non-holders outright.
    expect(
      bob.store.getState().turns.get(sessionId)?.holder?.userId,
      "the lease lapsed before the non-holder's message landed, so nothing above tested a held turn",
    ).toBe("u-a");

    // The idle lease expires on its own; both clients converge on a free turn. Nobody released it.
    await waitFor(
      () => bob.store.getState().turns.get(sessionId)?.holder === null,
      "the idle lease never expired, so the keyboard stayed held",
    );
    // Polled rather than read once: the two clients are two sockets, and Alice's copy of the
    // release does not arrive because Bob's did.
    await waitFor(
      () => alice.store.getState().turns.get(sessionId)?.holder === null,
      "the release reached one viewer and not the other",
    );
  }, DAEMON_TEST_TIMEOUT_MS);
});
