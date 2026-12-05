/**
 * The GUI against a **real `cadred`** — the Rust binary, in its own process, over a real socket.
 *
 * This used to build the daemon in-process (`new SessionManager({ registry })` with a JavaScript
 * `FakeAdapter`) and read `fake.sent` off the object afterwards. The shipping daemon is no longer a
 * library in this workspace, so the agent is scripted through `CADRE_FAKE_ADAPTER` and what it
 * received is read back from the observation file it appends to. Everything above the socket — the
 * engine, the store, the controller — is unchanged and is still the shipping code.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, waitFor, type RunningDaemon, loopbackTokenOf } from "./test-support/rust-daemon.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";

let daemon: RunningDaemon | undefined;
let engine: ReturnType<typeof createEngine> | undefined;
let controller: ReturnType<typeof createController> | undefined;
afterEach(async () => {
  controller?.dispose?.();
  controller = undefined;
  await engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
});

describe("GUI end-to-end through a real daemon", () => {
  it("spawns, replays on attach, sends input, and approves", async () => {
    daemon = await startDaemon({
      fake: {
        scripted: [
          { kind: "assistant_text", data: { text: "pong" } },
          { kind: "permission_request", data: { requestId: "r-1", tool: "Bash", input: {} } },
        ],
        // Kept alive across the approval round-trip: a stream that closes in the same tick as the
        // request is a CLI that exited holding it, and the daemon withdraws a departed agent's
        // questions rather than letting a decision be recorded against nothing.
        keepOpen: true,
      },
    });
    const observed = daemon;

    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    // Named, so the decision the agent receives can be asserted **whole**. Left anonymous, the
    // daemon stamps an `anon-<connection>` identity and the only assertable fields would be the
    // ones this client sent — which is the half that cannot be wrong.
    store.getState().setUserId("u-solo");
    store.getState().setName("Solo");
    engine = createEngine();
    controller = createController(store, engine, { loopbackToken: loopbackTokenOf });

    await controller.connect();
    // No adapter is named, and the fake registers under the vendor's *default* id — so this spawn
    // resolves to it exactly as the wrapped `{ id: "claude", … }` used to, and the real driver is
    // gone from the registry rather than waiting behind it.
    controller.spawn("local", "claude", process.cwd());

    // lifecycle created -> exactly one session appears
    await waitFor(() => store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...store.getState().sessions.keys()][0];

    // attach + replay populates the transcript with the scripted assistant text
    controller.openSession(sessionId);
    await waitFor(
      () => (store.getState().transcripts.get(sessionId) ?? []).some((e) => e.event.kind === "assistant_text"),
      "the scripted assistant_text never reached the transcript",
    );

    // approve the pending permission request
    controller.decide(sessionId, "r-1", "allow");
    await waitFor(() => observed.decisions().length === 1, "the agent never received a decision");
    expect(observed.decisions()[0]).toEqual({
      requestId: "r-1",
      decision: "allow",
      scope: "once",
      // A loopback connection's name is only what its hello claimed, and the agent is told so (#893).
      by: { userId: "u-solo", name: "Solo (local, unverified)" },
    });

    // send input reaches the adapter
    controller.sendInput(sessionId, "hello");
    /*
      **`flushQueued` because this fixture's agent never finishes a turn.** A send while the
      lifecycle says `running` now waits for the turn boundary (design 2026-09-01), and `FakeAdapter`
      emits only its scripted events at start — so nothing will ever settle the turn the approval
      flow above started and the message would wait for ever. This is the same "send it now" a person
      would press, and it is a **no-op when nothing is queued**, so the line is correct whether or not
      the session happened to be idle.
    */
    controller.flushQueued(sessionId);
    await waitFor(() => observed.sent().includes("hello"), "the input never reached the agent");
    expect(observed.sent()).toContain("hello");
    // The budget is for the *process*: a cold daemon start and a cargo no-op sit inside it, and
    // vitest's 5 s default would kill the test before any `waitFor` could say what it was waiting
    // for — turning every daemon-side regression into an unlabelled timeout.
  }, DAEMON_TEST_TIMEOUT_MS);
});
