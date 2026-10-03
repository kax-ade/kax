import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineProvider, NodeRuntimeResolutionMsg, Vendor } from "@cadre/protocol";
import { LocalDaemonContext } from "../../daemon/context.js";
import { INERT_LOCAL_DAEMON, type LocalDaemonControls } from "../../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../../platform/localDaemon.js";
import { PlatformProvider } from "../../platform/context.js";
import { emptyCredentialStore } from "../../store/credentials.js";
import { createLocalConfigStore } from "../../store/configStore.js";
import type { Platform } from "../../platform/types.js";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineNodeSnapshot, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore, LOCAL_CONTEXT_ID } from "../../store/store.js";
import { getWorkspaceRoute, resetWorkspacePage } from "./route.js";
import { LocalHomePage } from "./LocalHomePage.js";

beforeEach(() => {
  resetWorkspacePage();
  localStorage.clear();
});

const opened: string[] = [];

/** Tauri, because this page only ever renders in a local context on a box with an engine. */
function desktopPlatform(): Platform {
  return {
    kind: "tauri",
    hasLocalDaemon: true,
    localDaemon: null,
    credentials: emptyCredentialStore,
    config: createLocalConfigStore(),
    async getAppVersion() { return "test"; },
    themeReader() { return null; },
    async exportTheme() {},
    async openExternal(url: string) { opened.push(url); },
  };
}

function daemonAt(state: DaemonStatus["state"] | null, over: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return {
    ...INERT_LOCAL_DAEMON,
    available: true,
    status: state === null ? null : { state, url: "ws://127.0.0.1:7878", ...(state === "stopped" ? { canStart: true } : {}) },
    ...over,
  };
}

function signedIn(vendor: Vendor): MachineProvider {
  return {
    vendor,
    mode: "cli",
    profiles: [],
    reference: { entries: [{ key: "account.email", value: "dev@example.test" }] },
  } as unknown as MachineProvider;
}

function signedOut(vendor: Vendor): MachineProvider {
  return { vendor, mode: "cli", profiles: [], reference: { entries: [] } } as unknown as MachineProvider;
}

/** Signed in, and a real turn against it failed — the state the probe exists to expose. */
function broken(vendor: Vendor, error: string): MachineProvider {
  return { ...signedIn(vendor), probe: { state: "fail", route: "cli", error } } as MachineProvider;
}

const NODE_OK: NodeRuntimeResolutionMsg = {
  node: { path: "/usr/local/bin/node", version: "22.12.0", source: "system" },
  configured: null,
  system: { path: "/usr/local/bin/node", version: "22.12.0", source: "system" },
  systemError: null,
  managed: null,
  managedVersion: "22.12.0",
  minimumMajor: 22,
};

const NODE_NONE: NodeRuntimeResolutionMsg = {
  ...NODE_OK,
  node: null,
  system: null,
  systemError: "node was not found on PATH",
};

function nodeSnapshot(resolution: NodeRuntimeResolutionMsg, installing = false): MachineNodeSnapshot {
  return { resolution, version: "v1", installing };
}

function snapshot(providers: MachineProvider[]): MachineProvidersSnapshot {
  return {
    providers,
    models: [],
    harvest: undefined,
    modelVersions: undefined,
    providerVersions: undefined,
    modelDefaults: undefined,
  };
}

/**
 * A store shaped like a connected local workspace: one roster machine, and whatever folders the
 * case wants.
 */
function localStore(options: {
  capabilities?: Vendor[];
  unavailable?: { vendor: Vendor; reason: string }[];
  projects?: number;
  /**
   * The engine step reads the **connection** rather than the local process probe — see
   * `SetupInput.connected`. Connected by default, which is what every case about a later step wants.
   */
  connected?: boolean;
} = {}) {
  const store = createSessionStore();
  store.getState().setConnection(options.connected === false ? "error" : "connected");
  store.getState().setMachines(
    [
      {
        machineId: "local",
        name: "This machine",
        online: true,
        capabilities: options.capabilities ?? [],
        lastSeenAt: "2026-09-06T09:00:00.000Z",
        ...(options.unavailable === undefined ? {} : { unavailable: options.unavailable }),
      },
    ] as never,
    LOCAL_CONTEXT_ID,
  );
  const count = options.projects ?? 0;
  if (count > 0) {
    store.getState().applyEvent({
      type: "project.list.result",
      projects: Array.from({ length: count }, (_, index) => ({
        projectId: `p-${index}`,
        machineId: "local",
        name: `project ${index}`,
        path: `C:/work/p${index}`,
        vcs: "git",
        createdAt: "2026-09-06T09:00:00.000Z",
      })),
    } as never);
  }
  return store;
}

