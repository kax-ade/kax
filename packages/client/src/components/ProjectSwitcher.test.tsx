import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree, ProjectInfo, WorkspaceRole } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";

/** Only the two calls these tests make are real; the rest of the surface is never reached. */
function stubController(): Controller {
  return {
    addProject: vi.fn(),
    createOrgProject: vi.fn(async () => ({ projectId: "op-new", workspaceId: "w-1", name: "", createdAt: "", checkouts: [] })),
  } as unknown as Controller;
}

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

function mount(store = createSessionStore(), controller = stubController()) {
  render(<AppProvider value={{ store, controller }}><ProjectSwitcher /></AppProvider>);
  return { store, controller };
}

// `activeProjectKey` is persisted, so one test's selection would be the next test's start state.
beforeEach(() => localStorage.clear());

describe("ProjectSwitcher add project", () => {
  it("offers Add project below the project entries, behind a separator", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    mount(store);

    await user.click(screen.getByLabelText("active project"));

    const items = screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"));
    expect(items).toEqual(["select project cadre", "add project"]);
    expect(screen.getByRole("separator")).toBeDefined();
  });

  // The menu is the only entry point now, so it must open with nothing registered - otherwise a
  // fresh install has no way to register a first project.
  it("opens with no projects at all", async () => {
    const user = userEvent.setup();
    mount();

    const trigger = screen.getByLabelText("active project");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    await user.click(trigger);

    expect(screen.getByRole("menuitem", { name: "add project" })).toBeDefined();
  });

  it("local context: picks a machine, takes a path and calls addProject", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-1", name: "dev-box", capabilities: ["claude"], online: true, lastSeenAt: "2026-06-24T10:00:00Z" },
    ]);
    const { controller } = mount(store);

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByRole("menuitem", { name: "add project" }));

    await user.click(await screen.findByLabelText(/project machine/i));
    await user.click(await screen.findByRole("option", { name: "dev-box" }));
    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    expect(controller.addProject).toHaveBeenCalledWith("m-1", "/repo");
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

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByRole("menuitem", { name: "add project" }));
    await user.click(await screen.findByLabelText(/project machine/i));
    expect(await screen.findAllByRole("option")).toHaveLength(1);
    await user.keyboard("{Escape}");

    fireEvent.change(screen.getByLabelText(/project path/i), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    expect(controller.addProject).toHaveBeenCalledWith("local", "/repo");
  });

  it("local context: Add is disabled while the store has no machines", async () => {
    const user = userEvent.setup();
    const { controller } = mount();

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByRole("menuitem", { name: "add project" }));
    fireEvent.change(await screen.findByLabelText(/project path/i), { target: { value: "/repo" } });
    const add = screen.getByRole("button", { name: /^Add$/ });

    expect(add.hasAttribute("disabled")).toBe(true);
    fireEvent.click(add);
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  // With an org tree a project is a workspace record, not a directory: no machine, no path.
  it("org context: names a project and calls createOrgProject for the active workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setOrgTree(orgTree());
    store.getState().setActiveScope({ contextId: "local", workspaceId: "w-2" });
    const { controller } = mount(store);

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByRole("menuitem", { name: "add project" }));

    expect(screen.queryByLabelText(/project machine/i)).toBeNull();
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-2", "Ingest");
    expect(controller.addProject).not.toHaveBeenCalled();
  });

  it("org context: falls back to the tree's first workspace when none is pinned", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setOrgTree(orgTree());
    const { controller } = mount(store);

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByRole("menuitem", { name: "add project" }));
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-1", "Ingest");
  });

  // The org tree arrives from the relay and can land while the dialog is open. The target is
  // snapshotted when the item is chosen, so a tree that re-points or revokes the active workspace
  // mid-edit cannot silently redirect the submit or yank the dialog away.
  it("org context: keeps the workspace it was opened for when the tree changes under it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setOrgTree(orgTree());
    store.getState().setActiveScope({ contextId: "local", workspaceId: "w-2" });
    const { controller } = mount(store);

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByRole("menuitem", { name: "add project" }));
    await user.type(await screen.findByLabelText(/project name/i), "Ingest");

    // A fresh tree lands: the active workspace is gone, and the fallback is read-only.
    act(() => {
      store.getState().setOrgTree({
        workspaces: [{ workspaceId: "w-1", name: "Core", role: "viewer", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
      });
    });

    expect(screen.getByLabelText(/project name/i)).toBeDefined();
    await user.click(screen.getByRole("button", { name: /^Create$/ }));

    expect(controller.createOrgProject).toHaveBeenCalledWith("w-2", "Ingest");
  });

  // A viewer cannot create a project, so the item is absent rather than present and failing.
  it("org context: hides Add project when the active workspace is read-only", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setOrgTree(orgTree("viewer"));
    mount(store);

    await user.click(screen.getByLabelText("active project"));

    expect(screen.queryByRole("menuitem", { name: "add project" })).toBeNull();
  });
});
