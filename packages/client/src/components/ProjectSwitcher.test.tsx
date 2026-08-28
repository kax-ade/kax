import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgProjectNode, OrgTree, ProjectInfo, WorkspaceRole } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext } from "../store/context.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";

/**
 * Only the calls these tests make are real; the rest of the surface is never reached.
 *
 * `addDaemonProject`, not `addProject`: the local dialog registers the folder through `addFolder`
 * now (design 2026-08-21 D13), which awaits the daemon's answer rather than firing a command at it.
 * `addProject` is kept on the stub so the assertions that the *old* route is not taken can still be
 * made - a dialog that fell back to it would otherwise look like a pass.
 */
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

const cadreProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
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

function orgTree(role: WorkspaceRole = "owner"): OrgTree {
  return {
    workspaces: [
      { workspaceId: "w-1", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
      { workspaceId: "w-2", name: "Side", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
    ],
  };
}

/**
 * A real relay context, because "which flow is this" is keyed on the active context's kind. Seeding
 * an org tree onto the *local* context - which an earlier version of these tests did - describes a
 * state the app cannot reach, and hid the case where a relay context has no tree yet.
 */
function seedRelayContext(
  store: ReturnType<typeof createSessionStore>,
  org: OrgTree | undefined,
  workspaceId?: string,
) {
  const server = {
    serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
  };
  // Keyed by the server, with the relay as a field of the context - the shape `ensureContextForServer` builds.
  const context = emptyContext("relay", SERVER_ID);
  context.relayUrl = RELAY_URL;
  context.identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey, displayName: server.displayName };
  context.org = org;
  store.getState().addServer(server);
  store.getState().upsertContext(context);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId });
}

function mount(store = createSessionStore(), controller = stubController()) {
  render(<AppProvider value={{ store, controller }}><ProjectSwitcher /></AppProvider>);
  return { store, controller };
}

async function openAddProject(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByLabelText("active workspace"));
  await user.click(screen.getByRole("menuitem", { name: "add project" }));
}

// `activeProjectKey` is persisted, so one test's selection would be the next test's start state.
beforeEach(() => localStorage.clear());

