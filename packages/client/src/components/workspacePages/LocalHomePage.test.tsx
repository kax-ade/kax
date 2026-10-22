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

function home(ready = false, environment: { checkMachineEnvironment?: unknown; fixMachineEnvironment?: unknown; undoMachineEnvironment?: unknown } = {}) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: ["claude"] }], "local");
  store.getState().setConnection("connected");
  if (ready) store.setState({ projects: new Map([["p", { projectId: "p", name: "Work", path: "/work", machineId: "local", health: "ok", vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } } }]]) });
  const controller = {
    readMachineNode: vi.fn(async () => ({ resolution: { node: { path: "/node", version: "22.12.0", source: "system" } }, installing: false, version: "v1" })),
    readMachineProviders: vi.fn(async () => ({ providers: ready ? [{ vendor: "claude", mode: "cli", profiles: [], reference: { entries: [{ key: "account.email", value: "dev@test" }] } }] : [] })),
    checkMachineEnvironment: vi.fn(async () => []),
    ...environment,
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

/*
  The environment check (#1380). Home is what the app opens on, so these are what "checked at every
  start" means: the page reads the machine on mount and lists what it found, each with one fix that
  routes somewhere or re-reads -- never one that changes the machine.
*/
function checkedHome(providers: unknown[], { node = { node: { path: "/node", version: "22.12.0", source: "system" } } as unknown } = {}) {
  resetMachineSettingsDialog();
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: ["claude"] }], "local");
  store.getState().setConnection("connected");
  const snapshot = { providers };
  const controller = {
    readMachineNode: vi.fn(async () => ({ resolution: node, installing: false, version: "v1" })),
    readMachineProviders: vi.fn(async () => snapshot),
    probeMachineProviders: vi.fn(async () => snapshot),
    checkMachineEnvironment: vi.fn(async () => []),
  } as unknown as Controller;
  render(<AppProvider value={{ store, controller }}><LocalHomePage /></AppProvider>);
  return { controller, snapshot };
}

const signedIn = { vendor: "claude", mode: "cli", profiles: [], reference: { entries: [{ key: "account.email", value: "dev@test" }] } };

it("says the environment check found nothing on a healthy machine", async () => {
  checkedHome([signedIn]);
  expect(await screen.findByText("No problems found on this machine.")).toBeDefined();
  expect(screen.getByTestId("environment-check").querySelectorAll("li")).toHaveLength(0);
});

it("lists a failed test turn with the vendor's words, and Test again shows the new verdict", async () => {
  const failing = { providers: [{ ...signedIn, probe: { state: "fail", route: "cli", error: "connect ECONNREFUSED 127.0.0.1:8080" } }] };
  const passing = { providers: [{ ...signedIn, probe: { state: "pass", route: "cli" } }] };
  const { controller } = checkedHome([]);
  let current: unknown = failing;
  let releaseProbe!: () => void;
  vi.mocked(controller.readMachineProviders).mockImplementation(async () => current as never);
  vi.mocked(controller.probeMachineProviders).mockImplementation(() => new Promise((resolve) => {
    releaseProbe = () => { current = passing; resolve(passing as never); };
  }));
  fireEvent.click(screen.getByTestId("environment-check-redetect"));
  const row = await screen.findByTestId("environment-finding-probe:claude");
  expect(row.textContent).toContain("Claude is configured, but a test message failed.");
  expect(row.textContent).toContain("connect ECONNREFUSED 127.0.0.1:8080");
  expect(screen.getByText("1 thing to look at.")).toBeDefined();
  const retest = screen.getByRole("button", { name: "Test again" });
  fireEvent.click(retest);
  await waitFor(() => expect(controller.probeMachineProviders).toHaveBeenCalledWith("local", { vendors: ["claude"], force: true }));
  // Disabled while the turn runs, rather than inviting a second one.
  expect((retest as HTMLButtonElement).disabled).toBe(true);
  await act(async () => releaseProbe());
  await waitFor(() => expect(screen.queryByTestId("environment-finding-probe:claude")).toBeNull());
  expect(screen.getByText("No problems found on this machine.")).toBeDefined();
  expect((screen.getByTestId("environment-check-redetect") as HTMLButtonElement).disabled).toBe(false);
});

it("routes a broken program to Machine settings › Agents for that vendor", async () => {
  checkedHome([{ ...signedIn, executable: { state: "missing", method: "path", configuredPath: "D:/gone/claude.exe", detail: "no such file" } }]);
  const row = await screen.findByTestId("environment-finding-executable:claude");
  expect(row.textContent).toContain("D:/gone/claude.exe");
  fireEvent.click(screen.getByRole("button", { name: "Open Agents settings" }));
  expect(getMachineSettingsDialog()).toMatchObject({ machineId: "local", section: "providers", vendor: "claude" });
});

it("routes a missing Node.js to the Node.js settings", async () => {
  checkedHome([signedIn], { node: { node: null, configured: null, system: null, systemError: "node was not found on PATH", managed: null, managedVersion: "22.12.0", minimumMajor: 22 } });
  const row = await screen.findByTestId("environment-finding-node:missing");
  expect(row.textContent).toContain("node was not found on PATH");
  fireEvent.click(screen.getByRole("button", { name: "Open Node.js settings" }));
  expect(getMachineSettingsDialog()).toMatchObject({ section: "node" });
});

