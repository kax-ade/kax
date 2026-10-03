import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree, OrgWorkspaceNode, ProjectInfo } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { NewProjectPage } from "./NewProjectPage.js";
import { getWorkspaceRoute, openNewProject, resetWorkspacePage, type NewProjectRoute } from "../workspacePages/route.js";
import { stubPathTree } from "../../test-support/path-tree-stub.js";

// The picker's VS Code tree renders no rows under jsdom (it is virtualized and jsdom has no
// layout), so the widget alone is stood in for. See `test-support/path-tree-stub.ts`.
const pathTree = stubPathTree();
/*
  Lazy, not `createPathTree: pathTree.createPathTree`. `vi.mock` factories are hoisted above the
  `const` above, so naming the binding eagerly throws "Cannot access 'pathTree' before
  initialization" at collection time -- the whole file fails rather than one case.
*/
vi.mock("../pathTree.js", () => ({
  createPathTree: (...args: Parameters<typeof import("../pathTree.js").createPathTree>) =>
    pathTree.createPathTree(...args),
}));

/**
 * The new-project panel on its own, not through the `+` (that is `ChatList.add-project.test.tsx`).
 *
 * What is left is what the panel *does* with its folders, which is design 2026-08-21 D13 -- register
 * them, through `addFolder`, so the one-folder-one-project rule and its confirm apply here as
 * everywhere else -- and, since it became a panel, that it takes several: the first folder is the
 * project and the rest are filed under it.
 */

/**
 * The six calls this surface can make, and no more.
 *
 * `addProject` is stubbed although nothing should call it: it is the fire-and-forget route this
 * dialog used to take, and a fallback to it would bypass the claim check while still looking like
 * a working Add button. Asserting it is untouched is what makes that visible.
 *
 * The return type is the intersection rather than `Controller`, so the tests can reach the mocks'
 * own surface (`mockRejectedValueOnce`) without casting at each use.
 */
function stubController() {
  const stub = {
    addProject: vi.fn(),
    addDaemonProject: vi.fn(async (_machineId: string, path: string, parentProjectId?: string) => ({
      projectId: `p:${path}`,
      path,
      ...(parentProjectId === undefined ? {} : { parentProjectId }),
    })),
    createOrgProject: vi.fn(async (workspaceId: string, name: string) => ({
      projectId: "op-new", workspaceId, name, createdAt: "", checkouts: [],
    })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-new" })),
    deleteCheckout: vi.fn(async () => {}),
    browseRoots: vi.fn(async () => ({ home: "/home/me", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_machineId: string, path: string) => ({
      machineId: "m-1",
      path,
      parent: path === "/home/me" ? "/home" : null,
      entries: [{ name: "repo", path: `${path}/repo`, isDir: true }],
    })),
  };
  return stub as unknown as Controller & typeof stub;
}

function project(projectId: string, name: string, path: string, machineId = "m-1"): ProjectInfo {
  return {
    projectId,
    machineId,
    name,
    path,
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
  };
}

const WORKSPACE: OrgWorkspaceNode = { workspaceId: "w-1", name: "Core", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] };

function mount(over: {
  projects?: ProjectInfo[];
  org?: OrgTree;
  target?: NewProjectRoute["target"];
  folders?: NewProjectRoute["folders"];
  machines?: boolean;
} = {}) {
  const store = createSessionStore();
  if (over.machines !== false) {
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" },
    ]);
  }
  if (over.projects) store.getState().applyEvent({ type: "project.list.result", projects: over.projects });
  if (over.org) store.getState().setOrgTree(over.org);
  const controller = stubController();
  openNewProject(over.target ?? { kind: "local" }, over.folders);
  const route = getWorkspaceRoute() as NewProjectRoute;
  const view = render(<AppProvider value={{ store, controller }}><NewProjectPage route={route} /></AppProvider>);
  /** Whether the panel asked to be closed -- what the old dialog's `onClose` spy stood for. */
  const closed = () => getWorkspaceRoute() === undefined;
  return { store, controller, closed, view };
}

