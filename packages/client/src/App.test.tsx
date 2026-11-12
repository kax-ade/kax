import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * Which settings panels were ever *mounted*, in order - the evidence behind "with no frame of
 * another section" below.
 *
 * The two panels are wrapped rather than replaced, so every other test in this file (and the
 * dialog itself) still renders the real thing; all the wrapper adds is a mount effect. React
 * discards a render aborted by a render-phase update before it reaches the children, so a panel
 * that is corrected away never renders at all and a panel that was committed cannot be un-recorded.
 */
const sectionsMounted = vi.hoisted(() => [] as string[]);

vi.mock("./components/settings/AppearanceSettings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/settings/AppearanceSettings.js")>();
  const { createElement, useEffect } = await import("react");
  return {
    AppearanceSettings: () => {
      useEffect(() => { sectionsMounted.push("appearance"); }, []);
      return createElement(actual.AppearanceSettings);
    },
  };
});

vi.mock("./components/settings/EngineSettings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/settings/EngineSettings.js")>();
  const { createElement, useEffect } = await import("react");
  return {
    EngineSettings: () => {
      // Still filed under "connection": what this records is *which page mounted first*, and the
      // callers that ask for it still spell the request `connection` (design 2026-09-06 §3).
      useEffect(() => { sectionsMounted.push("connection"); }, []);
      return createElement(actual.EngineSettings);
    },
  };
});

import { App } from "./App.js";
import { openMachineSettings } from "./components/workspacePages/route.js";
import { resetMachineSettingsDialog } from "./components/machine/machineSettingsDialogStore.js";
import { AppProvider } from "./react/context.js";
import { LocalDaemonProvider } from "./daemon/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";
import type { DaemonStatus, LocalDaemon } from "./platform/localDaemon.js";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";