it("copies the vendor's own sign-in command rather than signing in", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  checkedHome([{ ...signedIn, reference: { entries: [] } }]);
  fireEvent.click(await screen.findByRole("button", { name: "Copy claude auth login" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("claude auth login"));
  expect(await screen.findByText("Copied")).toBeDefined();
});

it("Check again re-reads the machine once and spends no test turn", async () => {
  const { controller } = checkedHome([signedIn]);
  await screen.findByText("No problems found on this machine.");
  fireEvent.click(screen.getByTestId("environment-check-redetect"));
  await waitFor(() => expect((screen.getByTestId("environment-check-redetect") as HTMLButtonElement).disabled).toBe(false));
  expect(controller.readMachineProviders).toHaveBeenCalledTimes(2);
  expect(controller.readMachineNode).toHaveBeenCalledTimes(2);
  expect(controller.probeMachineProviders).not.toHaveBeenCalled();
});

it("does not call the machine clear before it has answered", async () => {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: ["claude"] }], "local");
  store.getState().setConnection("connected");
  const never = { readMachineNode: vi.fn(() => new Promise(() => {})), readMachineProviders: vi.fn(() => new Promise(() => {})), checkMachineEnvironment: vi.fn(() => new Promise(() => {})) } as unknown as Controller;
  render(<AppProvider value={{ store, controller: never }}><LocalHomePage /></AppProvider>);
  expect(await screen.findByText("Checking this machine…")).toBeDefined();
  expect(screen.queryByText("No problems found on this machine.")).toBeNull();
});

it("reads again while the daemon is still checking a program, and shows what it then finds", async () => {
  const checking = { providers: [{ ...signedIn, executable: { path: "/c/claude", state: "checking", method: "auto" } }] };
  const rejected = { providers: [{ ...signedIn, executable: { path: "/c/claude", state: "rejected", method: "auto", detail: "exec format error" } }] };
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { controller } = checkedHome([]);
    vi.mocked(controller.readMachineProviders).mockResolvedValueOnce(checking as never).mockResolvedValue(rejected as never);
    fireEvent.click(screen.getByTestId("environment-check-redetect"));
    expect(await screen.findByText("Checking this machine…")).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    const row = await screen.findByTestId("environment-finding-executable:claude");
    expect(row.textContent).toContain("exec format error");
  } finally { vi.useRealTimers(); }
});

/*
  #1380: a vendor-file fix is shown before it is made, sent with the value the person saw, and
  undoable from the panel after its finding has gone.
*/
it("confirms a vendor-file edit, makes it through the daemon, and offers Undo", async () => {
  const edit = {
    action: "disable-mcp", target: "codex-config", path: ["mcp_servers", "unityMCP"],
    file: "/home/me/.codex/config.toml", key: "mcp_servers.unityMCP.enabled", after: "false",
  };
  const issue = { id: "mcp-unreachable:codex:unityMCP", kind: "mcp-unreachable", vendor: "codex", subject: "unityMCP", target: "http://127.0.0.1:8080/mcp", edit };
  const undo = { target: "codex-config", path: ["mcp_servers", "unityMCP", "enabled"], backup: "config.toml.cadre-backup-20261022T000000000Z", written: "a".repeat(64) };
  let issues: unknown[] = [issue];
  const checkMachineEnvironment = vi.fn(async () => issues);
  const fixMachineEnvironment = vi.fn(async () => {
    issues = [];
    return { type: "machine.environment.fix.result", machineId: "local", requestId: "r", file: edit.file, key: edit.key, backup: `/home/me/.codex/${undo.backup}`, undo };
  });
  const undoMachineEnvironment = vi.fn(async () => ({ type: "machine.environment.fix.result", machineId: "local", requestId: "u", file: edit.file, key: edit.key, backup: `/home/me/.codex/${undo.backup}`, restored: "file" }));
  home(true, { checkMachineEnvironment, fixMachineEnvironment, undoMachineEnvironment });
  fireEvent.click(await screen.findByTestId("environment-fix-edit"));
  // Nothing is sent before the person has seen the edit and agreed to it.
  expect(screen.getByTestId("config-edit-file").textContent).toBe(edit.file);
  expect(screen.getByTestId("config-edit-key").textContent).toBe(edit.key);
  expect(screen.getByTestId("config-edit-before").textContent).toBe("not set");
  expect(screen.getByTestId("config-edit-after").textContent).toBe("false");
  expect(fixMachineEnvironment).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("config-edit-confirm"));
  await waitFor(() => expect(fixMachineEnvironment).toHaveBeenCalledWith("local", { action: edit.action, target: edit.target, path: edit.path }, null));
  const status = await screen.findByTestId("environment-change");
  expect(status.textContent).toContain("Changed mcp_servers.unityMCP.enabled");
  expect(status.textContent).toContain(undo.backup);
  // The finding goes on the re-check; the Undo stays.
  await waitFor(() => expect(screen.queryByTestId("environment-fix-edit")).toBeNull());
  fireEvent.click(screen.getByTestId("environment-change-undo"));
  await waitFor(() => expect(undoMachineEnvironment).toHaveBeenCalledWith("local", undo));
  expect((await screen.findByTestId("environment-change")).textContent).toContain("Restored");
});

it("hides the models the endpoint does not serve in CADRE's pickers, and Undo brings them back", async () => {
  const issue = { id: "model-not-served:codex:http://proxy", kind: "model-not-served", vendor: "codex", subject: "http://proxy", models: ["o3", "gpt-5-codex"] };
  const { store } = home(true, { checkMachineEnvironment: vi.fn(async () => [issue]) });
  store.getState().setHiddenModels("local", "codex", ["kept"]);
  fireEvent.click(await screen.findByTestId("environment-fix-hide-models"));
  expect(store.getState().hiddenModels.local?.codex).toEqual(["kept", "o3", "gpt-5-codex"]);
  await waitFor(() => expect(screen.queryByTestId("environment-fix-hide-models")).toBeNull());
  fireEvent.click(screen.getByTestId("environment-hid-undo"));
  expect(store.getState().hiddenModels.local?.codex).toEqual(["kept"]);
});
