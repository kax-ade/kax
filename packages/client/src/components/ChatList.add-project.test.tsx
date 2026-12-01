import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgProjectNode, OrgTree, ProjectInfo, SessionSummary, WorkspaceRole } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext } from "../store/context.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { ChatList } from "./ChatList.js";
import { MachineSwitcher } from "./MachineSwitcher.js";
import { WorkspaceNav } from "./WorkspaceNav.js";
import { WorkspacePageHost } from "./workspacePages/WorkspacePageHost.js";
import { WorkspaceDialogHost } from "./workspacePages/WorkspaceDialogHost.js";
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
 * Most cases render `ChatList` with its heading in place. The workbench frame draws the same heading
 * into the view pane's title strip (`headingHost`), covered below with a host element standing in for
 * the strip.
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

function mount(store = createSessionStore(), controller = stubController(), headingHost?: Element | null) {
  const view = render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <MachineSwitcher />
        <WorkspaceNav />
        <ChatList onOpenSession={vi.fn()} headingHost={headingHost} />
        <WorkspacePageHost />
        <WorkspaceDialogHost />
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

async function openProjectsList(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Projects menu" }));
  await user.click(await screen.findByRole("menuitem", { name: "Open projects list" }));
}

beforeEach(() => {
  localStorage.clear();
  resetWorkspacePage();
});

/** The panel the `+` opens, by the page frame's own accessible name. */
const panel = () => screen.findByRole("region", { name: "New project" });
const noPanel = () => screen.queryByRole("region", { name: "New project" });

describe("the PROJECTS header", () => {
  it("is titled Projects and labels both actions without adding tooltips", () => {
    mount();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeDefined();
    const button = addButton();
    expect(button.getAttribute("aria-disabled")).toBeNull();
    for (const action of [button, screen.getByRole("button", { name: "Projects menu" })]) {
      expect(action.getAttribute("title")).toBeNull();
      expect(action.closest("[data-tooltip-anchor]")).toBeNull();
    }
  });

  it("opens an all-projects page and edits a project from it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, {
      workspaces: [{
        workspaceId: "w-1",
        name: "Core",
        role: "owner",
        createdAt: "2026-06-25T00:00:00.000Z",
        projects: [
          {
            projectId: "op-cadre",
            workspaceId: "w-1",
            name: "Cadre",
            createdAt: "2026-06-25T00:00:00.000Z",
            checkouts: [{
              checkoutId: "co-cadre",
              projectId: "op-cadre",
              machineId: "m-1",
              path: "C:/work/cadre",
              daemonProjectId: null,
              createdAt: "2026-06-25T00:00:00.000Z",
            }],
          },
          {
            projectId: "op-empty",
            workspaceId: "w-1",
            name: "Empty",
            createdAt: "2026-06-25T00:00:00.000Z",
            checkouts: [],
          },
          {
            projectId: "op-remote",
            workspaceId: "w-1",
            name: "Remote project",
            createdAt: "2026-06-25T00:00:00.000Z",
            checkouts: [{
              checkoutId: "co-remote",
              projectId: "op-remote",
              machineId: "m-2",
              path: "/work/remote-project",
              daemonProjectId: null,
              createdAt: "2026-06-25T00:00:00.000Z",
            }],
          },
        ],
      }],
    }, "w-1");
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-2", name: "Remote", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    store.getState().setDaemonBindings([{ relayUrl: RELAY_URL, machineId: "m-1", workspaceId: "w-1" }]);
    store.getState().setActiveMachineId("m-2");
    store.getState().applyEvent({ type: "session.list.result", sessions: [
      session("pinned-remote", { machineId: "m-2", cwd: "/work/remote-project", name: "Remote chat" }),
    ] });
    store.getState().setSessionPinned("m-2", "pinned-remote", true);
    mount(store);

    const chats = screen.getByRole("region", { name: "chats" });
    expect(within(chats).getByRole("heading", { name: /empty/i })).toBeDefined();
    expect(within(chats).getByRole("heading", { name: /remote project/i })).toBeDefined();
    const cadre = within(chats).getByRole("group", { name: "Cadre" });
    expect(within(cadre).queryByText("No local folder")).toBeNull();
    await user.click(within(cadre).getByRole("button", { name: "New chat in Cadre" }));
    expect(store.getState().drafts["m-1"]).toMatchObject({ path: "C:/work/cadre" });
    expect(store.getState().drafts["m-2"]).toBeUndefined();
    const remote = within(chats).getByRole("group", { name: "Remote project" });
    expect(within(remote).getByText("No local folder")).toBeDefined();
    expect(within(remote).queryByRole("button", { name: "New chat in Remote project" })).toBeNull();
    await user.click(within(remote).getByRole("button", { name: "Folder settings for Remote project" }));
    const settings = await screen.findByRole("dialog", { name: "Edit Remote project" });
    expect(within(settings).getByTestId("project-folders-here")).toBeDefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Remote project" })).toBeNull());
    const menu = within(chats).getByRole("button", { name: "Projects menu" });
    const filterName = "Hide projects with no local folder";
    await user.click(menu);
    await user.click(await screen.findByRole("menuitemcheckbox", { name: filterName, checked: false }));
    expect(within(chats).queryByRole("heading", { name: /empty/i })).toBeNull();
    expect(within(chats).queryByRole("heading", { name: /remote project/i })).toBeNull();
    expect(within(chats).getByRole("heading", { name: /cadre/i })).toBeDefined();
    expect(within(chats).getByRole("button", { name: /^open session Remote chat/ })).toBeDefined();

    act(() => { store.getState().setDaemonBindings([]); });
    expect(within(chats).getByRole("heading", { name: /remote project/i })).toBeDefined();
    act(() => { store.getState().setDaemonBindings([{ relayUrl: RELAY_URL, machineId: "m-1", workspaceId: "w-1" }]); });

    await openProjectsList(user);
    const page = await screen.findByTestId("projects-page");
    expect(within(page).getByRole("button", { name: /^Cadre$/ })).toBeDefined();
    expect(within(page).getByRole("button", { name: /^Empty$/ })).toBeDefined();
    expect(within(page).getByRole("button", { name: /^Remote project$/ })).toBeDefined();

    await user.click(menu);
    await user.click(await screen.findByRole("menuitemcheckbox", { name: filterName, checked: true }));
    expect(within(chats).getByRole("heading", { name: /remote project/i })).toBeDefined();

    await user.click(within(page).getByRole("button", { name: "edit Cadre" }));
    expect(await screen.findByRole("dialog", { name: "Edit Cadre" })).toBeDefined();
  });

  it("lists an idle local project on the all-projects page", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    mount(store);

    await openProjectsList(user);
    const page = await screen.findByTestId("projects-page");
    expect(within(page).getByRole("button", { name: /^cadre$/i })).toBeDefined();
  });

  it("returns focus to the Projects menu when the page closes", async () => {
    const user = userEvent.setup();
    mount();
    const trigger = screen.getByRole("button", { name: "Projects menu" });

    await openProjectsList(user);
    await screen.findByTestId("projects-page");
    await user.click(screen.getByTestId("workspace-page-close"));

    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("does not show a project-specific empty message when only another machine has an unassigned chat", () => {
    const store = createSessionStore();
    localMachine(store);
    store.getState().setConnection("connected");
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "other", name: "Other machine", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    store.getState().setActiveMachineId("local");
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("pathless", { machineId: "other", cwd: "" })],
    });
    mount(store);

    expect(screen.queryByText("No sessions in this project")).toBeNull();
    expect(screen.getByText(/No projects yet/)).toBeDefined();
  });

  it("does not show a project-specific message when no group is visible on the selected machine", () => {
    const store = createSessionStore();
    store.getState().setConnection("connected");
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "other", name: "Other machine", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    store.getState().setActiveMachineId("local");
    store.getState().applyEvent({
      type: "project.list.result",
      projects: [{ ...cadreProject, machineId: "other" }],
    });
    mount(store);

    expect(screen.queryByText("No sessions in this project")).toBeNull();
  });

  it("keeps the header + visible with or without projects", () => {
    const store = createSessionStore();
    localMachine(store);
    store.getState().setConnection("connected");
    const empty = mount(store);
    expect(screen.getByText(/No projects yet/)).toBeDefined();
    expect(addButton().className).not.toContain("opacity-0");
    empty.view.unmount();

    const listed = createSessionStore();
    localMachine(listed);
    listed.getState().setConnection("connected");
    listed.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    mount(listed);
    expect(addButton().className).not.toContain("opacity-0");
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

  it("returns focus to the + after a click that did not focus it", async () => {
    // WebKit, the macOS app's webview, does not focus a button on click; `fireEvent` does not either.
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    mount(store);

    fireEvent.click(addButton());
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
    expect(screen.getByRole("combobox", { name: /project machine/i }).textContent).toBe("laptop");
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
    // Said to the ear as the button's description, since the tooltip only shows on hover.
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(/loading workspaces/i);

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
 * The workbench frame: `ChatList` draws PROJECTS and its `+` into the view pane's title strip, which a
 * plain element stands in for here. `null` is "the strip is not found yet" and draws nothing, so the
 * heading never renders in the list and then jumps.
 */
describe("the PROJECTS header, drawn into the pane's title strip", () => {
  it("draws into the host rather than the list, and its + opens the panel", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    localMachine(store);
    const strip = document.createElement("div");
    document.body.append(strip);
    mount(store, stubController(), strip);

    const chats = screen.getByRole("region", { name: "chats" });
    expect(within(chats).queryByRole("heading", { name: "Projects" })).toBeNull();
    expect(within(strip).getByRole("heading", { name: "Projects" })).toBeDefined();
    await user.click(within(strip).getByRole("button", { name: "add project" }));
    expect(await panel()).toBeDefined();
    strip.remove();
  });

  it("draws nothing at all while the strip is still being found", () => {
    mount(createSessionStore(), stubController(), null);
    expect(screen.queryByRole("heading", { name: "Projects" })).toBeNull();
    expect(screen.queryByRole("button", { name: "add project" })).toBeNull();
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
