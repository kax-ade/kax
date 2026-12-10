import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { QuickSetupHost } from "./QuickSetupHost.js";
import type { QuickSetupTarget } from "../../store/quickSetup.js";
import { StrictMode } from "react";
import * as scopedController from "./scopedController.js";
import { PlatformProvider } from "../../platform/context.js";
import { webPlatform } from "../../platform/platform.web.js";
import type { LocalDaemon, SandboxStatus } from "../../platform/localDaemon.js";

beforeEach(() => localStorage.clear());
afterEach(() => { vi.restoreAllMocks(); });
const INVALID_NODE: NodeRuntimeResolutionMsg = {
  node: { path: "/usr/bin/node", version: "22.12.0", source: "system" },
  system: { path: "/usr/bin/node", version: "22.12.0", source: "system" },
  configured: { path: "/missing/node", version: null, error: "Node executable was not found at this path." },
  systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22,
};
function setup(target: QuickSetupTarget = "full", options: { fresh?: boolean; connected?: boolean; project?: boolean; broken?: boolean; pendingProviders?: boolean; noAgents?: boolean; strict?: boolean; daemon?: LocalDaemon; configure?: (store: ReturnType<typeof createSessionStore>, controller: Controller) => void } = {}) {
  const store = createSessionStore();
  if (target === "full" && !options.fresh) store.getState().setQuickSetup({ version: 1, state: "pending", lastPage: "import" });
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: options.noAgents ? [] : ["codex"] }], "local");
  store.getState().setConnection(options.connected === false ? "disconnected" : "connected");
  if (options.project) store.setState({ projects: new Map([["p", { projectId: "p", name: "Work", path: "/work", machineId: "local", health: "ok", vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } } }]]) });
  const controller = {
    readMachineNode: vi.fn(async () => ({ resolution: { node: { path: "/node", version: "22.12.0", source: "system" } }, version: "v1", installing: false })),
    readMachineProviders: vi.fn(async () => ({ models: [], providers: [{ vendor: "codex", mode: "cli", profiles: [], executable: { path: "/codex", version: "0.147.0", state: "ready" }, reference: { entries: [{ key: "provider", value: "OpenAI" }] }, ...(options.broken ? { probe: { state: "fail", route: "cli", error: "Account quota exhausted" } } : {}) }] })),
    probeMachineProviders: vi.fn(async () => ({})),
    connect: vi.fn(async () => {}),
  } as unknown as Controller;
  if (options.pendingProviders) controller.readMachineProviders = vi.fn(() => new Promise(() => {}));
  options.configure?.(store, controller);
  const exit = vi.fn(async () => {});
  const content = <AppProvider value={{ store, controller }}><QuickSetupHost target={target} onExit={exit} /></AppProvider>;
  const flow = options.daemon ? <PlatformProvider value={{ ...webPlatform, hasLocalDaemon: true, localDaemon: options.daemon }}>{content}</PlatformProvider> : content;
  render(options.strict ? <StrictMode>{flow}</StrictMode> : flow);
  return { store, controller, exit };
}

function sandboxDaemon(overrides: Partial<LocalDaemon> = {}): LocalDaemon {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
  const stopped = { state: "stopped" as const, url: "ws://127.0.0.1:7878", canStart: true };
  const mirror = { enabled: false, explicit: true, changed: false, file: "C:/state/config.json" };
  return {
    paths: async () => ({ nativeCli: "C:/Program Files/Cadre/cadre.exe", stateDir: "C:/state", isDev: false }),
    status: async () => stopped, start: async () => stopped, stop: async () => stopped,
    logs: async () => [], reveal: async () => {}, loopbackToken: async () => null,
    mirror: async () => mirror, setMirror: async () => mirror,
    machineAdd: async () => { throw new Error("unexpected machineAdd"); },
    sandbox: vi.fn(async () => ({ enabled: true, ready: true, runtime: "C:/Program Files/Cadre/runtime/cli.js" })),
    setupSandbox: vi.fn(async () => {}), uninstallSandbox: vi.fn(async () => {}),
    ...overrides,
  };
}

