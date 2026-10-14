import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "../App.js";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import { webPlatform } from "../platform/index.js";
import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext, type ActiveScope } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import type { Platform } from "../platform/types.js";
import { resetWorkspacePage } from "./workspacePages/route.js";

const DESKTOP: Platform = {
  kind: "tauri", hasLocalDaemon: true, localDaemon: null, config: emptyConfigStore, credentials: emptyCredentialStore,
  getAppVersion: async () => "test", themeReader: () => null, exportTheme: async () => {}, openExternal: async () => {},
};

beforeEach(() => { localStorage.clear(); resetWorkspacePage(); });

function onServer() {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: true });
  store.setState({ contexts: new Map([...store.getState().contexts, ["shared", emptyContext("relay", "shared")]]) });
  store.getState().setActiveScope({ contextId: "shared", workspaceId: "workspace" });
  const switchContext = vi.fn(async (scope: ActiveScope) => { store.getState().setActiveScope(scope); });
  return { store, switchContext, controller: { switchContext } as unknown as Controller };
}

/**
 * Switching remote workspaces off while the window is on a server takes it home to this machine: the
 * rail no longer shows a way back from a server, so staying there would strand the window.
 */
it("returns to this machine when remote workspaces are switched off on a server", async () => {
  const { store, switchContext, controller } = onServer();
  render(<PlatformProvider value={DESKTOP}><AppProvider value={{ store, controller }}><App /></AppProvider></PlatformProvider>);
  expect(switchContext).not.toHaveBeenCalled();

  act(() => store.getState().setRemoteFeaturesExperiment(false));

  await waitFor(() => expect(switchContext).toHaveBeenCalledWith({ contextId: "local" }));
  expect(store.getState().active.contextId).toBe("local");
});

/** The web build has no local daemon to go home to, and remote is all it is: the switch is moot. */
it("stays on the server on the web whatever the switch says", async () => {
  const { store, switchContext, controller } = onServer();
  store.setState({ remoteFeaturesExperiment: false });
  render(<PlatformProvider value={webPlatform}><AppProvider value={{ store, controller }}><App /></AppProvider></PlatformProvider>);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(switchContext).not.toHaveBeenCalled();
});