/** A daemon that found no Node anywhere: what a fake controller answers `machine.node.*` with. */
const NO_NODE: NodeRuntimeResolutionMsg = {
  node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    searchSessions: vi.fn(async () => ({ hits: [], coverage: [], done: true })),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    connectActive: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    refreshMachineAccess: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    branchSession: vi.fn(async () => "s-branched"),
    exportBranch: vi.fn(),
    rewindSession: vi.fn(),
    resumeSession: vi.fn(),
    renameSession: vi.fn(),
    setSessionDone: vi.fn(() => true),
    setLoopStatus: vi.fn(() => true),
    setGoal: vi.fn(() => true),
    setGoalStatus: vi.fn(() => true),
    setLoop: vi.fn(() => true),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    removeQueued: vi.fn(),
    clearQueued: vi.fn(),
    flushQueued: vi.fn(),
    steerQueued: vi.fn(),
    deferQueued: vi.fn(),
    interrupt: vi.fn(),
    refreshMcp: vi.fn(),
    contextControl: vi.fn(),
    stopSubagent: vi.fn(),
    backgroundSubagent: vi.fn(),
    restartAgent: vi.fn(),
    restartMachineCodexDaemon: vi.fn(async () => {}),
    planProviderCliUpdate: vi.fn(async () => { throw new Error("no CLI update in this test"); }),
    updateProviderCli: vi.fn(async () => { throw new Error("no CLI update in this test"); }),
    setModel: vi.fn(),
    setPermissionMode: vi.fn(),
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    resizePty: vi.fn(),
    enterPtyMode: vi.fn(),
    decide: vi.fn(),
    answerQuestion: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
    browseRoots: vi.fn(async () => ({ home: "", roots: [], separator: "/" })),
    openNative: vi.fn(async () => {}),
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    makeDir: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    readMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    readMachineName: vi.fn(async () => ({ name: null, hostname: "stub", version: "v0" })),
    inspectProject: vi.fn(),
    vetFolders: vi.fn(async () => []),
    checkMachineEnvironment: vi.fn(async () => []),
    fixMachineEnvironment: vi.fn(async () => { throw new Error("not in this test"); }),
    undoMachineEnvironment: vi.fn(async () => { throw new Error("not in this test"); }),
    writeMachineName: vi.fn(async () => ({ name: null, hostname: "stub", version: "v0" })),
    readMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    writeMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    installMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    readMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    writeMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    installMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    grantMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    readPromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" })),
    writePromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" })),
    enhancePrompt: vi.fn(async () => ({ type: "prompt.enhance.result" as const, machineId: "m", requestId: "r", outcome: "cancelled" as const })),
    renameMachine: vi.fn(async () => {}),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    writeMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    readMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    probeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    readMachinePlugins: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    listCommands: vi.fn(async () => []),
    setMachineSkillEnabled: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    installMachinePlugin: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    uninstallMachinePlugin: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    readPluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writePluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    writeMachineProviderExecutable: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    loadOlderHistory: vi.fn(async () => ({ fetched: 0, hasMore: false })),
    readTaskOutput: vi.fn(async () => ({ text: "", offset: 0, size: 0 })),
    readVcsSummary: vi.fn(async (sessionId: string) => ({ type: "vcs.summary.result" as const, requestId: "r", sessionId, notRepo: true })),
    readVcsDiff: vi.fn(async (sessionId: string, target: string) => ({ type: "vcs.diff.result" as const, requestId: "r", sessionId, target, files: [] })),
    readVcsStatus: vi.fn(async (_m: string, root: string) => ({ type: "vcs.status.result" as const, requestId: "r", root, kind: "none", available: false, files: [] })),
    readVcsRemote: vi.fn(async (sessionId: string) => ({ type: "vcs.remote.result" as const, requestId: "r", sessionId, unavailable: "gh is not installed" })),
    readSessionHistory: vi.fn(async () => ({ type: "session.history.result" as const, requestId: "r", machineId: "m", sessionId: "s", events: [], hasMore: false })),
    discoverProviderModels: vi.fn(async () => ({
      vendor: "claude" as const,
      profileId: "p1",
      endpoint: "https://gw.example/v1/models",
      modelIds: [],
      reported: 0,
    })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    renameWorkspace: vi.fn(async () => {}),
    createWorkspaceInvite: vi.fn(async () => ({ code: "", workspaceId: "", role: "member" as const, expiresAt: "" })),
    listWorkspaceMembers: vi.fn(async () => []),
    ensureDirectory: vi.fn(async () => {}),
    addWorkspaceMember: vi.fn(async () => {}),
    setWorkspaceMemberRole: vi.fn(async () => {}),
    removeWorkspaceMember: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    renameOrgProject: vi.fn(async () => {}),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
    deleteOrgProject: vi.fn(async () => {}),
    removeDaemonProject: vi.fn(async () => {}),
  };
}

const DAEMON_URL = "ws://127.0.0.1:7878";

/** A local daemon that is simply not running - the state a first launch opens in. */
function stoppedDaemon(): LocalDaemon {
  const stopped: DaemonStatus = { state: "stopped", url: DAEMON_URL, canStart: true };
  return {
    paths: async () => ({ nativeCli: "C:/app/cadre.exe", stateDir: "C:/Users/dev/.cadre", isDev: false }),
    status: async () => stopped,
    start: async () => stopped,
    stop: async () => stopped,
    logs: async () => [],
    reveal: async () => {},
    // No host and no lock file in this fixture - see `loopbackToken` (#746).
    loopbackToken: async () => null,
    mirror: async () => ({ enabled: true, explicit: false, file: "C:/Users/dev/.cadre/config.json" }),
    setMirror: async (enabled: boolean) => ({
      enabled,
      explicit: true,
      file: "C:/Users/dev/.cadre/config.json",
      changed: true,
    }),
    // Nothing in these cases enrols, and a fake that quietly succeeded would let one start doing so
    // without a test saying it did.
    machineAdd: async () => { throw new Error("machineAdd is not part of this fixture"); },
  };
}

