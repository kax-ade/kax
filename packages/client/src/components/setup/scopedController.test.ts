import { beforeEach, expect, it, vi } from "vitest";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { scopedSetupController } from "./scopedController.js";

beforeEach(() => localStorage.clear());
function fixture() {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: [] }], "local");
  store.getState().setConnection("connected");
  const read = vi.fn(async () => ({}));
  const source = { readMachineNode: read } as unknown as Controller;
  const gate = scopedSetupController(source, store, () => "stale");
  gate.subscribe(() => {});
  return { store, gate, read };
}

it("rejects delayed sends from the old connection, even after reconnection to the same machine", async () => {
  const { store, gate, read } = fixture();
  const old = gate.getController();
  store.getState().setConnection("disconnected");
  store.getState().setConnection("connected");
  await expect(old.readMachineNode("local")).rejects.toThrow("stale");
  expect(read).not.toHaveBeenCalled();
  await gate.getController().readMachineNode("local");
  expect(read).toHaveBeenCalledOnce();
  gate.dispose();
});

it("drains a sent request and rejects conflict rereads and next queued operations on close", async () => {
  const { gate, read } = fixture();
  let settle!: (value: object) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  const view = gate.getController();
  const request = view.readMachineNode("local");
  const closed = vi.fn();
  const closing = gate.close().then(closed);
  await expect(view.readMachineNode("local")).rejects.toThrow("stale");
  expect(closed).not.toHaveBeenCalled();
  settle({});
  await request;
  await closing;
  expect(closed).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  gate.dispose();
});

it("rejects a reply and its delayed reread after a context change", async () => {
  const { store, gate, read } = fixture();
  let settle!: (value: object) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  const view = gate.getController();
  const request = view.readMachineNode("local");
  store.getState().setActiveScope({ contextId: "other" });
  settle({});
  await expect(request).rejects.toThrow("stale");
  await expect(view.readMachineNode("local")).rejects.toThrow("stale");
  expect(read).toHaveBeenCalledOnce();
  gate.dispose();
});

it("suspends background commands and never revives an old callback on return", async () => {
  const { store, read, gate: unused } = fixture();
  unused.dispose();
  const send = vi.fn();
  const gate = scopedSetupController({ readMachineNode: read, sendInput: send } as unknown as Controller, store, () => "stale", true);
  gate.subscribe(() => {});
  const old = gate.getController();
  store.getState().setQuickSetupActive(true);
  old.sendInput("session", "do not send");
  await expect(old.readMachineNode("local")).rejects.toThrow("stale");
  store.getState().setQuickSetupActive(false);
  await expect(old.readMachineNode("local")).rejects.toThrow("stale");
  expect(send).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  await gate.getController().readMachineNode("local");
  expect(read).toHaveBeenCalledOnce();
  gate.dispose();
});

it("drains pending writes before validation reads and permits a retry after resuming", async () => {
  const { store, gate: unused } = fixture();
  unused.dispose();
  let finish!: () => void;
  const write = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const read = vi.fn(async () => ({}));
  const gate = scopedSetupController({ writeMachineNode: write, readMachineNode: read } as unknown as Controller, store, () => "stale");
  gate.subscribe(() => {});
  const view = gate.getController();
  const sent = view.writeMachineNode("local", "/node", "v1");
  const drained = vi.fn();
  const draining = gate.drainMutations().then(drained);
  await expect(view.writeMachineNode("local", "/other", "v1")).rejects.toThrow("stale");
  expect(drained).not.toHaveBeenCalled();
  finish();
  await sent;
  await draining;
  await view.readMachineNode("local");
  expect(drained).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  gate.resumeMutations();
  write.mockResolvedValueOnce(undefined);
  await view.writeMachineNode("local", "/other", "v1");
  expect(write).toHaveBeenCalledTimes(2);
  gate.dispose();
});
