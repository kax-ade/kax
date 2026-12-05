/**
 * Prompt enhancement's settings and gate against a **real `cadred`** (#1001) -- the same harness as
 * `nodeRuntime.e2e.test.ts`: the Rust binary in its own process, over a real socket, the shipping
 * engine/store/controller above it.
 *
 * What this proves that the unit suites cannot: the schema the client sends is the one the daemon
 * parses, the settings round-trip through **this machine's** daemon config, a stale write is refused
 * by the daemon, and an enhancement the machine has switched off is answered with a reason and
 * leaves no session behind.
 *
 * It never enhances with the feature switched on: that would start a real vendor turn and spend
 * whatever credits the test host's CLI is signed in with. The turn itself is covered hermetically in
 * `crates/cadred/src/prompt_enhance/tests.rs`, with a fake adapter.
 */
import { describe, it, expect, afterEach } from "vitest";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, type RunningDaemon, loopbackTokenOf } from "./test-support/rust-daemon.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { selectLocalMachineId } from "./store/context.js";

let daemon: RunningDaemon | undefined;
let engine: ReturnType<typeof createEngine> | undefined;
let controller: ReturnType<typeof createController> | undefined;
afterEach(async () => {
  // Stop reconnect subscriptions before engine teardown can publish a disconnect.
  controller?.dispose?.();
  controller = undefined;
  await engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
});

describe("prompt enhancement through a real daemon", () => {
  it("round-trips the settings, refuses a stale write, and answers a switched-off enhancement without a session", async () => {
    daemon = await startDaemon();
    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    engine = createEngine();
    controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
    await controller.connect();
    const machineId = selectLocalMachineId(store.getState()) ?? "local";

    // A machine that never opened the page has it switched off.
    const first = await controller.readPromptEnhancement(machineId);
    expect(first).toMatchObject({ settings: { enabled: false }, ready: false, blocked: "disabled" });
    expect(store.getState().machines.get(machineId)?.promptEnhancement).toEqual(first);

    // Switched off but configured: stored exactly, blanks normalised away.
    const written = await controller.writePromptEnhancement(
      machineId,
      { enabled: false, vendor: "codex", model: "  gpt-5.6-luna ", instruction: "Prefer numbered steps." },
      first.version,
    );
    expect(written.settings).toEqual({ enabled: false, vendor: "codex", model: "gpt-5.6-luna", instruction: "Prefer numbered steps." });
    expect(written.version).not.toBe(first.version);
    const again = await controller.readPromptEnhancement(machineId);
    expect(again.settings).toEqual(written.settings);

    // The token from before the write no longer describes the file.
    await expect(
      controller.writePromptEnhancement(machineId, { enabled: false, vendor: "claude" }, first.version),
    ).rejects.toThrow(/changed while you were editing/);

    // Switched off, so the daemon answers with the reason and starts nothing.
    const refused = await controller.enhancePrompt(machineId, "fix the upload retry");
    expect(refused).toMatchObject({ outcome: "error", error: { code: "disabled" } });

    // And no session appeared: an enhancement is never a chat.
    const sessions = [...store.getState().sessions.values()];
    expect(sessions).toEqual([]);
  }, DAEMON_TEST_TIMEOUT_MS);
});