function mount(options: {
  daemon?: LocalDaemonControls;
  store?: ReturnType<typeof localStore>;
  providers?: MachineProvider[];
  readProviders?: () => Promise<MachineProvidersSnapshot>;
  /** More of the controller, for the cases that press something beyond the provider reads. */
  controller?: Partial<Controller>;
} = {}) {
  const readMachineProviders = vi.fn(options.readProviders ?? (async () => snapshot(options.providers ?? [])));
  /*
    The page asks for a verdict on mount, so every case needs one — and answering with the same
    snapshot keeps the ask invisible to the cases that are about something else.

    Typed with the real parameters rather than as a bare thunk, because two cases assert on the
    *second* argument: `force` is the whole difference between Retry and a page render, and a stub
    declaring no parameters makes `mock.calls[0][1]` a type error rather than an assertion.
  */
  const probeMachineProviders = vi.fn(
    async (_machineId: string, _options?: { vendors?: readonly Vendor[]; force?: boolean }) =>
      snapshot(options.providers ?? []),
  );
  /*
    A located Node by default, so every case about another step sees the Node step done — the same
    reason the provider reads above answer with the case's own snapshot. The Node cases override it.
  */
  const readMachineNode = vi.fn(async (_machineId: string) => nodeSnapshot(NODE_OK));
  const controller = { readMachineProviders, probeMachineProviders, readMachineNode, ...options.controller } as unknown as Controller;
  render(
    <PlatformProvider value={desktopPlatform()}>
      <AppProvider value={{ store: options.store ?? localStore(), controller }}>
        <LocalDaemonContext.Provider value={options.daemon ?? daemonAt("running")}>
          <LocalHomePage onOpenSettings={vi.fn()} />
        </LocalDaemonContext.Provider>
      </AppProvider>
    </PlatformProvider>,
  );
  return { readMachineProviders, probeMachineProviders };
}

/** Which step the page is offering, read the way a screen reader would. */
function offered(): string | null {
  return document.querySelector('[aria-current="step"]')?.getAttribute("data-step") ?? null;
}

/** Every enabled button inside the checklist, which is what the one-action rule is about. */
function stepButtons(): string[] {
  return [...document.querySelectorAll("li[data-step] button")]
    .filter((node) => !(node as HTMLButtonElement).disabled)
    .map((node) => node.textContent ?? "");
}