beforeEach(() => resetWorkspacePage());

function typePath(value: string) {
  fireEvent.change(screen.getByLabelText(/project path/i), { target: { value } });
}

const create = () => screen.getByRole("button", { name: /^Create/ });
const staged = () => screen.queryByRole("list", { name: "folders to add" });


/** The org tree in which another workspace project already holds `C:/work/cadre` on `m-1`. */
function claimingTree(): OrgTree {
  return {
    workspaces: [{
      workspaceId: "w-1",
      name: "Core",
      role: "owner",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "op-cadre",
        workspaceId: "w-1",
        name: "cadre",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [{
          checkoutId: "co-1",
          projectId: "op-cadre",
          machineId: "m-1",
          path: "C:/work/cadre",
          daemonProjectId: "daemon-old",
          createdAt: "2026-06-25T00:00:00.000Z",
        }],
      }],
    }],
  };
}

describe("the new-project panel, local", () => {
  // The single-folder flow the dialog had: type a path, press Create.
  it("registers a typed folder on Create, rather than only naming a project, and closes", async () => {
    const { controller, closed } = mount();

    typePath("/repo");
    fireEvent.click(create());

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/repo"));
    expect(controller.addProject).not.toHaveBeenCalled();
    await waitFor(() => expect(closed()).toBe(true));
  });

  // Enter stages the folder: a panel with several folders is not finished when one has been typed.
  it("stages a folder on Enter without sending anything", async () => {
    const { controller } = mount();

    await userEvent.type(screen.getByLabelText(/project path/i), "/repo{Enter}");

    expect(within(staged()!).getByText("/repo")).toBeTruthy();
    expect((screen.getByLabelText(/project path/i) as HTMLInputElement).value).toBe("");
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  /*
    The point of the panel: several folders, one project. The first registers the project; every
    later one is filed under it (`parentProjectId`) -- not registered as a project of its own, which
    is what three separate adds would have produced.
  */
  it("creates one project from several folders, filing the rest under the first", async () => {
    const { controller, closed } = mount();

    await userEvent.type(screen.getByLabelText(/project path/i), "/ledger{Enter}");
    await userEvent.type(screen.getByLabelText(/project path/i), "/ledger-docs{Enter}");
    typePath("/ledger-infra");
    expect(create().textContent).toMatch(/Create with 3 folders/);
    fireEvent.click(create());

    await waitFor(() => expect(closed()).toBe(true));
    expect(controller.addDaemonProject.mock.calls).toEqual([
      ["m-1", "/ledger"],
      ["m-1", "/ledger-docs", "p:/ledger"],
      ["m-1", "/ledger-infra", "p:/ledger"],
    ]);
  });

  it("refuses the same folder twice", async () => {
    mount();

    await userEvent.type(screen.getByLabelText(/project path/i), "/repo{Enter}");
    await userEvent.type(screen.getByLabelText(/project path/i), "/repo/{Enter}");

    expect(within(staged()!).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByLabelText("add project error").textContent).toMatch(/already in the list/);
  });

  // A local project is on one machine, so folders handed in with the route decide which.
  it("takes its machine from the folders it was opened with", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-2", name: "laptop", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    openNewProject({ kind: "local" }, [{ machineId: "m-2", path: "/b" }]);
    render(<AppProvider value={{ store, controller: stubController() }}><NewProjectPage route={getWorkspaceRoute() as NewProjectRoute} /></AppProvider>);

    expect(screen.getByLabelText(/project machine/i).textContent).toContain("laptop");
    expect(within(staged()!).getByText("/b")).toBeTruthy();
  });

  it("drops a staged folder when its x is pressed", async () => {
    mount({ folders: [{ path: "/a" }, { path: "/b" }] });

    fireEvent.click(screen.getByRole("button", { name: "don't add /a" }));

    expect(within(staged()!).getAllByRole("listitem")).toHaveLength(1);
    expect(within(staged()!).getByText("/b")).toBeTruthy();
  });

  /*
    A failure stops the run where it happened, and the retry carries on from there: the folders
    already added are not sent again, and the rest are still filed under the project the first add
    made -- a retry from the top would make the second folder a project of its own.
  */
  it("stops at a refused folder and retries only what is left, under the same project", async () => {
    const { controller, closed } = mount({ folders: [{ path: "/a" }, { path: "/b" }] });
    controller.addDaemonProject
      .mockImplementationOnce(async (_m: string, path: string) => ({ projectId: `p:${path}`, path }))
      .mockRejectedValueOnce(new Error("project.add timeout: /b"));

    fireEvent.click(create());

    expect((await screen.findByLabelText("add project error")).textContent).toMatch(/Could not add \/b: project\.add timeout/);
    expect(closed()).toBe(false);
    expect(screen.getByLabelText("added")).toBeTruthy();

    fireEvent.click(create());

    await waitFor(() => expect(closed()).toBe(true));
    expect(controller.addDaemonProject.mock.calls).toEqual([
      ["m-1", "/a"],
      ["m-1", "/b", "p:/a"],
      ["m-1", "/b", "p:/a"],
    ]);
  });

  /*
    A first folder this machine already holds *inside another project* names that project, not
    itself: the rest join the project it is in, rather than being filed under a folder that is itself
    filed (which the daemon would quietly re-root anyway).
  */
  it("joins the project an already-filed first folder belongs to", async () => {
    const root = project("p-root", "root", "/work/root");
    const docs = { ...project("p-docs", "docs", "/work/docs"), parentProjectId: "p-root" };
    const { controller, closed } = mount({ projects: [root, docs], folders: [{ path: "/work/docs" }, { path: "/work/new" }] });

    fireEvent.click(create());

    await waitFor(() => expect(closed()).toBe(true));
    expect(controller.addDaemonProject.mock.calls).toEqual([["m-1", "/work/new", "p-root"]]);
  });

  /*
    The no-op arm of `addFolder`. In a local context the daemon project *is* the project, so a folder
    already registered on this machine is not a conflict and must not be registered twice - and the
    panel still closes, because the state the user asked for is the state they are in.
  */
  it("sends nothing for a folder this machine already holds, and still closes", async () => {
    const { controller, closed } = mount({ projects: [project("p-1", "cadre", "C:/work/cadre")] });

    // A different spelling of the same folder, so this exercises `claimFor`'s normalization too.
    typePath("c:/work/cadre/");
    fireEvent.click(create());

    await waitFor(() => expect(closed()).toBe(true));
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  /*
    D8: the picker, never a native OS dialog. Its Select is the confirmation, so the chosen folder
    goes straight into the list -- and nothing is sent until Create.
  */
  it("stages the folder the path picker returns", async () => {
    const user = userEvent.setup();
    const { controller } = mount();

    await user.click(screen.getByRole("button", { name: /^Browse/ }));

    await waitFor(() => expect(controller.browseRoots).toHaveBeenCalledWith("m-1", expect.anything()));
    // The picker opens *on* a folder and selects it (the rows are stood in for under jsdom; see
    // `test-support/path-tree-stub.ts` and `e2e/path-picker.spec.ts`).
    await waitFor(() =>
      expect((screen.getByRole("button", { name: /^Select$/ }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: /^Select$/ }));

    expect(within(staged()!).getByText("/home/me")).toBeTruthy();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("offers no Browse and no Create when the roster has no machine", () => {
    mount({ machines: false });

    expect((screen.getByRole("button", { name: /^Browse/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(create().hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/no machine is connected/i)).toBeTruthy();
  });

  it("refuses to fall back when the chosen machine disappears", () => {
    const { store, controller } = mount();
    typePath("/repo");

    act(() => {
      store.getState().setMachines([{ machineId: "m-2", name: "laptop", capabilities: [], online: true, lastSeenAt: "" }]);
    });

    expect(create().hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/dev-box is no longer connected/i)).toBeTruthy();
    fireEvent.click(create());
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  /*
    The confirm, wired end to end: `addFolder` blocks on a promise, the panel renders the dialog that
    answers it, and the answer decides whether anything is sent. Reached by giving the store an org
    tree that claims the folder; a promise nobody resolves would be a hang rather than a wrong answer,
    so no other test would catch it.
  */
  it("confirms before moving a folder another project holds, and moves it on accept", async () => {
    const user = userEvent.setup();
    const { controller, closed } = mount({ org: claimingTree() });

    typePath("C:/work/cadre");
    fireEvent.click(create());

    expect(await screen.findByText(/already part of cadre/i)).toBeDefined();
    expect(controller.deleteCheckout).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /move it here/i }));

    await waitFor(() => expect(controller.deleteCheckout).toHaveBeenCalledWith("co-1"));
    // The daemon project is re-pointed, not recreated: that is what `addFolder` keeps.
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    await waitFor(() => expect(closed()).toBe(true));
  });

  it("sends nothing and stays open when the move is declined", async () => {
    const user = userEvent.setup();
    const { controller, closed } = mount({ org: claimingTree() });

    typePath("C:/work/cadre");
    fireEvent.click(create());
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: /^Cancel$/ }));

    expect(controller.deleteCheckout).not.toHaveBeenCalled();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    // Still open, still holding the folder: declining a move is not a reason to lose the input.
    await waitFor(() => expect(within(staged()!).getByText("C:/work/cadre")).toBeTruthy());
    expect(closed()).toBe(false);
  });

  /*
    `ProjectRegistry::add` registers a folder's repository root, so a subfolder of a repo that is
    already registered comes back as the project that holds it -- nothing registered, nothing
    changed. Closing on that is a success report for a request that did nothing.
  */
  it("stays open and says which repository swallowed the folder", async () => {
    const { controller, closed } = mount({ projects: [project("p-1", "repo", "/repo")] });
    controller.addDaemonProject.mockResolvedValueOnce({ projectId: "p-1", path: "/repo" });

    typePath("/repo/packages/client");
    fireEvent.click(create());

    expect((await screen.findByLabelText("add project notice")).textContent).toMatch(
      /\/repo\/packages\/client belongs to repo \(\/repo\), which is already registered\./,
    );
    expect(closed()).toBe(false);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(create().hasAttribute("disabled")).toBe(true);

    // Another folder typed after the notice is still a folder Create can add.
    typePath("/other");
    expect(create().hasAttribute("disabled")).toBe(false);
    fireEvent.click(create());
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/other", "p-1"));
  });

  // The roster is read when each folder is reached, not when Create was pressed.
  it("does not send a later folder whose machine left while an earlier one was in flight", async () => {
    const { store, controller, closed } = mount({ folders: [{ path: "/a" }, { path: "/b" }] });
    let release: (() => void) | undefined;
    controller.addDaemonProject.mockImplementationOnce(async (_m: string, path: string) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { projectId: `p:${path}`, path };
    });

    fireEvent.click(create());
    await waitFor(() => expect(release).toBeDefined());
    act(() => {
      store.getState().setMachines([{ machineId: "m-2", name: "laptop", capabilities: [], online: true, lastSeenAt: "" }]);
    });
    await act(async () => { release!(); await Promise.resolve(); });

    // The second row says why it was not added (the first is done).
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not add \/b: dev-box is no longer connected/);
    expect(controller.addDaemonProject).toHaveBeenCalledTimes(1);
    expect(closed()).toBe(false);
  });
});

describe("the new-project panel, workspace", () => {
  it("names the project, then files every staged folder under it as a checkout", async () => {
    const { controller, closed } = mount({
      target: { kind: "org", workspace: WORKSPACE },
      folders: [{ machineId: "m-1", path: "C:/work/ledger" }, { machineId: "m-1", path: "C:/work/ledger-docs" }],
    });

    expect(screen.queryByLabelText(/project machine/i)).not.toBeNull();
    await userEvent.type(screen.getByLabelText(/project name/i), "Ledger");
    fireEvent.click(create());

    await waitFor(() => expect(closed()).toBe(true));
    expect(controller.createOrgProject).toHaveBeenCalledWith("w-1", "Ledger");
    expect(controller.createCheckout).toHaveBeenCalledWith("op-new", {
      machineId: "m-1", path: "C:/work/ledger", daemonProjectId: "p:C:/work/ledger",
    });
    expect(controller.createCheckout).toHaveBeenCalledWith("op-new", {
      machineId: "m-1", path: "C:/work/ledger-docs", daemonProjectId: "p:C:/work/ledger-docs",
    });
  });

  // With no folders it is the name-only create the dialog was: checkouts can follow later.
  it("creates a project with a name and no folders", async () => {
    const { controller, closed } = mount({ target: { kind: "org", workspace: WORKSPACE } });

    expect(create().hasAttribute("disabled")).toBe(true);
    await userEvent.type(screen.getByLabelText(/project name/i), "Ingest");
    fireEvent.click(create());

    await waitFor(() => expect(closed()).toBe(true));
    expect(controller.createOrgProject).toHaveBeenCalledWith("w-1", "Ingest");
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  // A name typed while the create is in flight would not be the name sent.
  it("holds the name still while the create is in flight", async () => {
    const { controller } = mount({ target: { kind: "org", workspace: WORKSPACE } });
    let release: (() => void) | undefined;
    controller.createOrgProject.mockImplementationOnce(async (workspaceId: string, name: string) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { projectId: "op-new", workspaceId, name, createdAt: "", checkouts: [] };
    });

    await userEvent.type(screen.getByLabelText(/project name/i), "Ingest");
    fireEvent.click(create());

    await waitFor(() => expect(release).toBeDefined());
    expect((screen.getByLabelText(/project name/i) as HTMLInputElement).disabled).toBe(true);
    await act(async () => { release!(); await Promise.resolve(); });
  });

  /*
    A role taken away while an earlier folder was in flight stops the run: the next add would register
    the folder on its machine and only then be refused the checkout.
  */
  it("stops when the workspace stops being writable between two folders", async () => {
    const org: OrgTree = { workspaces: [{ ...WORKSPACE }] };
    const { store, controller } = mount({
      org,
      target: { kind: "org", workspace: WORKSPACE },
      folders: [{ machineId: "m-1", path: "/a" }, { machineId: "m-1", path: "/b" }],
    });
    let release: (() => void) | undefined;
    controller.addDaemonProject.mockImplementationOnce(async (_m: string, path: string) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { projectId: `p:${path}`, path };
    });
    await userEvent.type(screen.getByLabelText(/project name/i), "Ledger");
    fireEvent.click(create());

    await waitFor(() => expect(release).toBeDefined());
    act(() => { store.getState().setOrgTree({ workspaces: [{ ...WORKSPACE, role: "viewer" }] }); });
    await act(async () => { release!(); await Promise.resolve(); });

    expect((await screen.findByRole("alert")).textContent).toMatch(/can no longer add to Core/);
    expect(controller.addDaemonProject).toHaveBeenCalledTimes(1);
  });

  it("keeps the form when the relay refuses the create", async () => {
    const { controller, closed } = mount({ target: { kind: "org", workspace: WORKSPACE } });
    controller.createOrgProject.mockRejectedValueOnce(new Error("name taken"));

    await userEvent.type(screen.getByLabelText(/project name/i), "Ingest");
    fireEvent.click(create());

    expect((await screen.findByLabelText("add project error")).textContent).toMatch(/name taken/);
    expect((screen.getByLabelText(/project name/i) as HTMLInputElement).value).toBe("Ingest");
    expect(closed()).toBe(false);
  });
});
