import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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

it("retains new chat, project actions and machine settings on a configured machine", async () => {
  const { controller } = home(true);
  await screen.findByRole("button", { name: "start a new chat on this machine" });
  expect(screen.getByTestId("home-projects")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Node runtime" }));
  expect(getWorkspaceRoute()).toMatchObject({ page: "machine", machineId: "local", section: "node" });
  expect(controller.readMachineProviders).toHaveBeenCalledOnce();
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

/** Home links to the import; it does not import. The folders are chosen on the Import projects page. */
it("links to the Import projects page rather than importing from home", async () => {
  home(true);
  const link = await screen.findByTestId("home-import-projects");
  expect(screen.queryByRole("button", { name: /^Import \d+ folders?$/ })).toBeNull();
  fireEvent.click(link);
  expect(getWorkspaceRoute()).toMatchObject({ page: "importProjects" });
});
