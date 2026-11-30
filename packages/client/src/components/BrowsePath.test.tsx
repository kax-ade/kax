import { StrictMode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlatformProvider } from "../platform/context.js";
import { platform } from "../platform/index.js";
import { AppProvider } from "../react/context.js";
import { emptyContext } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { BrowsePath } from "./BrowsePath.js";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./PathPicker.js", () => ({
  PathPicker: ({ machineId }: { machineId: string }) => <div>In-app picker for {machineId}</div>,
}));

const relay = "https://cadre.test";
const machine = { machineId: "here", name: "Studio", online: true, capabilities: [], lastSeenAt: "" };

function mount({ kind = "tauri", target = "here", remoteUrl = false, select = "directory", shared = false }: {
  kind?: "tauri" | "web"; target?: string; remoteUrl?: boolean; select?: "file" | "directory"; shared?: boolean;
} = {}) {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const store = createSessionStore();
  store.getState().setMachines([machine], "local");
  if (remoteUrl) store.getState().setDaemonUrl("ws://remote.test:7878");
  if (shared) {
    store.getState().addServer({
      serverId: "relay", relayUrl: relay, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
    });
    const context = emptyContext("relay", "relay");
    context.relayUrl = relay;
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: "relay", workspaceId: "team" });
    store.getState().setMachines([machine], "relay");
    store.getState().setDaemonBindings([{ relayUrl: relay, machineId: "here", workspaceId: "team" }]);
  }
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  render(<StrictMode>
    <PlatformProvider value={{ ...platform, kind }}>
      <AppProvider value={{ store, controller: {} as Controller }}>
        <BrowsePath machineId={target} select={select} onSelect={onSelect} onCancel={onCancel} />
      </AppProvider>
    </PlatformProvider>
  </StrictMode>);
  return { store, onSelect, onCancel };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  invoke.mockReset();
  vi.unstubAllGlobals();
});

it.each(["file", "directory"] as const)("opens one native %s picker even under StrictMode", async (select) => {
  invoke.mockResolvedValue("C:\\work\\chosen");
  const { onSelect } = mount({ select, shared: select === "directory" });
  await waitFor(() => expect(onSelect).toHaveBeenCalledWith("C:\\work\\chosen"));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("pick_local_path", { directory: select === "directory" });
  expect(onSelect).toHaveBeenCalledTimes(1);
});

it.each([
  { target: "remote", shared: true },
  { kind: "web" as const },
  { remoteUrl: true },
])("uses the preserved picker when native browsing would target the wrong filesystem (%j)", (options) => {
  mount(options);
  expect(screen.getByText(`In-app picker for ${options.target ?? "here"}`)).toBeDefined();
  expect(invoke).not.toHaveBeenCalled();
});

it("discards a native selection after the workspace changes", async () => {
  let finish!: (path: string) => void;
  invoke.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
  const { store, onSelect, onCancel } = mount({ shared: true });
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  act(() => store.getState().setActiveScope({ contextId: "local" }));
  await act(async () => finish("C:\\work\\chosen"));
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onSelect).not.toHaveBeenCalled();
});

it("does not select a path when the user cancels the native dialog", async () => {
  invoke.mockResolvedValue(null);
  const { onSelect, onCancel } = mount();
  await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  expect(onSelect).not.toHaveBeenCalled();
});
