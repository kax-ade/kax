import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgProjectNode, OrgTree, ProjectInfo, SessionSummary, WorkspaceRole } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext } from "../store/context.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { ChatList } from "./ChatList.js";
import { MachineSwitcher } from "./MachineSwitcher.js";
import { runAddProjectAction } from "../workbench/projectsViewActions.js";
import { WorkspacePageHost } from "./workspacePages/WorkspacePageHost.js";
import { resetWorkspacePage } from "./workspacePages/route.js";

/**
 * **The PROJECTS header and its `+`: the sidebar's one place to add a project.**
 *
 * "Add project…" used to be an item in the machine switcher's menu, where nobody found it. It is the
 * `+` beside the section's title now, after the Codex app. It opens the **new-project panel** in the
 * editor area (it opened a dialog until the panels replaced them), so the frame here mounts
 * `WorkspacePageHost` beside the list, the way `AppShell` does. The target rules the menu item had are
 * re-pointed here rather than dropped; what the panel does with its folders is
 * `project/NewProjectPage.test.tsx`.
 *
 * Most cases render `ChatList` with its own heading, the frame where the button is a React child. The
 * workbench frame (`heading={false}`), where the view pane draws the title and the button is a VS Code
 * view-title action, is covered through `runAddProjectAction` -- the command's whole body -- below.
 */

const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

function stubController(createOrgProject?: Controller["createOrgProject"]): Controller {
  return {
    addProject: vi.fn(),
    addDaemonProject: vi.fn(async (machineId: string, path: string) => ({ projectId: `daemon-${machineId}`, path })),
    createOrgProject: createOrgProject
      ?? vi.fn(async () => ({ projectId: "op-new", workspaceId: "w-1", name: "", createdAt: "", checkouts: [] })),
  } as unknown as Controller;
}

const RELAY_URL = "wss://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;
const RECENT = new Date(Date.now() - 11 * 60_000).toISOString();

const cadreProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "local",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "local",
    vendor: "claude",
    cwd: "D:/scratch/api",
    name: "Tidy the api",
    status: "running",
    startedAt: RECENT,
    lastSeq: -1,
    state: "alive" as const,
    ...over,
  };
}

function orgTree(role: WorkspaceRole = "owner"): OrgTree {
  return {
    workspaces: [
      { workspaceId: "w-1", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
      { workspaceId: "w-2", name: "Side", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
    ],
  };
}

/** A real relay context, because "which flow is this" is keyed on the active context's kind. */
function seedRelayContext(store: ReturnType<typeof createSessionStore>, org: OrgTree | undefined, workspaceId?: string) {
  const server = {
    serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
  };
  const context = emptyContext("relay", SERVER_ID);
  context.relayUrl = RELAY_URL;
  context.identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey, displayName: server.displayName };
  context.org = org;
  store.getState().addServer(server);
  store.getState().upsertContext(context);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId });
}

function localMachine(store: ReturnType<typeof createSessionStore>) {
  store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
}

function mount(store = createSessionStore(), controller = stubController(), heading = true) {
  const view = render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <MachineSwitcher />
        <ChatList onOpenSession={vi.fn()} heading={heading} />
        <WorkspacePageHost />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, controller, view };
}

function addButton() {
  return screen.getByRole("button", { name: "add project" });
}

async function openAddProject(user: ReturnType<typeof userEvent.setup>) {
  await user.click(addButton());
}

beforeEach(() => {
  localStorage.clear();
  resetWorkspacePage();
});

/** The panel the `+` opens, by the page frame's own accessible name. */
const panel = () => screen.findByRole("region", { name: "New project" });
const noPanel = () => screen.queryByRole("region", { name: "New project" });

