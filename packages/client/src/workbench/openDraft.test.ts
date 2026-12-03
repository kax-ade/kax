import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDraftPane, openDraftPane, setDraftSurface } from "./openDraft.js";

const openSession = vi.fn(async () => undefined);
vi.mock("./panes.js", () => ({
  initSessionPanes: vi.fn(async () => ({ openSession })),
  closeSessionEditor: vi.fn(async () => undefined),
}));

describe("draft surface", () => {
  let unregister: (() => void) | undefined;
  afterEach(() => {
    unregister?.();
    unregister = undefined;
    openSession.mockClear();
  });

  it("routes open and close to a registered surface instead of the workbench", async () => {
    const panes = await import("./panes.js");
    const surface = { open: vi.fn(), close: vi.fn() };
    unregister = setDraftSurface(surface);
    await openDraftPane("machine-a");
    await closeDraftPane("machine-a");
    expect(surface.open).toHaveBeenCalledWith("machine-a");
    expect(surface.close).toHaveBeenCalledWith("machine-a");
    expect(openSession).not.toHaveBeenCalled();
    expect(panes.closeSessionEditor).not.toHaveBeenCalled();
  });

  it("falls back to the workbench once the surface unregisters", async () => {
    const surface = { open: vi.fn(), close: vi.fn() };
    setDraftSurface(surface)();
    await openDraftPane("machine-b");
    expect(surface.open).not.toHaveBeenCalled();
    expect(openSession).toHaveBeenCalledWith("draft:machine-b", undefined, undefined);
  });

  it("an older unregister does not remove a newer surface", async () => {
    const first = { open: vi.fn(), close: vi.fn() };
    const second = { open: vi.fn(), close: vi.fn() };
    const dropFirst = setDraftSurface(first);
    unregister = setDraftSurface(second);
    dropFirst();
    await openDraftPane("machine-c");
    expect(second.open).toHaveBeenCalledWith("machine-c");
    expect(first.open).not.toHaveBeenCalled();
  });
});
