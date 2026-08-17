/**
 * **A terminal asked for while the socket is still opening.**
 *
 * The window this covers is the first few hundred milliseconds of the app's life: `AppShell` renders
 * `ShellPanelStrip` unconditionally, so "New terminal" is clickable before `bootConnect` has a live
 * WebSocket. `TransportClient.send` holds commands issued in that window and flushes them when the
 * socket opens - which used to put `shell.open` on the wire *before* `client.hello`, because the
 * hello was sent by `connectLocal` only after `await engine.connect(...)` resolved.
 *
 * The daemon's shell authorizer requires an identified caller (`authorizeShell`, `no-identity`), so
 * an open that overtook the hello was refused permanently: no tab, and a refusal blaming the caller
 * for not having said hello. Nothing retried it - the panel asks for the roster on connect, and the
 * roster is empty because the open never happened.
 *
 * **Nothing below the controller is a double any more.** This used to build a `ShellManager` in
 * process and hand it a `ShellHandle` that was not a pty, because a pty added nothing to a test
 * about frame ordering. The shipping daemon is a Rust binary now, so there is no seam to fake at:
 * `cadre up` runs in its own process with a state directory and a home of its own, and the terminal
 * it opens is a real `cmd.exe`/`sh` under a real ConPTY. The frame ordering under test is
 * unaffected — it is a property of the *client*, and the client is unchanged.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, waitFor, type RunningDaemon } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";

let daemon: RunningDaemon | undefined;
let engine: Engine | undefined;

afterEach(async () => {
  await engine?.disconnect();
  engine = undefined;
  // Graceful, not a kill: `daemon.shutdown` is what stops the terminal this test opened. A
  // terminated daemon leaves its ConPTY child alive for the rest of the run.
  await daemon?.stop();
  daemon = undefined;
});

describe("a terminal opened during the connect handshake", () => {
  it("reaches the daemon with an identity, and a tab appears", async () => {
    daemon = await startDaemon();

    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    store.getState().setUserId("boot-user");
    store.getState().setName("Boot User");
    engine = createEngine();
    const controller = createController(store, engine);

    /**
     * The click, mid-handshake, and the timing is exact rather than lucky.
     *
     * `connectLocal` runs synchronously as far as `await engine.connect(...)`, and `connect` in turn
     * runs synchronously as far as `await transport.connect()` - which constructs the WebSocket. So
     * the moment the promise below is handed back, the socket exists and is `CONNECTING`: precisely
     * the state in which `TransportClient.send` queues instead of writing.
     */
    const dialling = controller.connect();
    controller.openShell({});
    await dialling;

    await waitFor(
      () => store.getState().shells.size > 0 || store.getState().shellError !== undefined,
      "the open was neither answered nor refused - nothing came back at all",
    );
    // Named rather than merely counted: a refusal here is the daemon saying the open arrived before
    // the hello, and that message is the whole diagnosis.
    expect(store.getState().shellError).toBeUndefined();
    expect(store.getState().shells.size).toBe(1);
  }, DAEMON_TEST_TIMEOUT_MS);

  /**
   * The other way an open can vanish: no transport at all.
   *
   * Not the same window as the test above - there the socket exists and buffers - but the same
   * outcome for whoever pressed the button, and the one shell command with nothing to retry it. It
   * is reported rather than queued: see `Controller.openShell`.
   */
  it("says so when there is no connection to carry it", () => {
    const store = createSessionStore();
    store.getState().setDaemonUrl("ws://127.0.0.1:1");
    engine = createEngine();
    const controller = createController(store, engine);

    controller.openShell({});

    expect(store.getState().shells.size).toBe(0);
    expect(store.getState().shellError).toContain("the daemon connection is not up");
  });
});
