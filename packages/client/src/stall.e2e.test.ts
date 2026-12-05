/**
 * "Interrupt and continue" (#1396) against a **real `cadred`** in its own process.
 *
 * The acceptance test in the issue is a `sleep 900` that never returns: after the notice, one click
 * must leave a conversation that goes on. The fake agent here never finishes a turn, which is that
 * same stuck turn without the fifteen-minute wait, so what is asserted is the daemon's half of the
 * click: the turn settles as `cancelled` (not failed - #1372), and the continue prompt is the next
 * thing the agent is given.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { StateUpdateData } from "@cadre/protocol";
import { DAEMON_TEST_TIMEOUT_MS, loopbackTokenOf, startDaemon, waitFor, type RunningDaemon } from "./test-support/rust-daemon.js";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { interruptAndContinue } from "./components/transcript/stall.js";
import { sessionActivity } from "./components/transcript/activity.js";

let daemon: RunningDaemon | undefined;
let engine: Engine | undefined;
let controller: ReturnType<typeof createController> | undefined;
afterEach(async () => {
  controller?.dispose?.();
  controller = undefined;
  await engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
});

describe("interrupt and continue, end to end (#1396)", () => {
  it("stops a turn that never finishes and hands the agent the continue prompt", async () => {
    daemon = await startDaemon({ fake: { scripted: [], keepOpen: true } });
    const observed = daemon;
    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    store.getState().setUserId("u-solo");
    store.getState().setName("Solo");
    engine = createEngine();
    controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
    await controller.connect();
    controller.spawn("local", "claude", process.cwd());
    await waitFor(() => store.getState().sessions.size === 1, "no session was ever created");
    const sessionId = [...store.getState().sessions.keys()][0]!;
    controller.openSession(sessionId);
    const events = () => store.getState().transcripts.get(sessionId) ?? [];

    // The stuck turn: a prompt the agent received and never answers.
    controller.sendInput(sessionId, "run sleep 900");
    await waitFor(() => observed.sent().includes("run sleep 900"), "the first prompt never reached the agent");
    await waitFor(() => sessionActivity(events()).kind === "running", "the turn never read as running");

    interruptAndContinue(controller, store, sessionId, { pty: false, prompt: "please continue" });

    await waitFor(() => observed.sent().includes("please continue"), "the continue prompt never reached the agent");
    const settles = () => events()
      .filter((e) => e.event.kind === "state_update")
      .map((e) => e.event.data as Partial<StateUpdateData>)
      .filter((d) => d.state === "idle");
    // Waited for, not read once: the fake records the send before this client has the settle.
    await waitFor(() => settles().some((d) => d.stopReason === "cancelled"), "the stuck turn never settled as cancelled");
    expect(settles().map((d) => d.stopReason)).not.toContain("_error");
    // Delivered exactly once, after the interrupt, and as the person's own message in the thread.
    expect(observed.sent().filter((text) => text === "please continue")).toHaveLength(1);
    await waitFor(
      () => events().some((e) => e.event.kind === "user_message" && (e.event.data as { text?: string }).text === "please continue"),
      "the continue prompt was never shown in the conversation",
    );
    // …and the conversation is going on: the new turn is running.
    await waitFor(() => sessionActivity(events()).kind === "running", "the continued turn never started");
  }, DAEMON_TEST_TIMEOUT_MS);
});
