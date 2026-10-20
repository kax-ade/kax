import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { getMachineSettingsDialog, resetMachineSettingsDialog } from "../machine/machineSettingsDialogStore.js";
import { beforeEach, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { LocalHomePage } from "./LocalHomePage.js";
import { onQuickSetup } from "../setup/intent.js";
import { getWorkspaceRoute, resetWorkspacePage } from "./route.js";

beforeEach(() => { localStorage.clear(); resetWorkspacePage(); });

function home(ready = false) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: ["claude"] }], "local");
  store.getState().setConnection("connected");
  if (ready) store.setState({ projects: new Map([["p", { projectId: "p", name: "Work", path: "/work", machineId: "local", health: "ok", vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } } }]]) });
  const controller = {
    readMachineNode: vi.fn(async () => ({ resolution: { node: { path: "/node", version: "22.12.0", source: "system" } }, installing: false, version: "v1" })),
    readMachineProviders: vi.fn(async () => ({ providers: ready ? [{ vendor: "claude", mode: "cli", profiles: [], reference: { entries: [{ key: "account.email", value: "dev@test" }] } }] : [] })),
  } as unknown as Controller;
  render(<AppProvider value={{ store, controller }}><LocalHomePage /></AppProvider>);
  return { store, controller };
}

it("opens full setup from the incomplete work hub", async () => {
  const intent = vi.fn();
  const stop = onQuickSetup(intent);
  const { controller } = home();
  await waitFor(() => expect(controller.readMachineProviders).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Resume setup" }));
  expect(intent).toHaveBeenCalledWith({ target: "full", fromSettings: false });
  expect(screen.queryByLabelText("daemon url")).toBeNull();
  stop();
});

/**
 * New chat and the project actions stay; the machine-settings links do not. The sidebar's Machine
 * settings row is the one door to those pages, so home offering them again was a duplicate.
 */
it("retains new chat and project actions, without a second set of machine settings links", async () => {
  const { controller } = home(true);
  await screen.findByRole("button", { name: "start a new chat on this machine" });
  expect(screen.getByTestId("home-projects")).toBeDefined();
  expect(screen.queryByRole("navigation", { name: "settings for this machine" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Node runtime" })).toBeNull();
  expect(controller.readMachineProviders).toHaveBeenCalledOnce();
});

it("puts Create project and Import projects on one row, and the import opens its page", async () => {
  home(true);
  const create = await screen.findByRole("button", { name: "create a project on this machine" });
  const importProjects = screen.getByTestId("home-import-projects");
  // `CreateProjectAction` brings its own wrapper, so the row is the import button's parent.
  expect(importProjects.parentElement!.contains(create)).toBe(true);
  fireEvent.click(importProjects);
  expect(getWorkspaceRoute()?.page).toBe("importProjects");
});

it("offers the setup's auto register switch, and turning it here changes the same setting", async () => {
  const { store } = home(true);
  store.getState().setAutoRegisterFolders(false);
  const toggle = await screen.findByRole("switch", { name: "Auto register" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText("Detected folders stay out of the workspace until you import them.")).toBeDefined();
  fireEvent.click(toggle);
  expect(store.getState().autoRegisterFolders).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("Every detected folder becomes a project, and so does any folder detected later.")).toBeDefined();
  fireEvent.click(toggle);
  expect(store.getState().autoRegisterFolders).toBe(false);
});

/**
 * The link that replaced "App settings" (owner, 2026-10-20) opens the Machine settings dialog for
 * **the machine the switcher names** -- a remote one included -- not always this box.
 */
it("opens Machine settings for the switcher's machine, remote ones included", async () => {
  resetMachineSettingsDialog();
  const { store } = home(true);
  act(() => {
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: ["claude"] },
      { machineId: "m-2", name: "Lab", online: true, lastSeenAt: "2026-10-08", capabilities: ["claude"] },
    ], "local");
    store.getState().setActiveMachineId("m-2");
  });
  fireEvent.click(await screen.findByTestId("home-machine-settings"));
  expect(getMachineSettingsDialog()).toMatchObject({ machineId: "m-2", machineName: "Lab", section: "general" });
  // A dialog, not a page: home stays where it was.
  expect(getWorkspaceRoute()).toBeUndefined();
  expect(screen.queryByRole("button", { name: "App settings" })).toBeNull();
});

/** Home links to the import; it does not import. The folders are chosen on the Import projects page. */
it("links to the Import projects page rather than importing from home", async () => {
  home(true);
  const link = await screen.findByTestId("home-import-projects");
  expect(screen.queryByRole("button", { name: /^Import \d+ folders?$/ })).toBeNull();
  fireEvent.click(link);
  expect(getWorkspaceRoute()).toMatchObject({ page: "importProjects" });
});
