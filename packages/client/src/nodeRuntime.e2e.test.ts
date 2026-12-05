/**
 * `machine.node.*` against a **real `cadred`** -- the same harness as `e2e.test.ts`: the Rust binary
 * in its own process, over a real socket, the shipping engine/store/controller above it.
 *
 * What this proves that the unit suites cannot: the schema the client sends is the one the daemon
 * parses, the daemon's answer is the one the client settles on, and the resolution it carries is
 * about *this* machine -- the test host has a Node (the suite is running on one), so the daemon
 * has to find it and say so, and a written path has to round-trip through the daemon's config.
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
  controller?.dispose?.();
  controller = undefined;
  await engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
});

describe("the Node runtime through a real daemon", () => {
  it("reports the Node on this machine, round-trips a configured path, and refuses a stale write", async () => {
    daemon = await startDaemon();
    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    engine = createEngine();
    controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
    await controller.connect();
    // The daemon's own id, adopted by the local row when `daemon.info.result` lands on connect.
    const machineId = selectLocalMachineId(store.getState()) ?? "local";

    const first = await controller.readMachineNode(machineId);
    // This suite runs on Node, so the daemon's PATH lookup has to find one and name its version.
    expect(first.resolution.system?.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(first.resolution.node?.source).toBe("system");
    expect(first.resolution.configured).toBeNull();
    expect(first.resolution.managedVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(first.installing).toBe(false);
    // The answer landed on the machine row too -- the Plugin Store reads it from there.
    expect(store.getState().machines.get(machineId)?.nodeRuntime).toEqual(first.resolution);

    // A configured path that is not Node: stored, reported with why, and not what runs.
    const written = await controller.writeMachineNode(machineId, process.execPath + ".missing", first.version);
    expect(written.resolution.configured).toMatchObject({ path: process.execPath + ".missing", version: null });
    expect(written.resolution.configured?.error).toMatch(/could not run it/);
    expect(written.resolution.node?.source).toBe("system");
    expect(written.version).not.toBe(first.version);

    // The token from before the write no longer describes the file: refused, and the path stays.
    await expect(controller.writeMachineNode(machineId, process.execPath, first.version)).rejects.toThrow(/changed while you were editing/);
    const again = await controller.readMachineNode(machineId);
    expect(again.resolution.configured?.path).toBe(process.execPath + ".missing");

    // Pointing it at the Node running this test makes it the configured runtime.
    const mine = await controller.writeMachineNode(machineId, process.execPath, again.version);
    expect(mine.resolution.node).toMatchObject({ path: process.execPath, source: "configured", version: process.versions.node });

    // And clearing goes back to the system one.
    const cleared = await controller.writeMachineNode(machineId, null, mine.version);
    expect(cleared.resolution.configured).toBeNull();
    expect(cleared.resolution.node?.source).toBe("system");
  }, DAEMON_TEST_TIMEOUT_MS);
});