describe("LocalHomePage", () => {
  it("offers the engine and nothing else while it is down", async () => {
    const start = vi.fn();
    mount({ daemon: daemonAt("stopped", { start }), store: localStore({ projects: 2, connected: false }) });

    await waitFor(() => expect(offered()).toBe("engine"));
    expect(stepButtons()).toEqual(["Start the engine"]);

    await userEvent.setup().click(screen.getByLabelText("start the engine on this machine"));
    expect(start).toHaveBeenCalledTimes(1);
  });

  /*
    The Node step. Node is required now — the Claude driver runs the Agent SDK in a Node host and
    refuses a spawn without one — and CADRE ships none, so a machine with no acceptable Node is offered
    exactly one thing: the download. A signed-in Claude behind it waits.
  */
  it("offers a Node download, and only that, when no Node runs", async () => {
    const installMachineNode = vi.fn(async () => nodeSnapshot(NODE_OK));
    /*
      Claude installed and signed **out**, so the agent step is outstanding too — and must wait. (A
      signed-in one would read `done`: a satisfied step stays done behind an outstanding one, the rule
      the folder case pins.) The sign-in command is not offered until Node is settled.
    */
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [signedOut("claude")],
      controller: { readMachineNode: vi.fn(async () => nodeSnapshot(NODE_NONE)), installMachineNode },
    });

    await waitFor(() => expect(offered()).toBe("node"));
    // The daemon's own sentence about what it found, not a paraphrase.
    expect(screen.getByText("node was not found on PATH")).toBeDefined();
    expect(stepButtons()).toEqual(["Download Node.js 22.12.0"]);
    expect(document.querySelector('li[data-step="agent"]')?.getAttribute("data-state")).toBe("waiting");
    // The one-action rule covers the whole page, not just the checklist: the "no agent" banner states
    // its fact, but its Configure would be a second primary control beside the download.
    const enabled = [...document.querySelectorAll("button")]
      .filter((node) => !(node as HTMLButtonElement).disabled)
      .map((node) => node.textContent ?? "");
    expect(enabled).not.toContain("Configure");

    await userEvent.setup().click(screen.getByLabelText("download Node.js for CADRE on this machine"));
    expect(installMachineNode).toHaveBeenCalledWith("local");
    // The download's answer settles the step, and the agent step is the one offered next.
    await waitFor(() => expect(offered()).toBe("agent"));
  });

  it("names the daemon's failure and offers the settings route only after a download fails", async () => {
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [signedIn("claude")],
      controller: {
        readMachineNode: vi.fn(async () => nodeSnapshot(NODE_NONE)),
        installMachineNode: vi.fn(async () => {
          throw new Error("download failed: connection refused");
        }),
      },
    });
    await waitFor(() => expect(offered()).toBe("node"));
    expect(screen.queryByText("Use my own Node.js instead")).toBeNull();

    await userEvent.setup().click(screen.getByLabelText("download Node.js for CADRE on this machine"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("download failed: connection refused"));

    // Pinned as what it is: Download stays as the retry, and the route is a quiet second control.
    expect(stepButtons()).toEqual(["Download Node.js 22.12.0", "Use my own Node.js instead"]);

    await userEvent.setup().click(screen.getByText("Use my own Node.js instead"));
    expect(getWorkspaceRoute()).toMatchObject({ page: "machine", machineId: "local", section: "node" });
  });

  /*
    The review's P1: a read that fails on a healthy connection — a timeout, or a daemon older than
    `machine.node.read` — left the step on "Checking…" for ever with no control. It now says so and
    offers Retry, and the retry settles it.
  */
  it("says a failed Node read and lets the reader retry it", async () => {
    const readMachineNode = vi
      .fn<[string], Promise<MachineNodeSnapshot>>()
      .mockRejectedValueOnce(new Error("machine.node.read timeout"))
      .mockResolvedValue(nodeSnapshot(NODE_NONE));
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [signedOut("claude")],
      controller: { readMachineNode },
    });

    await waitFor(() => expect(screen.getByText("Could not check Node.js on this machine.")).toBeDefined());
    expect(stepButtons()).toEqual(["Retry"]);

    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(stepButtons()).toEqual(["Download Node.js 22.12.0"]));
    expect(readMachineNode).toHaveBeenCalledTimes(2);
  });

  /*
    A reconnect is a new answer. The page used to keep the last connection's resolution and mark the
    step done before the new daemon had said anything; here the second read never answers, so a
    `done` step could only have come from the old one.
  */
  it("does not carry a Node answer across a reconnect", async () => {
    const store = localStore({ capabilities: ["claude"], projects: 1 });
    const readMachineNode = vi
      .fn<[string], Promise<MachineNodeSnapshot>>()
      .mockResolvedValueOnce(nodeSnapshot(NODE_OK))
      .mockReturnValue(new Promise<MachineNodeSnapshot>(() => {}));
    mount({ store, providers: [signedIn("claude")], controller: { readMachineNode } });
    await waitFor(() => expect(screen.getByText("New chat")).toBeDefined());

    act(() => store.getState().setConnection("error"));
    act(() => store.getState().setConnection("connected"));

    await waitFor(() => expect(offered()).toBe("node"));
    expect(screen.getByText("Checking this machine for Node.js…")).toBeDefined();
  });

  /*
    Another window's download, followed to its end. The first read says one is running; nothing
    broadcasts a *failed* one, so the page re-reads until the daemon says it has stopped.
  */
  it("follows a download started elsewhere until it stops", async () => {
    const readMachineNode = vi
      .fn<[string], Promise<MachineNodeSnapshot>>()
      .mockResolvedValueOnce(nodeSnapshot(NODE_NONE, true))
      .mockResolvedValue(nodeSnapshot(NODE_NONE, false));
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [signedOut("claude")],
      controller: { readMachineNode },
    });

    await waitFor(() => expect(screen.getByText("Downloading Node.js…")).toBeDefined());
    expect(stepButtons()).toEqual([]);
    // That download failed over there: the button comes back rather than a spinner for ever.
    await waitFor(() => expect(stepButtons()).toEqual(["Download Node.js 22.12.0"]), { timeout: 6_000 });
  }, 10_000);

  /*
    A *broken* agent counts as done and stays done behind an outstanding Node step, so judging the
    banner's actions on the agent step alone put Configure and Test again beside the download.
  */
  it("keeps the banner's actions off while Node is outstanding, even for a broken agent", async () => {
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [broken("claude", "401 Unauthorized")],
      controller: { readMachineNode: vi.fn(async () => nodeSnapshot(NODE_NONE)) },
    });
    await waitFor(() => expect(offered()).toBe("node"));
    await waitFor(() => expect(screen.getByTestId("agent-warning")).toBeDefined());
    const enabled = [...document.querySelectorAll("button")]
      .filter((node) => !(node as HTMLButtonElement).disabled)
      .map((node) => node.textContent ?? "");
    expect(enabled).not.toContain("Configure");
    expect(enabled).not.toContain("Test again");
    expect(enabled).toContain("Download Node.js 22.12.0");
  });

  it("lists Node.js among the machine's settings in the hub", async () => {
    mount({ store: localStore({ capabilities: ["claude"], projects: 1 }), providers: [signedIn("claude")] });
    await waitFor(() => expect(screen.getByText("New chat")).toBeDefined());
    await userEvent.setup().click(screen.getByRole("button", { name: "Node.js" }));
    expect(getWorkspaceRoute()).toMatchObject({ page: "machine", section: "node" });
  });

  it("says the engine is starting, and offers nothing while it is", async () => {
    mount({ daemon: daemonAt("stopped", { busy: "start" }), store: localStore({ connected: false }) });
    await waitFor(() => expect(screen.getByText("Starting…")).toBeDefined());
    // A Start button during a start would be a second attempt at the thing already happening.
    expect(stepButtons()).toEqual([]);
  });

  it("offers an install for an agent the machine cannot launch, and names the daemon's reason", async () => {
    mount({
      store: localStore({ unavailable: [{ vendor: "claude", reason: "claude: not found on PATH" }] }),
    });

    await waitFor(() => expect(offered()).toBe("agent"));
    expect(screen.getByText(/claude: not found on PATH/)).toBeDefined();

    opened.length = 0;
    await userEvent.setup().click(screen.getByLabelText("open the Claude install instructions"));
    await waitFor(() => expect(opened).toEqual(["https://docs.claude.com/en/docs/claude-code/setup"]));
  });

  it("hands over the sign-in command for an agent that is installed but signed out", async () => {
    /*
      The two failures this page exists to tell apart. An installed-but-signed-out vendor gets the
      command rather than an install page — sending somebody to reinstall a CLI they already have is
      the wrong instruction, and it is the one a page that could not tell them apart would give.
    */
    mount({ store: localStore({ capabilities: ["claude"] }), providers: [signedOut("claude")] });

    await waitFor(() => expect(screen.getByText("claude auth login")).toBeDefined());
    expect(screen.queryByLabelText("open the Claude install instructions")).toBeNull();
    expect(offered()).toBe("agent");
  });

  it("offers a folder once an agent is ready", async () => {
    mount({ store: localStore({ capabilities: ["claude"] }), providers: [signedIn("claude")] });

    await waitFor(() => expect(offered()).toBe("folder"));
    expect(stepButtons()).toEqual(["Choose a folder"]);
    // Nothing to import, so no import section -- and the lead does not promise one.
    expect(screen.getByText("Four things, in order, for new chats.")).toBeDefined();
    expect(screen.queryByText(/Importing sessions below/)).toBeNull();
  });

  /**
   * #944: a local workspace no longer makes a project of every folder a session ran in, so a machine
   * with sessions is offered those folders in one press -- beside "Choose a folder", because both
   * finish the same step.
   */
  it("offers importing the local sessions' folders beside the checklist, and imports each once", async () => {
    const store = localStore({ capabilities: ["claude"] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        { sessionId: "a", machineId: "local", vendor: "claude", cwd: "C:/work/api", repoRoot: "C:/work/api", name: "", status: "running", startedAt: "2026-09-25T09:00:00.000Z", lastSeq: -1, state: "dead" },
        { sessionId: "b", machineId: "local", vendor: "codex", cwd: "C:/work/api-wt", repoRoot: "C:/work/api", name: "", status: "running", startedAt: "2026-09-25T09:00:00.000Z", lastSeq: -1, state: "dead" },
        { sessionId: "c", machineId: "local", vendor: "claude", cwd: "C:/scratch/notes", name: "", status: "running", startedAt: "2026-09-25T09:00:00.000Z", lastSeq: -1, state: "dead" },
      ],
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const addDaemonProject = vi.fn(async (machineId: string, path: string) => {
      await gate;
      const project = { projectId: `p-${path}`, machineId, name: path, path, vcs: "git", createdAt: "2026-09-25T09:00:00.000Z" };
      store.getState().applyEvent({ type: "project.lifecycle", change: "added", project } as never);
      return { projectId: project.projectId, path };
    });
    mount({ store, providers: [signedIn("claude")], controller: { addDaemonProject } });

    await waitFor(() => expect(offered()).toBe("folder"));
    // The checklist keeps its one live control; the import is beside it.
    expect(stepButtons()).toEqual(["Choose a folder"]);
    expect(screen.getByTestId("start-import-local-button").textContent).toBe("Import 2 folders");
    // Named by what it says: the count is part of the name a screen reader hears.
    expect(screen.getByRole("button", { name: "Import 2 folders" })).toBe(screen.getByTestId("start-import-local-button"));
    expect(screen.getByText(/If this machine is shared with a workspace/)).toBeDefined();
    // The import section is on the page, so the lead says it does not wait for the steps.
    expect(screen.getByText(/Importing sessions below does not have to wait/)).toBeDefined();

    // One status region, mounted and silent before the click and outside the section the import
    // swaps: the project it creates turns the checklist into the hub. The same node says
    // "Importing…" while the disabled button cannot, and then the result.
    const regions = () => screen.getAllByRole("status").filter((node) => node.textContent === "" || /Import|Added/.test(node.textContent ?? ""));
    const [region] = regions();
    expect(region!.textContent).toBe("");
    expect(screen.getByTestId("start-import-local").contains(region!)).toBe(false);
    await userEvent.setup().click(screen.getByTestId("start-import-local-button"));
    await waitFor(() => expect(region.textContent).toBe("Importing…"));
    release();
    await waitFor(() => expect(addDaemonProject).toHaveBeenCalledTimes(2));
    // The worktree's session is in its repository's folder, so the repository is imported once.
    expect(addDaemonProject.mock.calls.map(([, path]) => path)).toEqual(["C:/work/api", "C:/scratch/notes"]);
    // Both are projects now, so the step is done, and the hub has nothing left to import.
    await waitFor(() => expect(screen.getByText("No local sessions outside a project.")).toBeDefined());
    // The page is the hub now, and the region that said "Importing…" is the one that says the result.
    await waitFor(() => expect(region!.textContent).toBe("Added 2 projects."));
    expect(region!.isConnected).toBe(true);
    // The visible result beside the button is text, not a second announcement.
    expect(screen.getAllByText("Added 2 projects.").filter((node) => node.getAttribute("role") === "status")).toEqual([region]);
  });

  it("offers the import while an agent is still outstanding, and not while the engine is down", async () => {
    const sessions = [
      { sessionId: "a", machineId: "local", vendor: "claude", cwd: "C:/work/api", name: "", status: "running", startedAt: "2026-09-25T09:00:00.000Z", lastSeq: -1, state: "dead" },
    ] as never;
    const store = localStore({ capabilities: ["claude"] });
    store.getState().applyEvent({ type: "session.list.result", sessions });
    mount({ store, providers: [signedOut("claude")] });
    await waitFor(() => expect(offered()).toBe("agent"));
    expect(screen.getByTestId("start-import-local-button").textContent).toBe("Import 1 folder");
    cleanup();

    const down = localStore({ connected: false });
    down.getState().applyEvent({ type: "session.list.result", sessions });
    mount({ daemon: daemonAt("stopped"), store: down });
    await waitFor(() => expect(offered()).toBe("engine"));
    expect(screen.queryByTestId("start-import-local-button")).toBeNull();
  });

  it("offers one agent even when two are in trouble", async () => {
    /*
      The defect the first screenshot of this page showed: Claude signed out beside an absent Codex
      rendered "Copy" *and* "Install Codex". Both vendors are still reported - hiding Codex would
      leave a reader wondering whether CADRE had noticed - but only one carries a control.
    */
    mount({
      store: localStore({
        capabilities: ["claude"],
        unavailable: [{ vendor: "codex", reason: "codex: not found on PATH" }],
      }),
      providers: [signedOut("claude")],
    });

    await waitFor(() => expect(offered()).toBe("agent"));
    expect(stepButtons()).toEqual(["Copy"]);
    expect(screen.getByText(/codex: not found on PATH/)).toBeDefined();
    expect(screen.queryByLabelText("open the Codex install instructions")).toBeNull();
  });

  it("keeps exactly one control live whatever is outstanding", async () => {
    // The rule the whole page exists for, asserted on the DOM rather than on `setupSteps` — a
    // correct step list rendered with two live buttons would still lose the reader.
    mount({
      store: localStore({ capabilities: ["claude"], projects: 2 }),
      providers: [signedOut("claude")],
    });

    await waitFor(() => expect(offered()).toBe("agent"));
    // The folder step is `done` here and must offer nothing, and the agent rows for the vendors that
    // are not this machine's problem must offer nothing either.
    expect(stepButtons()).toEqual(["Copy"]);
  });

  it("becomes the hub once everything is set up", async () => {
    mount({
      store: localStore({ capabilities: ["claude"], projects: 2 }),
      providers: [signedIn("claude")],
    });

    await waitFor(() => expect(screen.getByLabelText("start a new chat on this machine")).toBeDefined());
    // No checklist left: a set-up machine is not shown three ticks for ever.
    expect(document.querySelectorAll("li[data-step]")).toHaveLength(0);
    expect(screen.getByText(/Claude ready · 2 folders/)).toBeDefined();
  });

  it("offers creating a project and importing local sessions from the hub (#944)", async () => {
    mount({
      store: localStore({ capabilities: ["claude"], projects: 2 }),
      providers: [signedIn("claude")],
    });

    const projects = await screen.findByLabelText("Projects");
    expect(projects.textContent).toContain("Create project");
    expect(projects.textContent).toContain("Import all local sessions");
    // Nothing to import: said, rather than a button that would import nothing.
    expect(projects.textContent).toContain("No local sessions outside a project.");
    expect(screen.queryByTestId("start-import-local-button")).toBeNull();

    await userEvent.setup().click(screen.getByLabelText("create a project on this machine"));
    // The new-project panel the PROJECTS `+` opens, for this machine's workspace -- a page in the
    // editor area now, so the route is what changes, not a dialog over this page.
    expect(getWorkspaceRoute()).toMatchObject({ page: "newProject", target: { kind: "local" } });
  });

  it("routes into this machine's settings from the hub", async () => {
    // The reachability half of the reported defect: machine settings has to be gettable from a
    // machine with nothing running on it.
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [signedIn("claude")],
    });

    await waitFor(() => expect(screen.getByLabelText("settings for this machine")).toBeDefined());
    await userEvent.setup().click(screen.getByRole("button", { name: "Providers" }));

    expect(getWorkspaceRoute()).toMatchObject({ page: "machine", machineId: "local", section: "providers" });
  });

  /**
   * **The whole page, not just the checklist, keeps to one action.**
   *
   * The four machine-settings links used to render on both faces, on the argument that a link
   * navigates rather than changes anything. An independent review called that a violation and was
   * right: an engine-down page carried "Start the engine" plus five underlined links. It is also
   * wrong on its own terms — all four of those pages read the machine, so with no engine they open
   * onto nothing.
   *
   * The exception is App settings, which is where the daemon URL is and is therefore the one route
   * that is useful in exactly the state the others are not.
   */
  it("keeps the machine's settings links out of the setup faces, but not the way to the daemon URL", async () => {
    mount({ daemon: daemonAt("stopped"), store: localStore({ connected: false }) });

    await waitFor(() => expect(offered()).toBe("engine"));
    expect(screen.queryByLabelText("settings for this machine")).toBeNull();
    for (const name of ["General", "Providers", "Permissions", "View"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByRole("button", { name: "App settings" })).toBeDefined();
  });

  /**
   * Start is offered on exactly the states the daemon controls offer it on.
   *
   * A probe in flight, a refused start and a port held by a stranger all leave the engine step
   * outstanding, and a Start button on any of them would either race the probe that was about to
   * find a daemon or press something the daemon controls deliberately refuse. Raised by an
   * independent review.
   */
  it("withholds Start where the daemon controls would refuse it", async () => {
    for (const daemon of [
      daemonAt(null),
      daemonAt("failed"),
      { ...daemonAt("stopped"), status: { state: "stopped" as const, url: "ws://127.0.0.1:7878", canStart: false } },
    ]) {
      const view = render(
        <PlatformProvider value={desktopPlatform()}>
          <AppProvider
            value={{
              store: localStore({ connected: false }),
              controller: {
                readMachineProviders: vi.fn(async () => snapshot([])),
                probeMachineProviders: vi.fn(async () => snapshot([])),
                readMachineNode: vi.fn(async () => nodeSnapshot(NODE_OK)),
              } as unknown as Controller,
            }}
          >
            <LocalDaemonContext.Provider value={daemon}>
              <LocalHomePage />
            </LocalDaemonContext.Provider>
          </AppProvider>
        </PlatformProvider>,
      );
      await waitFor(() => expect(offered()).toBe("engine"));
      expect(stepButtons()).toEqual([]);
      view.unmount();
    }
  });

  /**
   * The offered step always has something under it, even when nothing is known.
   *
   * Engine up, roster not yet arrived: every agent is `unknown`, every `AgentRow` draws nothing, and
   * the page had a step marked current with a blank space beneath it. Raised by an independent
   * review; the honest answer is to say what is being waited for.
   */
  it("says what it is waiting for rather than showing an empty offered step", async () => {
    mount({ store: localStore() });
    await waitFor(() => expect(offered()).toBe("agent"));
    expect(screen.getByText("Asking this machine what it can run…")).toBeDefined();
  });

  it("asks again while an agent is outstanding, and stops once one is ready", async () => {
    vi.useFakeTimers();
    try {
      const { readMachineProviders } = mount({
        store: localStore({ capabilities: ["claude"] }),
        providers: [signedOut("claude")],
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readMachineProviders).toHaveBeenCalledTimes(1);

      /*
        The sign-in happens in a terminal this app cannot see and nothing on the wire announces it,
        so without this the reader who did exactly what they were told would be looking at a page
        insisting they had not.
      */
      await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
      expect(readMachineProviders.mock.calls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for configured agents before warning or recommending an install", async () => {
    let resolveRead!: (value: MachineProvidersSnapshot) => void;
    const pending = new Promise<MachineProvidersSnapshot>((resolve) => { resolveRead = resolve; });
    render(
      <PlatformProvider value={desktopPlatform()}>
        <AppProvider value={{
          store: localStore({
            capabilities: ["claude", "codex"],
            unavailable: [{ vendor: "gemini", reason: "Gemini CLI was not found on PATH" }],
            projects: 1,
          }),
          controller: {
            readMachineProviders: vi.fn(() => pending),
            probeMachineProviders: vi.fn(async () => snapshot([])),
            readMachineNode: vi.fn(async () => nodeSnapshot(NODE_OK)),
          } as unknown as Controller,
        }}>
          <LocalDaemonContext.Provider value={daemonAt("running")}>
            <LocalHomePage />
          </LocalDaemonContext.Provider>
        </AppProvider>
      </PlatformProvider>,
    );
    // Awaited: the agent step is behind the Node step now, which settles on its own async read.
    await waitFor(() => expect(screen.getByText("Asking this machine what it can run…")).toBeDefined());
    expect(screen.queryByTestId("agent-warning")).toBeNull();
    expect(screen.queryByLabelText("open the Gemini install instructions")).toBeNull();
    await act(async () => {
      resolveRead(snapshot([
        { ...signedIn("claude"), probe: { state: "pass", route: "cli" } } as MachineProvider,
        { ...signedOut("codex"), probe: { state: "pass", route: "cli" } } as MachineProvider,
      ]));
    });
    await waitFor(() => expect(screen.getByLabelText("start a new chat on this machine")).toBeDefined());
    expect(screen.queryByTestId("agent-warning")).toBeNull();
  });

  it("reports an initial provider read failure and lets the reader retry", async () => {
    const readProviders = vi.fn(async (): Promise<MachineProvidersSnapshot> => {
      throw new Error("provider read timed out");
    });
    mount({ store: localStore({ capabilities: ["codex"], projects: 1 }), readProviders });
    await screen.findByText("Could not check the agents on this machine.");
    expect(screen.queryByTestId("agent-warning")).toBeNull();
    let resolveRetry!: (value: MachineProvidersSnapshot) => void;
    readProviders.mockImplementation(() => new Promise((resolve) => { resolveRetry = resolve; }));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("Asking this machine what it can run…")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => resolveRetry(snapshot([
      { ...signedOut("codex"), probe: { state: "pass", route: "cli" } } as MachineProvider,
    ])));
    await screen.findByLabelText("start a new chat on this machine");
    expect(screen.queryByText("Could not check the agents on this machine.")).toBeNull();
  });

  it("keeps the initial read error visible during background polling", async () => {
    vi.useFakeTimers();
    try {
      const readProviders = vi.fn(async (): Promise<MachineProvidersSnapshot> => {
        throw new Error("provider read timed out");
      });
      mount({ store: localStore({ capabilities: ["codex"] }), readProviders });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole("alert").textContent).toBe("Could not check the agents on this machine.");
      readProviders.mockImplementation(() => new Promise(() => {}));
      await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
      expect(screen.getByRole("alert").textContent).toBe("Could not check the agents on this machine.");
      expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * A read slower than the interval must still land.
   *
   * Every tick used to bump the generation guard, so a read taking longer than five seconds was
   * superseded by the tick that followed it and its answer thrown away — for ever, against a
   * consistently slow daemon, while a new request piled up every five seconds. Raised by an
   * independent review; the fix is an in-flight latch, and this is what would have caught it.
   */
  it("does not stack or starve reads that outlive the poll interval", async () => {
    vi.useFakeTimers();
    try {
      let resolveRead: ((value: MachineProvidersSnapshot) => void) | undefined;
      const readMachineProviders = vi.fn(
        () => new Promise<MachineProvidersSnapshot>((resolve) => { resolveRead = resolve; }),
      );
      render(
        <PlatformProvider value={desktopPlatform()}>
          <AppProvider
            value={{
              store: localStore({ capabilities: ["claude"] }),
              controller: {
                readMachineProviders,
                // Answers with the same never-settling promise shape is unnecessary here: this case is
                // about the *read* latch, and a probe that resolves immediately leaves it alone.
                probeMachineProviders: vi.fn(async () => snapshot([])),
                readMachineNode: vi.fn(async () => nodeSnapshot(NODE_OK)),
              } as unknown as Controller,
            }}
          >
            <LocalDaemonContext.Provider value={daemonAt("running")}>
              <LocalHomePage />
            </LocalDaemonContext.Provider>
          </AppProvider>
        </PlatformProvider>,
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readMachineProviders).toHaveBeenCalledTimes(1);

      // Four intervals go by with the first read still in the air. No second request is made.
      await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
      expect(readMachineProviders).toHaveBeenCalledTimes(1);

      // And when it finally answers, the answer is used rather than discarded as stale. Asserted
      // straight after the flush rather than through `waitFor`, which polls on real timers and would
      // simply hang while these are mocked.
      await act(async () => {
        resolveRead?.(snapshot([signedOut("claude")]));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("claude auth login")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks once and never again on a machine that is set up", async () => {
    vi.useFakeTimers();
    try {
      const { readMachineProviders } = mount({
        store: localStore({ capabilities: ["claude"], projects: 1 }),
        providers: [signedIn("claude")],
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(readMachineProviders).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the machine to prove an agent works, once, without forcing it", async () => {
    const { probeMachineProviders } = mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [broken("claude", "401 Unauthorized")],
    });
    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(1));
    // Unforced: an automatic ask must be answerable from the daemon's cache, or a page render would
    // bill somebody every time it opened.
    expect(probeMachineProviders.mock.calls[0]?.[1]).toBeUndefined();
  });

  /**
   * The warning's three properties, in the order they matter: it says which vendor and why in the
   * **vendor's own words**, it does not block anything, and closing it is "not now" rather than
   * "never".
   */
  it("warns about a vendor whose test failed, without blocking the machine", async () => {
    mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [broken("claude", "401 Unauthorized")],
    });

    await waitFor(() => expect(screen.getByTestId("agent-warning")).toBeDefined());
    expect(screen.getByText(/401 Unauthorized/)).toBeDefined();
    // Not a gate: the machine is set up by the checklist's reckoning, so the hub is what is on
    // screen — New chat and all.
    expect(screen.getByLabelText("start a new chat on this machine")).toBeDefined();

    await userEvent.setup().click(screen.getByLabelText("hide this warning"));
    expect(screen.queryByTestId("agent-warning")).toBeNull();
  });

  /**
   * §D7, and the reason it is a test rather than a comment: a dismissal that persisted would be
   * dismissed once in the first ten seconds and the machine would never mention it again.
   */
  it("brings the warning back on the next mount", async () => {
    const options = {
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [broken("claude", "401 Unauthorized")],
    };
    mount(options);
    await waitFor(() => expect(screen.getByTestId("agent-warning")).toBeDefined());
    await userEvent.setup().click(screen.getByLabelText("hide this warning"));
    expect(screen.queryByTestId("agent-warning")).toBeNull();

    cleanup();
    mount({ ...options, store: localStore({ capabilities: ["claude"], projects: 1 }) });
    await waitFor(() => expect(screen.getByTestId("agent-warning")).toBeDefined());
  });

  /**
   * The banner says the thing, and the checklist keeps the button.
   *
   * Caught in this banner's first screenshot: over a machine with nothing signed in, `Configure` sat
   * four lines above the agent step's own `Copy` — two primary buttons for one problem, which is the
   * fork in the road the whole page is arranged to remove.
   */
  it("warns when nothing is configured at all, and leaves the action to the step", async () => {
    mount({
      store: localStore({ capabilities: ["claude"] }),
      providers: [signedOut("claude")],
    });
    await waitFor(() => expect(screen.getByTestId("agent-warning")).toBeDefined());
    expect(screen.getByText("No agent is set up on this machine")).toBeDefined();
    // The step below is offering the sign-in command, so the banner offers nothing.
    expect(offered()).toBe("agent");
    expect(screen.getByText("claude auth login")).toBeDefined();
    expect(screen.queryByText("Configure")).toBeNull();
    expect(screen.queryByText("Test again")).toBeNull();
  });

  it("says nothing about agents while the engine is down", async () => {
    // Every vendor is `unknown` with no daemon to ask, and "no agent is set up" built out of that
    // silence would be an accusation rather than a report.
    mount({ daemon: daemonAt("stopped"), store: localStore({ connected: false }) });
    await waitFor(() => expect(offered()).toBe("engine"));
    expect(screen.queryByTestId("agent-warning")).toBeNull();
  });

  it("re-tests with force when the reader presses the warning's button", async () => {
    const { probeMachineProviders } = mount({
      store: localStore({ capabilities: ["claude"], projects: 1 }),
      providers: [broken("claude", "401 Unauthorized")],
    });
    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(1));

    await userEvent.setup().click(screen.getByText("Test again"));
    // `force`, because an unforced retry would be answered from the very cache entry the reader is
    // disputing — the same failure reported again without anything having been re-tested.
    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(2));
    expect(probeMachineProviders.mock.calls[1]?.[1]).toEqual({ force: true });
  });
});
