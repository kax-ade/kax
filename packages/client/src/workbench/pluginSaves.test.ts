import { afterEach, expect, it, vi } from "vitest";
import { beginPluginSave, completePluginExport, finishPluginSave, pluginSaveDirty, waitForPluginSave, guardPluginNavigation, discardPluginSave, confirmPluginClose } from "./pluginSaves.js";

const ref = { machineId: "m1", pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", sessionId: "s1", instanceId: "i1" };
const cleanups = new Set<() => void>();
const registerCleanup = (callback: () => void) => { cleanups.add(callback); return () => { cleanups.delete(callback); }; };
afterEach(() => { for (const cleanup of [...cleanups]) cleanup(); discardPluginSave(ref); cleanups.clear(); vi.useRealTimers(); });

it("waits for the latest snapshot, ignoring completion from an earlier queued save", async () => {
  const first = beginPluginSave(ref, registerCleanup);
  const close = waitForPluginSave(ref);
  const second = beginPluginSave(ref, registerCleanup);
  finishPluginSave(ref, first, true);
  expect(pluginSaveDirty(ref)).toBe(true);
  finishPluginSave(ref, second, true);
  expect(await close).toBe(true);
  expect(pluginSaveDirty(ref)).toBe(false);
  expect(cleanups.size).toBe(0);
});

it("keeps a failed save open until a later save or editable project export succeeds", async () => {
  const id = beginPluginSave(ref, registerCleanup);
  finishPluginSave(ref, id, false);
  expect(await waitForPluginSave(ref)).toBe(false);
  completePluginExport({ ...ref, instanceId: "old-frame" });
  expect(pluginSaveDirty(ref)).toBe(true);
  completePluginExport(ref);
  expect(await waitForPluginSave(ref)).toBe(true);
});

it("cancels a slow close after five seconds and preserves dirty state when the frame is revoked", async () => {
  vi.useFakeTimers();
  beginPluginSave(ref, registerCleanup);
  const close = waitForPluginSave(ref);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await close).toBe(false);
  expect(pluginSaveDirty(ref)).toBe(true);
  for (const cleanup of [...cleanups]) cleanup();
  expect(pluginSaveDirty(ref)).toBe(true);
  expect(await waitForPluginSave(ref)).toBe(false);
});

it("offers an explicit discard after failed saving and respects Keep editing", async () => {
  const id = beginPluginSave(ref, registerCleanup);
  finishPluginSave(ref, id, false);
  const keepEditing = vi.fn(async () => false);
  expect(await confirmPluginClose(ref, keepEditing)).toBe(false);
  expect(keepEditing).toHaveBeenCalledOnce();
  expect(pluginSaveDirty(ref)).toBe(true);
  expect(await confirmPluginClose(ref, async () => true)).toBe(true);
  expect(pluginSaveDirty(ref)).toBe(false);
});

it("holds tab and batch navigation until bytes are saved, preserving the frame when saving fails", async () => {
  const active = { ...ref, matches: (other: unknown) => other === active };
  const openEditor = vi.fn(async (..._args: unknown[]) => "opened"), openEditors = vi.fn(async (..._args: unknown[]) => "opened batch");
  const group = { activeEditor: active, openEditor, openEditors };
  const release = guardPluginNavigation(group, (input) => input === active ? active : undefined);
  try {
    const id = beginPluginSave(ref, registerCleanup);
    const switched = group.openEditor("file");
    const batch = group.openEditors([{ editor: "another file" }]);
    expect(openEditor).not.toHaveBeenCalled();
    expect(openEditors).not.toHaveBeenCalled();
    finishPluginSave(ref, id, true);
    expect(await switched).toBe("opened");
    expect(await batch).toBe("opened batch");
    const failure = beginPluginSave(ref, registerCleanup);
    finishPluginSave(ref, failure, false);
    expect(await group.openEditor("file")).toBeUndefined();
    expect(openEditor).toHaveBeenCalledTimes(1);
    // Focusing the same editor must always work so a failed draft remains editable/exportable.
    expect(await group.openEditor(active)).toBe("opened");
  } finally { release(); }
  expect(group.openEditor).toBe(openEditor);
  expect(group.openEditors).toBe(openEditors);
});