describe("the PROJECTS header", () => {
  it("is titled Projects and carries an Add project button with a tooltip", () => {
    mount();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeDefined();
    const button = addButton();
    expect(button.getAttribute("title")).toBe("Add project");
    expect(button.getAttribute("aria-disabled")).toBeNull();
  });

  it("is keyboard-reachable and opens the panel", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    mount(store);

    addButton().focus();
    await user.keyboard("{Enter}");

    expect(await panel()).toBeDefined();
  });

  // The `+` is the only entry point now, so it must work with nothing enrolled at all - otherwise a
  // fresh install has no way to register a first project.
  it("opens with no machines at all", async () => {
    const user = userEvent.setup();
    mount();
    await openAddProject(user);
    expect(await panel()).toBeDefined();
  });

  it("is the only place: the machine menu no longer offers Add project", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    mount(store);

    await user.click(screen.getByLabelText("Switch machine"));

    expect(screen.queryByRole("menuitem", { name: "add project" })).toBeNull();
  });

  it("returns focus to the + when the panel closes", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    mount(store);

    await openAddProject(user);
    await panel();
    await user.click(screen.getByRole("button", { name: /^Cancel$/ }));

    await waitFor(() => expect(noPanel()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(addButton()));
  });

  it("closes on Escape, and the keyboard lands back on the +", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    mount(store);

    addButton().focus();
    await user.keyboard("{Enter}");
    const opened = await panel();
    // The caret moves into the panel, as it moved into the dialog.
    await waitFor(() => expect(opened.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");

    await waitFor(() => expect(noPanel()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(addButton()));
  });
});

describe("Add project, local context", () => {
  it("picks a machine, takes a path and registers the folder", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" },
    ]);
    const { controller } = mount(store);

    await openAddProject(user);
    await user.click(await screen.findByLabelText(/project machine/i));
    await user.click(await screen.findByRole("option", { name: "dev-box" }));
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Create/ }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/repo"));
    expect(controller.addProject).not.toHaveBeenCalled();
    expect(controller.createOrgProject).not.toHaveBeenCalled();
  });

  it("defaults to the synthesized local machine and offers only store machines", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    const { controller } = mount(store);

    await openAddProject(user);
    await user.click(await screen.findByLabelText(/project machine/i));
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    await user.keyboard("{Escape}");

    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Create/ }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("local", "/repo"));
  });

  it("refuses an empty or whitespace-only path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    const { controller } = mount(store);

    await openAddProject(user);
    expect((await screen.findByRole("button", { name: /^Create/ })).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: /^Create/ }));
    expect(controller.addDaemonProject).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "  /repo  " } });
    fireEvent.click(screen.getByRole("button", { name: /^Create/ }));
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("local", "/repo"));
  });

  it("refuses to fall back when the chosen machine disappears", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "" },
      { machineId: "m-2", name: "laptop", capabilities: ["claude"], online: true, lastSeenAt: "" },
    ]);
    const { controller } = mount(store);

    await openAddProject(user);
    await user.click(await screen.findByLabelText(/project machine/i));
    await user.click(await screen.findByRole("option", { name: "laptop" }));
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });

    act(() => {
      store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "" }]);
    });

    const add = screen.getByRole("button", { name: /^Create/ });
    expect(add.hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("add project error").textContent).toMatch(/laptop is no longer connected/i);
    fireEvent.click(add);
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  // Mode is keyed on the active context, not on "is there a tree".
  it("stays local even when a stale org tree is present", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    store.getState().setOrgTree(orgTree());
    const { controller } = mount(store);

    await openAddProject(user);

    expect(await screen.findByLabelText(/project machine/i)).toBeDefined();
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Create/ }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("local", "/repo"));
    expect(controller.createOrgProject).not.toHaveBeenCalled();
  });
});

