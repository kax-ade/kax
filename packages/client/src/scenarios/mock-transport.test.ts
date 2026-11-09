import { expect, it, vi } from "vitest";
import { createEngine } from "../engine/engine.js";
import { createController } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { scopedSetupController } from "../components/setup/scopedController.js";
import { MockSessionTransport } from "./mock-transport.js";

it("answers the account read so closing quick setup does not wait for its timeout", async () => {
  vi.useFakeTimers();
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-11-06", capabilities: [] }], "local");
  store.getState().setConnection("connected");
  const mock = new MockSessionTransport(() => undefined);
  const engine = createEngine();
  await engine.connectWith(mock);
  const controller = createController(store, engine);
  const gate = scopedSetupController(controller, store, () => "stale");
  try {
    const read = gate.getController().readMachineProviderAccounts!("local");
    void read.catch(() => {});
    let closed = false;
    const closing = gate.close().then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(true);
    await expect(read).resolves.toMatchObject({ machineId: "local", accounts: [], selected: [] });
    await closing;
  } finally {
    gate.dispose();
    controller.dispose?.();
    await engine.disconnect();
    vi.useRealTimers();
  }
});