/**
 * Nothing listening, and **the app cannot start one** — `canStart: false` with no diagnosis behind
 * it.
 *
 * The narrow remainder the Settings dialog still opens itself for (design 2026-09-06 D1). It used to
 * open for any daemonless launch, which is the ordinary cold boot; the app now starts a daemon there
 * instead, so a dialog would be a second helper arriving over a problem that is already solving
 * itself. What is left is the state where Settings really is the only move.
 */
function unstartableDaemon(): LocalDaemon {
  const stopped: DaemonStatus = { state: "stopped", url: DAEMON_URL, canStart: false };
  return { ...stoppedDaemon(), status: async () => stopped, start: async () => stopped };
}

describe("App mount", () => {
  /**
   * The shell's own chrome, and the two boxes the workbench parts attach into.
   *
   * The dock assertion is gone with the dock. Its replacement is deliberately a
   * *box* assertion rather than a content one: in jsdom there is no workbench -
   * `isWorkbenchStarted()` is false, so `WorkbenchPart` renders an empty wrapper
   * and never imports the service graph. Whether those boxes are non-zero and
   * actually filled is asserted in `e2e/workbench.spec.ts`, which is the only
   * place that can see pixels.
   */
  it("renders the shell with the machine switcher and both workbench part slots", () => {
    const { container } = render(
      <AppProvider value={{ store: createSessionStore(), controller: noopController() }}><App /></AppProvider>,
    );
    // The switcher, not a Connect button: the header that carried one was deleted, and connecting is
    // a section of `WorkspaceSettingsPage` now. This asserts the shell still has chrome of its own.
    // It is the *machine* switcher since 2026-09-12 - `ProjectSwitcher` stood here until the scope
    // chain was inverted - and an empty store is deliberate: the trigger exists before any roster
    // lands, saying so on its one line rather than being absent until there is something to name.
    expect(screen.getByLabelText("Switch machine")).toBeDefined();
    expect(container.querySelector("[data-workbench-part='sidebar']")).not.toBeNull();
    expect(container.querySelector("[data-workbench-part='editor']")).not.toBeNull();
  });

  /**
   * The switcher above the sidebar names the **machine**, and names it from live store data.
   *
   * It used to name the active session's *project*, and that is the 2026-09-12 inversion rather than
   * a rename: the machine is the axis a reader switches between, the project is the axis they
   * navigate by, so a project is a group heading in the chat list now and this one line says which
   * box those headings belong to. The project name is asserted **absent** for that reason - it is
   * the half of the exchange this case is the only witness to, and a switcher that quietly went back
   * to naming a project would otherwise still pass on the positive assertion alone.
   *
   * The headings themselves are unreadable from here and always were: `isWorkbenchStarted()` is
   * false in jsdom, so the sidebar part is an empty box and the groups belong to `e2e/`. What stays
   * assertable at this level is that the shell's own chrome sits above that part and reflects the
   * store rather than a placeholder.
   *
   * The tooltip still carries what the one line cannot, but that is now the **workspace** alone. The
   * path left the switcher with the project: it is on the project card, said once per project
   * instead of once per row.
   */
  it("names the machine in scope in the switcher above the sidebar", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
    ]);
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: { sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const },
    });
    store.getState().setActiveSession("s-1");
    render(<AppProvider value={{ store, controller: noopController() }}><App /></AppProvider>);
    const trigger = screen.getByLabelText("Switch machine");
    expect(trigger.textContent).toContain("Studio");
    expect(trigger.textContent).not.toContain("proj");
    // The workspace is the trigger's description (and its tooltip), not its visible text.
    expect(document.getElementById(trigger.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Local");
  });

  /**
   * The ordinary cold boot **no longer opens Settings** (design 2026-09-06 D1).
   *
   * It used to, and that was the right answer while pressing Start was the only way out of a
   * daemonless launch. The app now presses it itself, so a dialog here would arrive over a problem
   * that is already solving itself and be closed by a reader who never learned what it was for.
   *
   * The panel with its own Start button is what is on screen instead. (`autoStart` is off in this
   * fixture, as it is in every test: the point being fenced is that *Settings* stays shut, and a
   * fixture that started a daemon would take the panel away mid-assertion.)
   */
  it("does not open settings on a launch it can start a daemon for", async () => {
    const store = createSessionStore();
    store.getState().setConnection("error");
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={stoppedDaemon()}><App /></LocalDaemonProvider>
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByLabelText("daemon unavailable")).toBeDefined());
    expect(screen.getByLabelText("start daemon")).toBeDefined();
    expect(screen.queryByLabelText("close settings")).toBeNull();
  });

  /**
   * Nor after the start has worked.
   *
   * The first cut of the gate above only checked "can the app start one", which *defers* rather than
   * suppresses: the stopped probe no longer spends the once-per-session ref, so the moment a daemon
   * came up - where nothing can be started, because one is already running - the dialog opened over
   * a healthy engine whose socket had not reconnected yet. Caught by an e2e; fenced here, where it
   * is cheap.
   */
  it("does not open settings for a daemon that is running", async () => {
    const store = createSessionStore();
    store.getState().setConnection("error");
    const running: DaemonStatus = {
      state: "running",
      url: DAEMON_URL,
      canStop: true,
      info: {
        pid: 4242,
        port: 7878,
        stateDir: "C:/Users/dev/.cadre",
        logFile: "C:/Users/dev/.cadre/logs/daemon.log",
        startedBy: "app",
        cadreVersion: "0.1.0",
        protocolVersion: "0.1.0",
        nodeVersion: "none",
        capabilities: [],
      },
    };
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={{ ...stoppedDaemon(), status: async () => running }}>
          <App />
        </LocalDaemonProvider>
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByLabelText("daemon unavailable")).toBeDefined());
    expect(screen.queryByLabelText("close settings")).toBeNull();
  });

  /**
   * A launch with nothing listening **that the app cannot start** lands in Settings, where the
   * daemon URL is - not on a `cadre up` a user has to leave the app to run.
   *
   * The second half is the once-per-session guard, and the flip is what tests it: the effect's
   * dependency is a boolean, so re-probing the same stopped daemon re-renders without re-running
   * it. Only the condition going away and coming back - a daemon that connects, then dies - can
   * reopen the dialog, and that is exactly the sequence a user who closed it must not meet.
   */
  it("opens settings once on a launch it cannot fix, and not again after it is closed", async () => {
    const store = createSessionStore();
    store.getState().setQuickSetup({ version: 1, state: "legacy" });
    store.getState().setConnection("error");
    store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "" }], "local");
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={unstartableDaemon()}><App /></LocalDaemonProvider>
      </AppProvider>,
    );

    // Opened by the app in the local machine settings dialog, on the Daemon section.
    const close = await screen.findByLabelText("close settings");
    expect(screen.getByRole("button", { name: "Daemon" })).toBeDefined();
    fireEvent.click(close);
    expect(screen.queryByLabelText("close settings")).toBeNull();

    // Two commits, not one batch: React would coalesce them into a single render in which the
    // condition never changed, and the effect would not re-run at all - so a batched flip proves
    // nothing about the ref.
    await act(async () => { store.getState().setConnection("connected"); });
    await act(async () => { store.getState().setConnection("error"); });
    await waitFor(() => expect(screen.getByLabelText("daemon unavailable")).toBeDefined());
    expect(screen.queryByLabelText("close settings")).toBeNull();
    // And the way back is the user's: the panel keeps a route into the same dialog.
    expect(screen.getByLabelText("open daemon settings")).toBeDefined();
  });

  /**
   * The dialog the app opens for itself arrives **on Connection**, with no frame of anything else.
   *
   * `SettingsModal` stays mounted while it is closed, so the section a caller asks for reaches it as
   * a prop change; corrected in an effect, that committed Appearance first and swapped a beat later.
   * A flash nobody complained about - and a CI failure that looked like a mystery. The test above
   * awaits the close button and then reads the daemon block synchronously, and between those two
   * DOM states sat the Appearance commit: `findBy*` resolves on a MutationObserver callback, so
   * which of the two it lands on is decided by one more turn of the host's event loop. It landed on
   * the wrong one once, on a self-hosted runner (CI run 32226315816), and never here.
   *
   * So the guarantee is asserted where the ambiguity was, and asserted on the panels' **own mount
   * effects** rather than on the DOM. A mount effect runs once, after the commit that mounted it,
   * and nothing later can take it back - whereas any reading of the document is a reading of
   * whatever the document holds *now*, which is the settled state that was never in doubt. A test
   * for a scheduling bug may not itself depend on the schedule.
   */
  it("opens settings straight on Connection, with no frame of another section", async () => {
    const store = createSessionStore();
    store.getState().setQuickSetup({ version: 1, state: "legacy" });
    store.getState().setConnection("error");
    store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "" }], "local");
    sectionsMounted.length = 0;

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={unstartableDaemon()}><App /></LocalDaemonProvider>
      </AppProvider>,
    );
    await screen.findByRole("button", { name: "Daemon" });

    // SettingsModal remains mounted behind the machine dialog, so its connection panel still
    // records a mount even though it never becomes the visible frame.
    expect(sectionsMounted).toEqual(["connection"]);
  });

  /**
   * The one state the dialog must not cover: a probe that came back with a diagnosis. The panel is
   * then reporting the engine's own reason, its log tail and (for `port-in-use`) a Change-port
   * button, and Settings would repeat none of it while hiding all of it.
   */
  it("stays out of the way when the probe came back with a diagnosis", async () => {
    const store = createSessionStore();
    store.getState().setConnection("error");
    const failing: LocalDaemon = {
      ...stoppedDaemon(),
      status: async () => {
        throw new Error(JSON.stringify({
          error: { kind: "port-in-use", message: "Port 7878 is in use by pid 4216 (node.exe), which is not a CADRE daemon." },
        }));
      },
    };
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={failing}><App /></LocalDaemonProvider>
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByLabelText("daemon failure")).toBeDefined());
    expect(screen.queryByLabelText("close settings")).toBeNull();
    // The panel's own diagnosis is what is on screen, and the port change is still reachable.
    expect(screen.getByText(/in use by pid 4216/)).toBeDefined();
    expect(screen.getByLabelText("change daemon port")).toBeDefined();
  });
});

