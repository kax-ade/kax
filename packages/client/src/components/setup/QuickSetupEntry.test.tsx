import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "../../App.js";
import { AppProvider } from "../../react/context.js";
import { PlatformProvider } from "../../platform/context.js";
import { emptyConfigStore } from "../../store/configStore.js";
import { emptyCredentialStore } from "../../store/credentials.js";
import { createSessionStore } from "../../store/store.js";
import { emptyContext, type ActiveScope } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";
import { requestQuickSetup } from "./intent.js";
import { resetWorkspacePage } from "../workspacePages/route.js";

beforeEach(() => { localStorage.clear(); resetWorkspacePage(); });

it("serializes shared entry, sends only locally, restores scope, and reopens General settings", async () => {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: true });
  store.getState().setQuickSetup({ version: 1, state: "deferred", lastPage: "agent", vendor: "claude" });
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-10-08" }], "local");
  store.setState({ contexts: new Map([...store.getState().contexts, ["shared", emptyContext("relay", "shared")]]) });
  const original = { contextId: "shared", workspaceId: "workspace" };
  store.getState().setActiveScope(original);
  let release!: () => void;
  const entry = new Promise<void>((resolve) => { release = resolve; });
  const switchContext = vi.fn(async (scope: ActiveScope) => {
    if (scope.contextId === "local") await entry;
    store.getState().setActiveScope(scope);
    store.getState().setConnection("connected");
  });
  const readMachineNode = vi.fn(async () => {
    expect(store.getState().active.contextId).toBe("local");
    return { resolution: { node: null }, version: "v1", installing: false };
  });
  const controller = {
    switchContext,
    readMachineNode,
    readMachineName: vi.fn(async () => ({ name: null, hostname: "This machine", version: "v1" })),
    readMachineProviders: vi.fn(async () => ({ providers: [] })),
  } as unknown as Controller;
  render(<PlatformProvider value={{ kind: "tauri", hasLocalDaemon: true, localDaemon: null, config: emptyConfigStore, credentials: emptyCredentialStore, getAppVersion: async () => "test", themeReader: () => null, exportTheme: async () => {}, openExternal: async () => {} }}>
    <AppProvider value={{ store, controller }}><App /></AppProvider>
  </PlatformProvider>);
  act(() => { requestQuickSetup("import", true); requestQuickSetup("full", true); });
  await waitFor(() => expect(switchContext).toHaveBeenCalledOnce());
  expect(readMachineNode).not.toHaveBeenCalled();
  await act(async () => release());
  await screen.findByRole("heading", { name: "Import sessions" });
  expect(readMachineNode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Set up later" }));
  await screen.findByRole("button", { name: "Resume setup" });
  expect(document.querySelectorAll('[data-quick-setup-target]')).toHaveLength(1);
  expect(switchContext.mock.calls.map(([scope]) => scope)).toEqual([{ contextId: "local" }, original]);
  expect(store.getState().active).toEqual(original);
  expect(store.getState().quickSetup).toEqual({ version: 1, state: "deferred", lastPage: "agent", vendor: "claude" });
});

it("does not dispatch a queued scope switch after the shell unmounts", async () => {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: true });
  store.setState({ contexts: new Map([...store.getState().contexts, ["shared", emptyContext("relay", "shared")]]) });
  store.getState().setActiveScope({ contextId: "shared", workspaceId: "workspace" });
  const switchContext = vi.fn(async () => {});
  const controller = { switchContext } as unknown as Controller;
  const view = render(<PlatformProvider value={{ kind: "tauri", hasLocalDaemon: true, localDaemon: null, config: emptyConfigStore, credentials: emptyCredentialStore, getAppVersion: async () => "test", themeReader: () => null, exportTheme: async () => {}, openExternal: async () => {} }}>
    <AppProvider value={{ store, controller }}><App /></AppProvider>
  </PlatformProvider>);
  act(() => { requestQuickSetup("import", true); });
  view.unmount();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(switchContext).not.toHaveBeenCalled();
  expect(store.getState().active.contextId).toBe("shared");
  expect(store.getState().quickSetupActive).toBe(false);
});
