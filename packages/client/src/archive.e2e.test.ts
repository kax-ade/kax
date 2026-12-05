/**
 * Archiving (`session.setDone`) and writing in an archived conversation, against a **real `cadred`**.
 *
 * The Archived page opens a filed conversation without unarchiving it, and the person who then
 * sends a message in it is continuing it -- so the daemon takes it out of the archive as it accepts
 * the message (`State::unfile_on_write`). This is that whole chain from the client's side: the
 * command over the wire, the awakening of a conversation nobody was executing, and the lifecycle
 * broadcast that puts it back in this client's chat list.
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

function makeClient(url: string): { store: ReturnType<typeof createSessionStore>; controller: Controller } {
  const store = createSessionStore();
  store.getState().setDaemonUrl(url);
  store.getState().setUserId("u-a");
  store.getState().setName("Alice");
  const engine = createEngine();
  engines.push(engine);
  const controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
  controllers.push(controller);
  return { store, controller };
}

describe("archived conversations", () => {
  it("come back out of the archive when somebody sends a message in one", async () => {
    // `endFirstStart`: the spawn ends at once, so the conversation is `dead` and may be filed (design
    // D4), and the awakening the message performs stays alive to take it.
    daemon = await startDaemon({ fake: { scripted: [], endFirstStart: true } });
    const observed = daemon;
    const { store, controller } = makeClient(daemon.url);
    await controller.connect();

    controller.spawn("local", "claude", process.cwd());
    await waitFor(() => store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...store.getState().sessions.keys()][0];
    await waitFor(() => store.getState().sessions.get(sessionId)?.state === "dead", "the spawned session never ended");

    controller.setSessionDone(sessionId, true);
    await waitFor(() => store.getState().sessions.get(sessionId)?.done === true, "the session was never archived");

    // Opened from the Archived page, as a reader would: attached, still archived.
    controller.attach(sessionId);
    expect(store.getState().sessions.get(sessionId)?.done).toBe(true);

    controller.sendInput(sessionId, "one more thing");

    await waitFor(() => observed.sent().includes("one more thing"), "the message never reached the agent");
    // Checked on a session that is still *there*: a regression that dropped it from the roster would
    // otherwise read as "not archived" too.
    await waitFor(() => {
      const summary = store.getState().sessions.get(sessionId);
      return summary !== undefined && summary.done !== true;
    }, "sending a message left the conversation archived");
    const summary = store.getState().sessions.get(sessionId);
    expect(summary).toBeDefined();
    // Absent rather than `false`: the protocol omits the field for a conversation that is not done.
    expect(summary?.done).toBeUndefined();
  }, DAEMON_TEST_TIMEOUT_MS);
});