/**
 * **One dialog at a time** (owner, 2026-10-20): App settings and Machine settings, and every door
 * to each, are never drawn together.
 */
describe("the two settings dialogs", () => {
  function mountApp(store = createSessionStore()) {
    store.getState().setConnection("connected");
    store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-10-08" }], "local");
    store.getState().setQuickSetup({ version: 1, state: "completed" });
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={unstartableDaemon()}><App /></LocalDaemonProvider>
      </AppProvider>,
    );
    return store;
  }

  it("opening Machine settings closes App settings", async () => {
    resetMachineSettingsDialog();
    mountApp();
    fireEvent.click(screen.getByLabelText("open settings"));
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeDefined();
    act(() => openMachineSettings({ machineId: "local", machineName: "This machine", section: "general" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Machine settings — This machine" })).toBeDefined();
  });

  it("opening App settings closes Machine settings", async () => {
    resetMachineSettingsDialog();
    mountApp();
    act(() => openMachineSettings({ machineId: "local", machineName: "This machine", section: "general" }));
    expect(await screen.findByRole("dialog", { name: "Machine settings — This machine" })).toBeDefined();
    fireEvent.click(screen.getByLabelText("open settings"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Machine settings — This machine" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeDefined();
  });

  /** A machine's settings do not outlive the workspace they were opened in. */
  it("closes Machine settings when the active workspace changes", async () => {
    resetMachineSettingsDialog();
    const store = mountApp();
    act(() => openMachineSettings({ machineId: "local", machineName: "This machine", section: "general" }));
    expect(await screen.findByRole("dialog", { name: "Machine settings — This machine" })).toBeDefined();
    act(() => store.getState().setActiveScope({ contextId: "relay-1" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Machine settings — This machine" })).toBeNull());
  });
});
