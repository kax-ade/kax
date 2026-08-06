import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { OrgTree, ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";

function noop(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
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
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
  };
}

function activateRelayAccount(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.relayUrl });
}

const gitProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "/repo",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: true,
      needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

const plainProject: ProjectInfo = {
  projectId: "p-2",
  machineId: "m-1",
  name: "notes",
  path: "/notes",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: {
      isolation: "none",
      branches: false,
      aheadBehind: false,
      merge: false,
      fileStatus: false,
      stage: false,
      needsConnection: false,
    },
  },
  health: "ok",
};

const wt1: WorktreeInfo = {
  worktreeId: "w-1",
  projectId: "p-1",
  ref: "main",
  path: "/repo",
  isPrimary: true,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-24T08:00:00Z",
};

const wt2: WorktreeInfo = {
  worktreeId: "w-2",
  projectId: "p-1",
  ref: "feat/x",
  path: "/wt/feat-x",
  isPrimary: false,
  status: { state: "dirty", changedFiles: 3 },
  lastActivityAt: "2026-06-24T10:00:00Z",
};

function seed(store: ReturnType<typeof createSessionStore>) {
  store.getState().applyEvent({ type: "project.list.result", projects: [gitProject, plainProject] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt1, wt2] });
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      {
        sessionId: "s-1",
        machineId: "m-1",
        vendor: "claude",
        cwd: "/wt/feat-x",
        name: "Refactor scheduler",
        projectId: "p-1",
        worktreeId: "w-2",
        status: "running",
        startedAt: "2026-06-24T10:00:00Z",
        lastSeq: 0,
        class: "app-managed",
      },
      {
        sessionId: "s-2",
        machineId: "m-1",
        vendor: "codex",
        cwd: "/notes",
        name: "Triage",
        projectId: "p-2",
        status: "ended",
        startedAt: "2026-06-24T09:00:00Z",
        lastSeq: 0,
        class: "app-managed",
      },
    ],
  });
}