describe("ProjectSwitcher add project", () => {
  // Behaviour, not DOM composition: the item must sit after the project entries and be reachable
  // from the keyboard. Asserting the exact menuitem array instead breaks on any harmless addition
  // while proving nothing about reachability.
  it("puts Add project after the entries, reachable by keyboard", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    mount(store);

    screen.getByLabelText("active workspace").focus();
    await user.keyboard("{Enter}");
    // One entry, then Project settings, then Workspace settings, then Add project. Invite people is
    // not in the way here: this is a local context, which has no workspace to invite anybody to.
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "add project" }));
    // Spec §10.3: a distinct item, separated from the entries above it.
    expect(screen.getAllByRole("separator").length).toBeGreaterThan(0);

    await user.keyboard("{Enter}");

    expect(await screen.findByRole("dialog")).toBeDefined();
  });

  // The menu is the only entry point now, so it must open with nothing registered - otherwise a
  // fresh install has no way to register a first project.
  it("opens with no projects at all", async () => {
    const user = userEvent.setup();
    mount();

    const trigger = screen.getByLabelText("active workspace");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    await user.click(trigger);

    expect(screen.getByRole("menuitem", { name: "add project" })).toBeDefined();
  });

  it("local context: picks a machine, takes a path and registers the folder", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    // Awaited, unlike before: the submit goes through `addFolder`, which asks the daemon and waits.
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/repo"));
    // And not by the old fire-and-forget route, which would bypass the claim check entirely.
    expect(controller.addProject).not.toHaveBeenCalled();
    expect(controller.createOrgProject).not.toHaveBeenCalled();
  });

  // §4.2.2: one SelectItem per store machine, none hard-coded, and the first is the default.
  it("local context: defaults to the synthesized local machine and offers only store machines", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    const { controller } = mount(store);

    await openAddProject(user);
    await user.click(await screen.findByLabelText(/project machine/i));
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    await user.keyboard("{Escape}");

    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("local", "/repo"));
  });

  it("local context: Add is disabled while the store has no machines", async () => {
    const user = userEvent.setup();
    const { controller } = mount();

    await openAddProject(user);
    fireEvent.change(await screen.findByLabelText(/project path/i), { target: { value: "/repo" } });
    const add = screen.getByRole("button", { name: /^Add$/ });

    expect(add.hasAttribute("disabled")).toBe(true);
    fireEvent.click(add);
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  // An empty or whitespace-only path used to dispatch and close, so nothing could ever surface the
  // failure. Blocked at the button now, and trimmed on the way out.
  it("local context: refuses an empty or whitespace-only path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
    const { controller } = mount(store);

    await openAddProject(user);
    expect((await screen.findByRole("button", { name: /^Add$/ })).hasAttribute("disabled")).toBe(true);

    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: /^Add$/ }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.addProject).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "  /repo  " } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("local", "/repo"));
  });

  // The old row re-derived the machine every render and fell back to `machines[0]`, so a roster
  // refresh that dropped the chosen machine silently re-addressed the submit.
  it("local context: refuses to fall back when the chosen machine disappears", async () => {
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

    const add = screen.getByRole("button", { name: /^Add$/ });
    expect(add.hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("add project error").textContent).toMatch(/laptop is no longer connected/i);
    fireEvent.click(add);
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  // Mode is keyed on the active context, not on "is there a tree". A local context that somehow
  // holds a tree is still local, and must not dispatch createOrgProject.
  it("local context: stays local even when a stale org tree is present", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
    store.getState().setOrgTree(orgTree());
    const { controller } = mount(store);

    await openAddProject(user);

    expect(await screen.findByLabelText(/project machine/i)).toBeDefined();
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("local", "/repo"));
    expect(controller.createOrgProject).not.toHaveBeenCalled();
  });

  // The tree is fetched asynchronously and cleared on a failed fetch, so a relay context with no
  // tree is a real state - and reading it as local dispatched project.add at a relay machine.
  it("relay context: offers the action inert until the workspace tree arrives", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "" }]);
    seedRelayContext(store, undefined);
    const { controller } = mount(store);

    await user.click(screen.getByLabelText("active workspace"));
    const item = screen.getByRole("menuitem", { name: "add project" });
    expect(item.getAttribute("data-disabled")).not.toBeNull();
    expect(item.textContent).toMatch(/loading workspaces/i);

    await user.click(item);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.addProject).not.toHaveBeenCalled();
    expect(controller.createOrgProject).not.toHaveBeenCalled();
  });

  // With an org tree a project is a workspace record, not a directory: no machine, no path.
  it("relay context: names a project and calls createOrgProject for the active workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    const { controller } = mount(store);

    await openAddProject(user);

    expect(screen.queryByLabelText(/project machine/i)).toBeNull();
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-2", "Ingest");
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("relay context: falls back to the tree's first workspace only when none is selected", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree());
    const { controller } = mount(store);

    await openAddProject(user);
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-1", "Ingest");
  });

  // "Nothing selected" and "the selection is gone" are not the same thing. Creating in an
  // unrelated workspace because the chosen one vanished is worse than not offering the action.
  it("relay context: hides Add project when the selected workspace is absent from the tree", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-gone");
    mount(store);

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.queryByRole("menuitem", { name: "add project" })).toBeNull();
  });

  // A viewer cannot create a project, so the item is absent rather than present and failing.
  it("relay context: hides Add project when the active workspace is read-only", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree("viewer"));
    mount(store);

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.queryByRole("menuitem", { name: "add project" })).toBeNull();
  });

  // The org tree arrives from the relay and can land while the dialog is open. The target is
  // snapshotted when the item is chosen, so a tree that re-points or revokes the active workspace
  // mid-edit cannot silently redirect the submit or yank the dialog away.
  it("relay context: keeps the workspace it was opened for when the tree changes under it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    const { controller } = mount(store);

    await openAddProject(user);
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");

    // A fresh tree lands: the workspace that was open is gone, and what is left is read-only.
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

  // An abandoned create that resolves late used to call the *current* onClose and close whichever
  // dialog had replaced it.
  it("relay context: a late create from an abandoned dialog cannot close the next one", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    let settleFirst: (() => void) | undefined;
    const createOrgProject = vi.fn(async (): Promise<OrgProjectNode> => {
      if (!settleFirst) await new Promise<void>((resolve) => { settleFirst = resolve; });
      return { projectId: "op", workspaceId: "w-2", name: "", createdAt: "", checkouts: [] };
    });
    mount(store, stubController(createOrgProject));

    // First opening: start a create, then abandon it.
    await openAddProject(user);
    await user.type(await screen.findByLabelText(/project name/i), "First");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));
    await waitFor(() => expect(settleFirst).toBeDefined());
    await user.click(screen.getByRole("button", { name: /^Cancel$/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Second opening, then the first create finally resolves.
    await openAddProject(user);
    const reopened = await screen.findByLabelText(/project name/i);
    // Fresh state, not the abandoned attempt's text.
    expect((reopened as HTMLInputElement).value).toBe("");

    await act(async () => { settleFirst!(); await Promise.resolve(); });

    expect(screen.getByRole("dialog")).toBeDefined();
  });

  /*
    Project settings, which is the switcher's job for the same reason every other project-level
    action is: this menu is where they live.

    The item is offered whenever there is a project to configure, **including a local folder**, whose
    one page explains why it has no name of its own. Gating it on a relay project would leave the
    local case with a settings surface that exists and cannot be reached, and a reader with no answer
    to "why can I not rename this".

    Held outside the menu content, like every other dialog here: Radix unmounts that content the
    moment an item is selected, so state owned inside it dies in the same tick it is set.
  */
  it("opens project settings for the active project, seeded with its name", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    mount(store);

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByRole("menuitem", { name: "project settings" }));

    const nav = await screen.findByLabelText("project settings sections");
    expect(nav.textContent).toContain("cadre");
    expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("cadre");
  });

  /*
    The rename, end to end through the model the whole window reads.

    Mounting the modal alone cannot prove this. `renameOrgProject` refetches the org tree and nothing
    else -- there is no local patch anywhere -- so "the new name appears" is a claim about
    `useChatListModel` re-deriving `entries`/`active` from the store, and about every label being
    taken from that entry rather than kept beside it. The stub therefore does what the real controller
    does (write, then land a fresh tree) and the assertion is on the switcher's own subtitle, which
    the settings page never touches.
  */
  it("relay context: a rename reaches the switcher's own label", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const withProject = (name: string): OrgTree => ({
      workspaces: [{
        workspaceId: "w-1", name: "Core", role: "owner", createdAt: "2026-06-25T00:00:00.000Z",
        projects: [{ projectId: "op-1", workspaceId: "w-1", name, createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] }],
      }],
    });
    seedRelayContext(store, withProject("cadre"), "w-1");
    const renameOrgProject = vi.fn(async (projectId: string, name: string) => {
      // What `refreshOrgTree` does after the relay answers, and the only thing that does.
      act(() => { store.getState().setOrgTree(withProject(name), SERVER_ID); });
    });
    mount(store, { ...stubController(), renameOrgProject } as unknown as Controller);

    // The project *is* the trigger's line now, so a rename is visible without opening anything.
    expect(screen.getByLabelText("active workspace").textContent).toContain("cadre");

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByRole("menuitem", { name: "project settings" }));
    const field = await screen.findByLabelText("project name");
    await user.clear(field);
    await user.type(field, "Ledger");
    await user.click(screen.getByLabelText("rename project"));

    await waitFor(() => expect(renameOrgProject).toHaveBeenCalledWith("op-1", "Ledger"));
    await waitFor(() => expect(screen.getByLabelText("active workspace").textContent).toContain("Ledger"));
    // And the page that did it agrees, from the same entry rather than from what was typed.
    expect(screen.getByLabelText("project settings sections").textContent).toContain("Ledger");
  });

  it("offers no project settings when there is no project", async () => {
    const user = userEvent.setup();
    mount();

    await user.click(screen.getByLabelText("active workspace"));
    expect(screen.queryByRole("menuitem", { name: "project settings" })).toBeNull();
  });

  // The dialog opens from a dropdown item that unmounts in the same tick, so Radix's focus restore
  // aims at a removed node and can drop focus on <body>.
  it("returns focus to the switcher trigger when the dialog closes", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
    mount(store);

    await openAddProject(user);
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: /^Cancel$/ }));

    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("active workspace")));
  });
});