describe("Add project, relay context", () => {
  // Reading a tree-less relay context as local dispatched project.add at a relay machine.
  it("offers the + inert until the workspace tree arrives", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "" }]);
    seedRelayContext(store, undefined);
    const { controller } = mount(store);

    const button = addButton();
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("title")).toMatch(/loading workspaces/i);

    await user.click(button);

    expect(noPanel()).toBeNull();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.createOrgProject).not.toHaveBeenCalled();
  });

  it("names a project and calls createOrgProject for the active workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    const { controller } = mount(store);

    await openAddProject(user);

    // The name is the one thing a workspace project needs; folders are optional and may follow.
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-2", "Ingest");
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("falls back to the tree's first workspace only when none is selected", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree());
    const { controller } = mount(store);

    await openAddProject(user);
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-1", "Ingest");
  });

  it("hides the + when the selected workspace is absent from the tree", () => {
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-gone");
    mount(store);
    expect(screen.queryByRole("button", { name: "add project" })).toBeNull();
  });

  it("hides the + when the active workspace is read-only", () => {
    const store = createSessionStore();
    seedRelayContext(store, orgTree("viewer"));
    mount(store);
    expect(screen.queryByRole("button", { name: "add project" })).toBeNull();
  });

  // The target is snapshotted when the `+` is pressed, so a tree that re-points or revokes the
  // active workspace mid-edit cannot redirect the submit or yank the dialog away.
  it("keeps the workspace it was opened for when the tree changes under it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    const { controller } = mount(store);

    await openAddProject(user);
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");

    act(() => {
      store.getState().setOrgTree(
        { workspaces: [{ workspaceId: "w-1", name: "Core", role: "viewer", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }] },
        SERVER_ID,
      );
    });

    expect(screen.getByLabelText(/project name/i)).toBeDefined();
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-2", "Ingest");
  });

  it("a late create from an abandoned panel cannot close the next one", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    let settleFirst: (() => void) | undefined;
    const createOrgProject = vi.fn(async (): Promise<OrgProjectNode> => {
      if (!settleFirst) await new Promise<void>((resolve) => { settleFirst = resolve; });
      return { projectId: "op", workspaceId: "w-2", name: "", createdAt: "", checkouts: [] };
    });
    mount(store, stubController(createOrgProject));

    await openAddProject(user);
    await user.type(await screen.findByLabelText(/project name/i), "First");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));
    await waitFor(() => expect(settleFirst).toBeDefined());
    await user.click(screen.getByRole("button", { name: /^Cancel$/ }));
    await waitFor(() => expect(noPanel()).toBeNull());

    await openAddProject(user);
    const reopened = await screen.findByLabelText(/project name/i);
    expect((reopened as HTMLInputElement).value).toBe("");

    await act(async () => { settleFirst!(); await Promise.resolve(); });

    expect(noPanel()).not.toBeNull();
  });
});

/**
 * The workbench frame: the view pane draws PROJECTS, so the `+` is a VS Code view-title action whose
 * command body is `runAddProjectAction`. `ChatList` publishes what it does; these hold that wiring.
 */
describe("Add project, as the pane's title action", () => {
  let unmount: (() => void) | undefined;
  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it("draws no header of its own, and the command opens the panel", async () => {
    const store = createSessionStore();
    localMachine(store);
    ({ view: { unmount } } = mount(store, stubController(), false));

    expect(screen.queryByRole("heading", { name: "Projects" })).toBeNull();
    expect(screen.queryByRole("button", { name: "add project" })).toBeNull();

    act(() => runAddProjectAction());

    expect(await panel()).toBeDefined();
  });

  it("does nothing where no project can be added, or once the list has gone", () => {
    const store = createSessionStore();
    seedRelayContext(store, orgTree("viewer"));
    const mounted = mount(store, stubController(), false);

    act(() => runAddProjectAction());
    expect(noPanel()).toBeNull();

    mounted.view.unmount();
    // A command that outlived its component must not reach a dead tree (the registry itself is held
    // to that with a spy in `workbench/projectsViewActions.test.ts`).
    expect(() => runAddProjectAction()).not.toThrow();
  });
});

/**
 * **"No projects yet" says so only when no project is listed.**
 *
 * An upgraded install keeps listing the folders it showed before #944 (`localKeptFolders`), each
 * under a project heading of its own. The hint used to be keyed on "nothing is *registered*", so
 * that install read "No projects yet" directly above its list of projects.
 */
describe("the empty state", () => {
  it("is absent when an upgraded install lists kept folders as projects", () => {
    const store = createSessionStore();
    localMachine(store);
    store.getState().setConnection("connected");
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().keepLocalFolders(["cwd:d:/scratch/api"]);
    mount(store);

    expect(screen.getByText("Tidy the api")).toBeDefined();
    expect(screen.queryByText(/No projects yet/)).toBeNull();
  });

  it("is shown, pointing at the +, when nothing is listed", () => {
    const store = createSessionStore();
    localMachine(store);
    store.getState().setConnection("connected");
    // A discovered session in a folder nobody kept or imported: not listed (#944).
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    mount(store);

    expect(screen.queryByText("Tidy the api")).toBeNull();
    const hint = screen.getByText(/No projects yet/);
    expect(hint.textContent).toMatch(/\+ beside Projects/);
  });

  it("is absent once a project is registered", () => {
    const store = createSessionStore();
    localMachine(store);
    store.getState().setConnection("connected");
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    mount(store);

    expect(screen.queryByText(/No projects yet/)).toBeNull();
  });
});