describe("WorkspaceSidebar", () => {
  it("groups VCS project sessions by worktree sorted by lastActivityAt desc", () => {
    const store = createSessionStore();
    seed(store);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.getByText("cadre")).toBeDefined();
    const worktrees = screen.getAllByRole("treeitem", { name: /^(feat\/x|main)$/ });
    expect(worktrees.map((node) => node.getAttribute("aria-label"))).toEqual(["feat/x", "main"]);
    expect(screen.getByText("Refactor scheduler")).toBeDefined();
    expect(screen.getByText(/3$/)).toBeDefined();
  });

  it("plain project lists named sessions directly", () => {
    const store = createSessionStore();
    seed(store);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.getByText("notes")).toBeDefined();
    expect(screen.getByText("Triage")).toBeDefined();
  });

  it("opens a clicked session", () => {
    const store = createSessionStore();
    seed(store);
    const onOpenSession = vi.fn();
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={onOpenSession} /></AppProvider>);

    fireEvent.click(screen.getByText("Refactor scheduler"));
    expect(onOpenSession).toHaveBeenCalledWith("s-1");
  });

  it("uses provider refKind label literally", () => {
    const store = createSessionStore();
    seed(store);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.getByText(/branch/i)).toBeDefined();
  });

  it("merge button on a worktree calls mergeWorktree when capabilities.merge", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    await user.click(screen.getByLabelText(/worktree actions feat\/x/i));
    await user.click(screen.getByLabelText(/merge feat\/x/i));
    expect(controller.mergeWorktree).toHaveBeenCalledWith("w-2");
  });

  it("merge button is absent when capabilities.merge is false", async () => {
    const user = userEvent.setup();
    const noMerge: ProjectInfo = {
      ...gitProject,
      projectId: "p-3",
      name: "no-merge",
      vcs: { ...gitProject.vcs, capabilities: { ...gitProject.vcs.capabilities, merge: false } },
    };
    const wt3: WorktreeInfo = { ...wt2, projectId: "p-3", worktreeId: "w-3" };
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [noMerge] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-3", worktrees: [wt3] });

    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    await user.click(screen.getByLabelText(/worktree actions feat\/x/i));
    expect(screen.queryByLabelText(/merge feat\/x/i)).toBeNull();
  });

  it("non-primary worktree shows Discard; primary worktree does not", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    await user.click(screen.getByLabelText(/worktree actions feat\/x/i));
    await user.click(screen.getByLabelText(/discard feat\/x/i));
    expect(controller.removeWorktree).toHaveBeenCalledWith("w-2");
    await user.click(screen.getByLabelText(/worktree actions main/i));
    expect(screen.queryByLabelText(/discard main/i)).toBeNull();
  });

  it("shows a machine badge on each project header", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.getAllByText("dev-box")).toHaveLength(2);
  });

  it("dims a project block when its machine is offline", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: false, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    const projectName = screen.getByText("cadre");
    const block = projectName.closest("div.mb-2");
    expect(block?.className).toMatch(/opacity-60/);
  });

  it("AddProjectRow picks a machine from the machines map", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" },
    ]);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    fireEvent.click(screen.getByText(/^Add project/i));
    await user.click(screen.getByLabelText(/project machine/i));
    await user.click(await screen.findByRole("option", { name: "dev-box" }));
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    expect(controller.addProject).toHaveBeenCalledWith("m-1", "/repo");
  });

  // §4.2.2: no hard-coded "local" option - one `SelectItem` per store machine, or the row is
  // unusable. Two items with value="local" in one Radix Select would be a duplicate-value bug.
  it("AddProjectRow renders exactly one option per store machine and none hard-coded", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    fireEvent.click(screen.getByText(/^Add project/i));
    await user.click(screen.getByLabelText(/project machine/i));

    expect(await screen.findAllByRole("option")).toHaveLength(1);
    expect(screen.queryByText("this machine")).toBeNull();
  });

  it("AddProjectRow defaults to the synthesized local machine and submits its id", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    fireEvent.click(screen.getByText(/^Add project/i));
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    expect(controller.addProject).toHaveBeenCalledWith("local", "/repo");
  });

  it("AddProjectRow disables Add when the store has no machines", () => {
    const store = createSessionStore();
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    fireEvent.click(screen.getByText(/^Add project/i));
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    const add = screen.getByRole("button", { name: /^Add$/ });

    expect(add.hasAttribute("disabled")).toBe(true);
    fireEvent.click(add);
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  // §4.2.2: the old `project.machineId !== "local"` clause was dead; a local project on a
  // relay-known machine is now shareable purely on `machineKnown`.
  it("shows Share for a project whose machine is in the map, including machineId 'local'", () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    const localProject: ProjectInfo = { ...gitProject, projectId: "p-local", machineId: "local", name: "localrepo" };
    store.getState().applyEvent({ type: "project.list.result", projects: [localProject] });
    store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.getByLabelText(/share localrepo/i)).toBeDefined();
  });

  it("omits the org workspace dropdown and renders the active workspace content", () => {
    const store = createSessionStore();
    const org: OrgTree = {
      workspaces: [
        {
          workspaceId: "w-1",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [{ projectId: "op-1", workspaceId: "w-1", name: "Core Project", createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] }],
        },
        {
          workspaceId: "w-2",
          name: "Side",
          role: "member",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [{ projectId: "op-2", workspaceId: "w-2", name: "Side Project", createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] }],
        },
      ],
    };
    store.getState().setOrgTree(org);
    store.getState().setActiveScope({ contextId: "local", workspaceId: "w-2" });

    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.queryByLabelText("active workspace")).toBeNull();
    expect(screen.getByText("Side Project")).toBeDefined();
    expect(screen.queryByText("Core Project")).toBeNull();
  });

  it("shows a Share button on a project hosted on a known relay machine", () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" }]);
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.getByLabelText(/share cadre/i)).toBeDefined();
  });

  it("hides the Share button on a local project", () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-me", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    const localProject: ProjectInfo = { ...gitProject, projectId: "p-local", machineId: "local", name: "local" };
    store.getState().applyEvent({ type: "project.list.result", projects: [localProject] });
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);

    expect(screen.queryByLabelText(/share .*local/i)).toBeNull();
  });
});
