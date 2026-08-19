import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { LocalDaemonProvider } from "./daemon/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";
import type { DaemonStatus, LocalDaemon } from "./platform/localDaemon.js";

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    connectActive: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    renameSession: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    resizePty: vi.fn(),
    openShell: vi.fn(),
    listShells: vi.fn(),
    shellAttach: vi.fn(() => () => {}),
    shellResync: vi.fn(),
    sendShellInput: vi.fn(),
    resizeShell: vi.fn(),
    claimShell: vi.fn(),
    closeShell: vi.fn(),
    enterPtyMode: vi.fn(),
    decide: vi.fn(),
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
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    makeDir: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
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
    mirror: async () => ({ enabled: true, explicit: false, file: "C:/Users/dev/.cadre/config.json" }),
    setMirror: async (enabled: boolean) => ({
      enabled,
      explicit: true,
      file: "C:/Users/dev/.cadre/config.json",
      changed: true,
    }),
  };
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
  it("renders the shell with the connection bar and both workbench part slots", () => {
    const { container } = render(
      <AppProvider value={{ store: createSessionStore(), controller: noopController() }}><App /></AppProvider>,
    );
    expect(screen.getByText("Connect")).toBeDefined();
    expect(container.querySelector("[data-workbench-part='sidebar']")).not.toBeNull();
    expect(container.querySelector("[data-workbench-part='editor']")).not.toBeNull();
  });

  it("shows the active session's project in the switcher above the sidebar", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "m-1", change: "created",
      summary: { sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const },
    });
    store.getState().setActiveSession("m-1");
    render(<AppProvider value={{ store, controller: noopController() }}><App /></AppProvider>);
    // The switcher stays ours and stays above the sidebar part - which is now the
    // only place a checkout path is shown at all.
    expect(screen.getAllByText("/proj").length).toBeGreaterThan(0);
  });

  /**
   * A launch with nothing listening lands in Settings, where the daemon is started - not on a
   * `cadre up` a user has to leave the app to run.
   *
   * The second half is the once-per-session guard, and the flip is what tests it: the effect's
   * dependency is a boolean, so re-probing the same stopped daemon re-renders without re-running
   * it. Only the condition going away and coming back - a daemon that connects, then dies - can
   * reopen the dialog, and that is exactly the sequence a user who closed it must not meet.
   */
  it("opens settings once on a launch with no daemon, and not again after it is closed", async () => {
    const store = createSessionStore();
    store.getState().setConnection("error");
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <LocalDaemonProvider daemon={stoppedDaemon()}><App /></LocalDaemonProvider>
      </AppProvider>,
    );

    // Opened by the app, on Connection: the section that carries the local daemon block.
    const close = await screen.findByLabelText("close settings");
    expect(screen.getByLabelText("local daemon")).toBeDefined();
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
