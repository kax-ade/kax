import { act, render, renderHook, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { useLocalImport, type LocalImport } from "./StartActions.js";
import { SessionImport } from "../setup/SessionImport.js";

const importer: LocalImport = { folders: [], busy: false, result: undefined, verdict: () => null, run: async () => {} };

function renderWith(node: React.ReactNode, remote: boolean, enrolled = false) {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: remote });
  if (enrolled) store.getState().setDaemonBindings([{ relayUrl: "wss://relay.test", machineId: "m-1" }]);
  render(<AppProvider value={{ store, controller: {} as unknown as Controller }}>{node}</AppProvider>);
}

/**
 * The import says who else can read what it brings in - but only where there is anyone: with remote
 * workspaces off, the desktop default, there is no workspace to share the machine with.
 */
describe("the import's sharing sentence", () => {
  beforeEach(() => localStorage.clear());

  /**
   * Switching the experiment off does not undo an enrolment made before it: the engine still holds a
   * relay binding, a share made then still stands, and the warning has to keep saying so.
   */
  it("is still said while remote workspaces are off on a machine already enrolled with a relay", () => {
    renderWith(<SessionImport importer={importer} />, false, true);
    expect(screen.getByText(/shared with a workspace/)).toBeDefined();
  });

  it("is left out of setup's import while remote workspaces are off, and said while on", () => {
    renderWith(<SessionImport importer={importer} />, false);
    expect(screen.queryByText(/shared with a workspace/)).toBeNull();
    renderWith(<SessionImport importer={importer} />, true);
    expect(screen.getByText(/shared with a workspace/)).toBeDefined();
  });
});

/**
 * The import is for the local workspace it started in. Switched away from mid-import -- here, to a
 * shared one, while the first add is in flight -- it sends no further folder, because every add goes
 * through whatever workspace is active when it is sent.
 */
describe("useLocalImport", () => {
  beforeEach(() => localStorage.clear());

  it("stops when the active workspace stops being the local one it started in", async () => {
    const store = createSessionStore();
    const toRelay = () => store.setState((s) => {
      const contexts = new Map(s.contexts);
      contexts.set(s.active.contextId, { ...contexts.get(s.active.contextId)!, kind: "relay" });
      return { contexts };
    });
    const addDaemonProject = vi.fn(async (_machineId: string, path: string) => {
      toRelay();
      return { projectId: `p-${path}`, path };
    });
    const controller = { addDaemonProject, createCheckout: vi.fn(), deleteCheckout: vi.fn() } as unknown as Controller;
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      <AppProvider value={{ store, controller }}>{children}</AppProvider>;
    const { result } = renderHook(() => useLocalImport(), { wrapper });
    const folders = [
      { machineId: "local", path: "/work/api", name: "api", sessionCount: 1, lastActiveAt: "2026-10-19" },
      { machineId: "local", path: "/work/notes", name: "notes", sessionCount: 1, lastActiveAt: "2026-10-19" },
    ];
    await act(() => result.current.run(folders));
    expect(addDaemonProject).toHaveBeenCalledTimes(1);
    expect(result.current.result?.failed).toEqual([{ path: "/work/notes", message: "Not imported: you switched away from your local workspace." }]);
  });
});
