import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { OrgTree, ProjectInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { NewLocalProjectDialog } from "./AddProjectDialog.js";
import { stubPathTree } from "../test-support/path-tree-stub.js";

// The picker's VS Code tree renders no rows under jsdom (it is virtualized and jsdom has no
// layout), so the widget alone is stood in for. See `test-support/path-tree-stub.ts`.
const pathTree = stubPathTree();
/*
  Lazy, not `createPathTree: pathTree.createPathTree`. `vi.mock` factories are hoisted above the
  `const` above, so naming the binding eagerly throws "Cannot access 'pathTree' before
  initialization" at collection time -- the whole file fails rather than one case.
*/
vi.mock("./pathTree.js", () => ({
  createPathTree: (...args: Parameters<typeof import("./pathTree.js").createPathTree>) =>
    pathTree.createPathTree(...args),
}));

/**
 * `NewLocalProjectDialog` on its own, not through the switcher.
 *
 * The switcher's own suite covers which of the two dialogs a context calls for; what is left is what
 * this one *does* with a folder, which is design 2026-08-21 D13: register it, through `addFolder`, so
 * the one-folder-one-project rule and its confirm apply here as everywhere else.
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
    addDaemonProject: vi.fn(async (machineId: string, path: string) => ({ projectId: `daemon-${machineId}`, path })),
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

function mount(over: { projects?: ProjectInfo[]; org?: OrgTree } = {}) {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" },
  ]);
  if (over.projects) store.getState().applyEvent({ type: "project.list.result", projects: over.projects });
  if (over.org) store.getState().setOrgTree(over.org);
  const controller = stubController();
  const onClose = vi.fn();
  render(<AppProvider value={{ store, controller }}><NewLocalProjectDialog onClose={onClose} /></AppProvider>);
  return { store, controller, onClose };
}

function typePath(value: string) {
  fireEvent.change(screen.getByLabelText(/project path/i), { target: { value } });
}

const add = () => screen.getByRole("button", { name: /^Add$/ });

describe("NewLocalProjectDialog", () => {
  // A form like every other create dialog: Enter in the field adds, without reaching for the mouse.
  it("adds on Enter in the path field", async () => {
    const { controller } = mount();

    await userEvent.type(screen.getByLabelText(/project path/i), "/repo{Enter}");

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/repo"));
  });

  it("registers the chosen folder rather than only naming a project", async () => {
    const { controller, onClose } = mount();

    typePath("/repo");
    fireEvent.click(add());

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/repo"));
    expect(controller.addProject).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  /*
    The no-op arm of `addFolder`. In a local context the daemon project *is* the project, so a folder
    already registered on this machine is not a conflict and must not be registered twice - and the
    dialog still closes, because the state the user asked for is the state they are in.
  */
  it("sends nothing for a folder this machine already holds, and still closes", async () => {
    const { controller, onClose } = mount({ projects: [project("p-1", "cadre", "C:/work/cadre")] });

    // A different spelling of the same folder, so this exercises `claimFor`'s normalization too.
    typePath("c:/work/cadre/");
    fireEvent.click(add());

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  /*
    D8: the picker, never a native OS dialog. The input stays beside it - a pasted path is the fast
    route for anyone who knows where the folder is - so this asserts the picker *fills* the input
    rather than replacing it.
  */
  it("opens the path picker from Browse and takes what it returns", async () => {
    const user = userEvent.setup();
    const { controller } = mount();

    await user.click(screen.getByRole("button", { name: /^Browse$/ }));

    await waitFor(() => expect(controller.browseRoots).toHaveBeenCalledWith("m-1", expect.anything()));
    /*
      No row is clicked, because the tree that draws rows is stood in for here (jsdom renders none of
      them -- see `test-support/path-tree-stub.ts`). The picker opens *on* a folder and selects it,
      which is the behaviour this case is really about: what `Select` hands back to the dialog. The
      rows themselves, and clicking one to change the selection, are covered in
      `e2e/path-picker.spec.ts` where the widget can actually lay out.
    */
    await waitFor(() =>
      expect((screen.getByRole("button", { name: /^Select$/ }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: /^Select$/ }));

    expect((screen.getByLabelText(/project path/i) as HTMLInputElement).value).toBe("/home/me");
    // Selecting a folder is not adding it: the user still has a machine to check and an Add to press.
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("offers no Browse when the roster has no machine to browse", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: stubController() }}><NewLocalProjectDialog onClose={vi.fn()} /></AppProvider>);

    expect((screen.getByRole("button", { name: /^Browse$/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  /*
    The confirm, wired end to end: `addFolder` blocks on a promise, the dialog renders the dialog that
    answers it, and the answer decides whether anything is sent.

    Reached here by giving the store an org tree that claims the folder. That is a state the *switcher*
    does not route to this dialog today - a context with a tree gets `NewOrgProjectDialog` - and the
    wiring is tested anyway for two reasons. A promise nobody resolves is a hang rather than a wrong
    answer, so no other test would catch it; and `AddProjectDialog` is the one add surface whose claim
    sources come from the store rather than from its caller, so it is the one where "the rule applies
    here too" has to be demonstrated rather than assumed.
  */
  it("confirms before moving a folder another project holds, and moves it on accept", async () => {
    const user = userEvent.setup();
    const { controller, onClose } = mount({
      org: {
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
      },
    });

    typePath("C:/work/cadre");
    fireEvent.click(add());

    // Nothing is sent until the answer arrives - which is the whole point of awaiting a dialog.
    expect(await screen.findByText(/already part of cadre/i)).toBeDefined();
    expect(controller.deleteCheckout).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /move it here/i }));

    await waitFor(() => expect(controller.deleteCheckout).toHaveBeenCalledWith("co-1"));
    // The daemon project is re-pointed, not recreated: that is what `addFolder` keeps.
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("sends nothing and stays open when the move is declined", async () => {
    const user = userEvent.setup();
    const { controller, onClose } = mount({
      org: {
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
      },
    });

    typePath("C:/work/cadre");
    fireEvent.click(add());
    await user.click(await screen.findByRole("button", { name: /^Cancel$/ }));

    expect(controller.deleteCheckout).not.toHaveBeenCalled();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    // Still open, still holding the path: declining a move is not a reason to lose the input.
    await waitFor(() => expect((screen.getByLabelText(/project path/i) as HTMLInputElement).value).toBe("C:/work/cadre"));
    expect(onClose).not.toHaveBeenCalled();
  });

  /*
    The same silent no-op machine settings had, by the other door.

    `ProjectRegistry::add` registers a folder's repository root, so a subfolder of a repo that is
    already registered comes back as the project that holds it -- nothing registered, nothing
    changed. Closing on that is a success report for a request that did nothing, and this dialog
    closed on every non-cancelled outcome, so it said nothing at all.
  */
  it("stays open and says which repository swallowed the folder", async () => {
    const { controller, onClose } = mount({ projects: [project("p-1", "repo", "/repo")] });
    controller.addDaemonProject.mockResolvedValueOnce({ projectId: "p-1", path: "/repo" });

    typePath("/repo/packages/client");
    fireEvent.click(add());

    expect((await screen.findByLabelText("add project notice")).textContent).toMatch(
      /\/repo\/packages\/client belongs to repo \(\/repo\), which is already registered\./,
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and names the failure when the add is refused", async () => {
    const { controller, onClose } = mount();
    controller.addDaemonProject.mockRejectedValueOnce(new Error("project.add timeout: /repo"));

    typePath("/repo");
    fireEvent.click(add());

    expect((await screen.findByLabelText("add project error")).textContent).toMatch(/project\.add timeout/);
    expect(onClose).not.toHaveBeenCalled();
  });
});