it("confirms sandbox removal and lets Cancel leave the installation alone", async () => {
  const daemon = sandboxDaemon();
  setup("full", { connected: false, daemon });
  fireEvent.click(await screen.findByRole("button", { name: "Uninstall sandbox" }));
  expect(screen.getByText(/This also affects Gear Zero/)).toBeDefined();
  expect(daemon.uninstallSandbox).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByText(/This also affects Gear Zero/)).toBeNull();
  expect(daemon.uninstallSandbox).not.toHaveBeenCalled();
});

it("waits for removal then refreshes readiness and offers sandbox setup again", async () => {
  let finish!: () => void;
  const daemon = sandboxDaemon({ uninstallSandbox: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) });
  const { exit } = setup("full", { connected: false, daemon });
  fireEvent.click(await screen.findByRole("button", { name: "Uninstall sandbox" }));
  fireEvent.click(screen.getByRole("button", { name: "Uninstall sandbox" }));
  expect((screen.getByRole("button", { name: "Removing sandbox..." }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Set up later" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(exit).not.toHaveBeenCalled();
  expect(daemon.uninstallSandbox).toHaveBeenCalledOnce();
  vi.mocked(daemon.sandbox!).mockResolvedValue({ enabled: true, ready: false, runtime: "C:/runtime/cli.js", reason: "Setup required" });
  await act(async () => finish());
  expect(await screen.findByRole("button", { name: "Enable sandbox" })).toBeDefined();
  expect(daemon.sandbox).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("alert").textContent).toBe("Setup required");
});

it.each(["UAC cancelled", "Sandbox removal failed"])("keeps sandbox removal retryable after %s", async (reason) => {
  const daemon = sandboxDaemon({ uninstallSandbox: vi.fn().mockRejectedValue(new Error(reason)) });
  setup("full", { connected: false, daemon });
  fireEvent.click(await screen.findByRole("button", { name: "Uninstall sandbox" }));
  fireEvent.click(screen.getByRole("button", { name: "Uninstall sandbox" }));
  expect((await screen.findByRole("alert")).textContent).toBe(reason);
  expect((screen.getByRole("button", { name: "Uninstall sandbox" }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByRole("button", { name: "Enable sandbox" })).toBeNull();
  expect(daemon.sandbox).toHaveBeenCalledOnce();
});

it("offers uninstall for a partially provisioned sandbox", async () => {
  const status: SandboxStatus = { enabled: true, ready: false, runtime: "C:/runtime/cli.js", reason: "Sandbox account missing" };
  setup("full", { connected: false, daemon: sandboxDaemon({ sandbox: vi.fn(async () => status) }) });
  expect(await screen.findByRole("button", { name: "Uninstall sandbox" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Enable sandbox" })).toBeDefined();
});

it("does not retain ready after removal when the status refresh fails", async () => {
  const daemon = sandboxDaemon();
  setup("full", { connected: false, daemon });
  fireEvent.click(await screen.findByRole("button", { name: "Uninstall sandbox" }));
  vi.mocked(daemon.sandbox!).mockRejectedValueOnce(new Error("Status unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "Uninstall sandbox" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Status unavailable");
  expect(screen.getByRole("button", { name: "Enable sandbox" })).toBeDefined();
  expect(screen.queryByText(/^The sandbox is ready/)).toBeNull();
  vi.mocked(daemon.sandbox!).mockResolvedValue({ enabled: true, ready: false, runtime: "C:/runtime/cli.js" });
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("resumes at Engine while disconnected and persists Set up later", async () => {
  const { store, controller, exit } = setup("full", { connected: false });
  expect(screen.getByRole("heading", { name: "Daemon" })).toBeDefined();
  expect(controller.readMachineNode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Set up later" }));
  await waitFor(() => expect(exit).toHaveBeenCalledOnce());
  expect(store.getState().quickSetup.state).toBe("deferred");
});

it("starts a fresh run with appearance even before the engine connects", async () => {
  const { store, controller } = setup("full", { fresh: true, connected: false });
  expect(screen.getByRole("heading", { name: "Appearance" })).toBeDefined();
  expect(screen.getByRole("combobox", { name: "language" })).toBeDefined();
  expect(screen.getByRole("combobox", { name: "theme" })).toBeDefined();
  expect(screen.getAllByRole("combobox")).toHaveLength(2);
  expect(screen.queryByLabelText("display font")).toBeNull();
  expect(screen.queryByLabelText("transcript detail level")).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: /export theme/i })).toBeNull();
  expect(controller.readMachineNode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "dark" }));
  expect(store.getState().themeMode).toBe("dark");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByRole("heading", { name: "Daemon" });
});

it("replaces Continue with a red error for a saved invalid path despite a working fallback", async () => {
  const { store } = setup("full", { configure: (store, controller) => {
    store.getState().setQuickSetup({ version: 1, state: "pending", lastPage: "node" });
    store.getState().setMachineNodeRuntime("local", INVALID_NODE);
    controller.readMachineNode = vi.fn(async () => ({ resolution: INVALID_NODE, version: "v2", installing: false }));
  } });
  await screen.findByRole("heading", { name: "Node runtime" });
  expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  const error = screen.getByRole("alert", { name: "Node.js error" });
  expect(error.className).toContain("text-destructive");
  expect(error.getAttribute("title")).toBeNull();
  expect(error.closest("[data-tooltip-label]")?.getAttribute("data-tooltip-label")).toBe(INVALID_NODE.configured!.error);
  expect((screen.getByRole("button", { name: "Agents" }) as HTMLButtonElement).disabled).toBe(true);
  expect(store.getState().machines.get("local")?.nodeRuntime?.configured?.path).toBe("/missing/node");
  act(() => store.getState().setMachineNodeRuntime("local", { ...INVALID_NODE, configured: null }));
  await waitFor(() => expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false));
});

it("rejects completion when a saved path has become invalid even though fallback Node works", async () => {
  const { controller, exit, store } = setup();
  await screen.findByRole("heading", { name: "Import sessions" });
  vi.mocked(controller.readMachineNode).mockResolvedValueOnce({ resolution: INVALID_NODE, version: "v2", installing: false });
  fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("setup changed"));
  expect(exit).not.toHaveBeenCalled();
  expect(store.getState().quickSetup.state).toBe("pending");
});

it("recognizes an already configured machine and keeps failed probes out of New chat", async () => {
  const { store, exit } = setup("full", { project: true, broken: true });
  await screen.findByRole("heading", { name: "Import sessions" });
  expect((await screen.findByRole("alert")).textContent).toContain("Account quota exhausted");
  expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
  await waitFor(() => expect(exit).toHaveBeenCalledOnce());
  expect(store.getState().quickSetup.state).toBe("completed");
});

it("keeps targeted completion independent of the full run's page and presentation", async () => {
  const { store, exit } = setup("import");
  act(() => store.getState().setQuickSetup({ version: 1, state: "deferred", lastPage: "agent", vendor: "claude" }));
  await screen.findByRole("heading", { name: "Import sessions" });
  const before = store.getState().quickSetup;
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(exit).toHaveBeenCalledOnce());
  expect(store.getState().quickSetup).toEqual(before);
});

it("offers optional import without project creation across Back", async () => {
  setup("import");
  await screen.findByRole("heading", { name: "Import sessions" });
  expect(screen.queryByText("Checking this machine…")).toBeNull();
  expect(screen.queryByPlaceholderText(/path/i)).toBeNull();
  expect(screen.getByRole("button", { name: "Done" }).hasAttribute("disabled")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await screen.findByRole("heading", { name: "Daemon" });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByRole("heading", { name: "Import sessions" });
  expect(screen.queryByPlaceholderText(/path/i)).toBeNull();
});

it.each(["node", "import"] as const)("completes %s without waiting for agent discovery", async (target) => {
  const { exit } = setup(target, { project: true, pendingProviders: true, noAgents: true });
  await screen.findByRole("heading", { name: target === "node" ? "Node runtime" : "Import sessions" });
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(exit).toHaveBeenCalledOnce());
});

it("keeps completion open after a transient read failure and lets New chat retry", async () => {
  const { controller, exit, store } = setup("full", { project: true });
  await screen.findByRole("heading", { name: "Import sessions" });
  vi.mocked(controller.readMachineNode).mockRejectedValueOnce(new Error("Engine temporarily unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Engine temporarily unavailable"));
  expect(exit).not.toHaveBeenCalled();
  expect(store.getState().quickSetup.state).toBe("pending");
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  await waitFor(() => expect(exit).toHaveBeenCalledWith({ machineId: "local", vendor: "codex", path: "/work" }));
  expect(store.getState().quickSetup.state).toBe("completed");
});

it("retains live reads and exit behavior through StrictMode resubscription", async () => {
  const { exit } = setup("full", { project: true, strict: true });
  await screen.findByRole("heading", { name: "Import sessions" });
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  await waitFor(() => expect(exit).toHaveBeenCalledWith({ machineId: "local", vendor: "codex", path: "/work" }));
});

it("does not seed a local chat with another machine's project path", async () => {
  const { exit } = setup("full", { project: true, configure: (store) => {
    const project = store.getState().projects.get("p")!;
    store.setState({ projects: new Map([["other", { ...project, projectId: "other", machineId: "remote", path: "/remote" }], ["p", project]]) });
  } });
  await screen.findByRole("heading", { name: "Import sessions" });
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  await waitFor(() => expect(exit).toHaveBeenCalledWith({ machineId: "local", vendor: "codex", path: "/work" }));
});

it("rechecks connection lifetime after draining reads and allows completion to retry", async () => {
  const originalGate = scopedController.scopedSetupController;
  let changed = false;
  const gateFactory = vi.spyOn(scopedController, "scopedSetupController").mockImplementation((...args) => {
    const gate = originalGate(...args);
    return { ...gate, async close() {
      await gate.close();
      if (!changed) {
        changed = true;
        args[1].getState().setConnection("disconnected");
        args[1].getState().setConnection("connected");
      }
    } };
  });
  try {
    const { store, exit } = setup();
    await screen.findByRole("heading", { name: "Import sessions" });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("setup changed"));
    expect(exit).not.toHaveBeenCalled();
    expect(store.getState().quickSetup.state).toBe("pending");
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
    await waitFor(() => expect(exit).toHaveBeenCalledOnce());
  } finally { gateFactory.mockRestore(); }
});

it("probes a newly selected vendor after the previous vendor's in-flight probe settles", async () => {
  let finish!: () => void;
  const probe = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue({});
  setup("full", { configure: (store, controller) => {
    store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, lastSeenAt: "2026-10-08", capabilities: ["codex", "claude"] }], "local");
    store.getState().setQuickSetup({ version: 1, state: "pending", lastPage: "agent", vendor: "codex" });
    controller.probeMachineProviders = probe;
    controller.readMachineProviders = vi.fn(async () => ({ models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [], providers: (["codex", "claude"] as const).map((vendor) => ({ vendor, mode: "cli" as const, profiles: [], reference: { entries: [{ key: "provider", value: "configured" }] } })) }));
  } });
  await screen.findByRole("heading", { name: "Agents" });
  await waitFor(() => expect(probe).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("radio", { name: /Claude/ }));
  expect(probe).toHaveBeenCalledOnce();
  await act(async () => finish());
  await waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  expect(probe.mock.calls[1]).toEqual(["local", { vendors: ["claude"], force: false }]);
});

it("keeps the shared Test control disabled while setup's automatic probe is running", async () => {
  let finish!: () => void;
  const probe = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue({});
  setup("full", { configure: (store, controller) => {
    store.getState().setQuickSetup({ version: 1, state: "pending", lastPage: "agent", vendor: "codex" });
    controller.probeMachineProviders = probe;
    vi.mocked(controller.readMachineProviders).mockImplementation(async () => ({ models: [], harvest: undefined, modelVersions: undefined, providerVersions: undefined, modelDefaults: undefined, providers: [{ vendor: "codex", mode: "cli", profiles: [], executable: { path: "/codex", version: "0.147.0", state: "ready" }, reference: { entries: [{ key: "provider", value: "OpenAI" }] }, probe: { state: "unprobed", route: "cli" } }] }));
  } });
  const testButton = await screen.findByRole("button", { name: "Test" });
  expect(testButton.hasAttribute("disabled")).toBe(true);
  fireEvent.click(testButton);
  expect(probe).toHaveBeenCalledOnce();
  await act(async () => finish());
  await waitFor(() => expect(testButton.hasAttribute("disabled")).toBe(false));
});
