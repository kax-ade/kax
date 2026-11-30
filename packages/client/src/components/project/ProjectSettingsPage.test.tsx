import type { OrgTree, ProjectInfo, WorkspaceRole } from "@cadre/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { emptyContext } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";
import { RelayOrgError } from "../../relay/org.js";
import { createSessionStore } from "../../store/store.js";
import { ORG_PROJECT_PREFIX, type ProjectEntry } from "../session-list.js";
import { ProjectEditPanel, ProjectSettingsPage } from "./ProjectSettingsPage.js";
import { getWorkspaceDialog, openProjectSettings, resetWorkspacePage, type ProjectSettingsRoute } from "../workspacePages/route.js";

/**
 * The edit-project panel's name field (it was the project-settings dialog's one page).
 *
 * The cases are about the three things a rename box can get wrong and a screenshot cannot show: what
 * it sends, what it refuses to send, and what it does with the answer.
 *
 * The entry is a prop rather than something this component looks up, so these cases hand it one
 * directly -- which is also the shape the switcher uses: it re-derives `active` from
 * `useChatListModel` on every store change, so the name here can never be a stale copy.
 */

const RELAY_URL = "wss://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

/** A relay project entry, as `indexOrg` builds one. */
function orgEntry(name = "cadre"): ProjectEntry {
  return {
    key: `${ORG_PROJECT_PREFIX}op-1`,
    name,
    path: "C:/work/cadre",
    kind: "registered",
    sessionCount: 0,
    checkouts: [],
    orgProject: { projectId: "op-1", workspaceId: "w-1", name, createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] },
    health: "ok",
  };
}

/** A folder somebody's sessions are running in that no relay project claims. */
function inferredEntry(): ProjectEntry {
  return {
    key: "cwd:C:/work/scratch",
    name: "scratch",
    path: "C:/work/scratch",
    kind: "inferred",
    sessionCount: 2,
    checkouts: [],
    health: "ok",
  };
}

function orgTree(role: WorkspaceRole): OrgTree {
  return {
    workspaces: [{ workspaceId: "w-1", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
  };
}

function stubController(renameOrgProject?: Controller["renameOrgProject"]): Controller {
  return { renameOrgProject: renameOrgProject ?? vi.fn(async () => {}) } as unknown as Controller;
}

function mount(entry: ProjectEntry, controller = stubController(), role: WorkspaceRole = "owner") {
  const store = createSessionStore();
  store.getState().addServer({
    serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
  });
  const context = emptyContext("relay", SERVER_ID);
  context.relayUrl = RELAY_URL;
  context.identity = { userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me" };
  context.org = orgTree(role);
  store.getState().upsertContext(context);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "w-1" });

  const view = render(
    <AppProvider value={{ store, controller }}>
      <ProjectEditPanel entry={entry} machineId={undefined} machineName={undefined} section="general" onSection={() => {}} />
    </AppProvider>,
  );
  return { store, controller, view };
}

describe("the edit-project panel: the name", () => {
  it("renames the project through the relay", async () => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name") as HTMLInputElement;
    expect(field.value).toBe("cadre");
    await userEvent.clear(field);
    await userEvent.type(field, "Ledger");
    await userEvent.click(screen.getByLabelText("rename project"));

    await waitFor(() => expect(rename).toHaveBeenCalledWith("op-1", "Ledger"));
    expect(await screen.findByText("Renamed.")).toBeTruthy();
  });

  /*
    A colleague's rename, landing under a form nobody has touched.

    The org tree is refetched on any `org` event, so `entry.name` can change while this page is open.
    An untouched field has to follow it -- otherwise the rail says "Ledger", the box still says
    "cadre", and `changed` is true *without anybody having typed*: the next click on Rename silently
    puts the old name back over theirs.
  */
  it("follows a rename that lands under an untouched field", async () => {
    const { view, store, controller } = mount(orgEntry(), stubController());
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectEditPanel entry={orgEntry("Ledger")} machineId={undefined} machineName={undefined} section="general" onSection={() => {}} />
      </AppProvider>,
    );

    await waitFor(() => expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("Ledger"));
    // And there is nothing to submit, so the revert cannot even be reached by accident.
    expect((screen.getByLabelText("rename project") as HTMLButtonElement).disabled).toBe(true);
  });

  /*
    The other half of the same rule, and the reason it cannot simply re-seed on every `entry.name`:
    a rename landing while somebody is *mid-edit* must not wipe what they are typing.
  */
  it("keeps a half-typed name when a rename lands underneath it", async () => {
    const { view, store, controller } = mount(orgEntry(), stubController());
    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    await userEvent.type(field, "Mine");

    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectEditPanel entry={orgEntry("Theirs")} machineId={undefined} machineName={undefined} section="general" onSection={() => {}} />
      </AppProvider>,
    );

    expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("Mine");
    expect(screen.getByLabelText("project settings sections").textContent).toContain("Theirs");
  });

  /*
    Trimmed, not sent raw. The relay's `min(1)` is not a trim -- `"  "` is a name it would store --
    so the whitespace rule is this control's, and a padded name must reach the wire without its
    padding rather than as a project called " Ledger ".
  */
  it("sends the trimmed name", async () => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    await userEvent.type(field, "  Ledger  ");
    await userEvent.click(screen.getByLabelText("rename project"));

    await waitFor(() => expect(rename).toHaveBeenCalledWith("op-1", "Ledger"));
  });

  it.each([
    ["an empty name", ""],
    ["a name that is only whitespace", "   "],
    ["the name it already has", "cadre"],
  ])("refuses to send %s", async (_label, typed) => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    if (typed) await userEvent.type(field, typed);

    const button = screen.getByLabelText("rename project") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEvent.click(button);
    expect(rename).not.toHaveBeenCalled();
  });

  /*
    The relay's gate is `canManageProject`, which the org tree cannot fully answer -- so the control
    is offered and disabled with the reason on it, rather than hidden. A member who cannot see that
    renaming exists has no way to know what to ask for.
  */
  it("disables the rename for a member, with the reason on the control", async () => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename), "member");

    expect((screen.getByLabelText("project name") as HTMLInputElement).disabled).toBe(true);
    const button = screen.getByLabelText("rename project") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // The reason is on screen and linked to the control, not only in a title a disabled button cannot show.
    const why = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(why?.textContent ?? "").toMatch(/rename/i);
    expect(rename).not.toHaveBeenCalled();
  });

  it("reports a relay refusal instead of claiming it was renamed", async () => {
    const rename = vi.fn(async () => { throw new Error("rename project failed (401): unauthorized"); });
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    await userEvent.type(field, "Ledger");
    await userEvent.click(screen.getByLabelText("rename project"));

    const notice = await screen.findByLabelText("rename project error");
    expect(notice.textContent ?? "").toMatch(/may not/i);
    expect(screen.queryByText("Renamed.")).toBeNull();
  });

  /*
    A folder no relay project claims has no stored name -- it is called after its directory. The page
    has to say so, because a disabled field with no sentence beside it reads as a bug.
  */
  it("explains why a folder with no relay row cannot be renamed", () => {
    const rename = vi.fn(async () => {});
    mount(inferredEntry(), stubController(rename));

    expect((screen.getByLabelText("project name") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("rename project") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText("project settings unnamed")).toBeTruthy();
  });
});

function daemonProject(projectId: string, machineId: string, path: string, parentProjectId?: string): ProjectInfo {
  return {
    projectId,
    machineId,
    name: path.split("/").pop() ?? path,
    path,
    ...(parentProjectId === undefined ? {} : { parentProjectId }),
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
  };
}

/** A workspace project checked out on two machines: resolved on `m-1`, not yet registered on `m-2`. */
function spannedEntry(): ProjectEntry {
  const createdAt = "2026-06-25T00:00:00.000Z";
  return {
    key: `${ORG_PROJECT_PREFIX}op-1`,
    name: "cadre",
    path: "C:/work/cadre",
    kind: "registered",
    sessionCount: 0,
    checkouts: [{
      project: daemonProject("d-1", "m-1", "C:/work/cadre"),
      checkout: { checkoutId: "co-1", projectId: "op-1", machineId: "m-1", path: "C:/work/cadre", daemonProjectId: "d-1", createdAt },
    }],
    orgProject: {
      projectId: "op-1",
      workspaceId: "w-1",
      name: "cadre",
      createdAt,
      checkouts: [
        { checkoutId: "co-1", projectId: "op-1", machineId: "m-1", path: "C:/work/cadre", daemonProjectId: "d-1", createdAt },
        { checkoutId: "co-2", projectId: "op-1", machineId: "m-2", path: "D:/work/cadre", daemonProjectId: null, createdAt },
      ],
    },
    health: "ok",
  };
}

function folderController() {
  const stub = {
    listProjectMembers: vi.fn(async () => []),
    listWorkspaceMembers: vi.fn(async () => []),
    renameOrgProject: vi.fn(async () => {}),
    removeProject: vi.fn(),
    removeDaemonProject: vi.fn(async (_projectId: string) => {}),
    deleteOrgProject: vi.fn(async (_projectId: string) => {}),
    deleteCheckout: vi.fn(async () => {}),
    addDaemonProject: vi.fn(async (_machineId: string, path: string, parentProjectId?: string) => ({
      projectId: `d:${path}`,
      path,
      ...(parentProjectId === undefined ? {} : { parentProjectId }),
    })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-new" })),
  };
  return stub as unknown as Controller & typeof stub;
}

/**
 * The folders half of the panel: where the project is, on this machine and every other.
 *
 * What the dialog it replaced could not do at all -- it had a name field and a worktree list, and the
 * folders were edited from three other surfaces, none of which could show a project's other machines.
 */
describe("the edit-project panel: folders", () => {
  function mountFolders(entry: ProjectEntry, controller = folderController()) {
    const { store, view } = mount(entry, controller);
    store.getState().setMachines([
      { machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-2", name: "laptop", capabilities: [], online: false, lastSeenAt: "" },
    ]);
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectEditPanel entry={entry} machineId="m-1" machineName="studio" section="folders" onSection={() => {}} />
      </AppProvider>,
    );
    return { store, controller };
  }

  it("lists this machine's folders, then every other machine's under its name, read-only", async () => {
    mountFolders(spannedEntry());

    const here = screen.getByRole("list", { name: "folders on this machine" });
    expect(within(here).getByText("C:/work/cadre")).toBeTruthy();
    expect(await within(here).findByRole("button", { name: "remove C:/work/cadre from this machine" })).toBeTruthy();

    // The laptop's checkout is listed although the laptop never registered it: the relay's row is
    // enough to say the project is there.
    const laptop = screen.getByRole("group", { name: "folders on laptop" });
    expect(within(laptop).getByText("D:/work/cadre")).toBeTruthy();
    expect(within(laptop).getByText("offline")).toBeTruthy();
    expect(within(laptop).queryByRole("button")).toBeNull();
  });

  // A viewer may not write the relay's checkout rows, so the daemon half is not offered either.
  it("offers a workspace viewer no way to add or remove a folder", () => {
    const controller = folderController();
    const { store, view } = mount(spannedEntry(), controller, "viewer");
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectEditPanel entry={spannedEntry()} machineId="m-1" machineName="studio" section="folders" onSection={() => {}} />
      </AppProvider>,
    );

    expect(within(screen.getByRole("list", { name: "folders on this machine" })).queryByRole("button")).toBeNull();
    expect(screen.queryByLabelText("project path")).toBeNull();
  });

  it("removes a folder on this machine from both records: the daemon's and the relay's", async () => {
    const { controller } = mountFolders(spannedEntry());

    fireEvent.click(await screen.findByRole("button", { name: "remove C:/work/cadre from this machine" }));

    expect(controller.removeProject).toHaveBeenCalledWith("d-1");
    await waitFor(() => expect(controller.deleteCheckout).toHaveBeenCalledWith("co-1"));
  });

  it("adds a typed folder on this machine as a checkout of the workspace project", async () => {
    const { controller } = mountFolders(spannedEntry());

    fireEvent.change(await screen.findByLabelText("project path"), { target: { value: "C:/work/cadre-docs" } });
    fireEvent.click(screen.getByRole("button", { name: "Add folder" }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "C:/work/cadre-docs"));
    await waitFor(() => expect(controller.createCheckout).toHaveBeenCalledWith("op-1", {
      machineId: "m-1", path: "C:/work/cadre-docs", daemonProjectId: "d:C:/work/cadre-docs",
    }));
    expect(await screen.findByText(/Added C:\/work\/cadre-docs to cadre/)).toBeTruthy();
  });
});

/**
 * The page around the panel: which project a route names, followed across the key changes the
 * panel's own edits cause.
 */
describe("the edit-project page", () => {
  function mountLocal(projects: ProjectInfo[]) {
    resetWorkspacePage();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    store.getState().applyEvent({ type: "project.list.result", projects });
    openProjectSettings({ entryKey: "p-root", projectName: "root", section: "folders" });
    const controller = folderController();
    const view = render(
      <AppProvider value={{ store, controller }}>
        <ProjectSettingsPage route={getWorkspaceDialog() as ProjectSettingsRoute} />
      </AppProvider>,
    );
    return { store, controller, view };
  }

  it("files a folder added to a local project under the project's root", async () => {
    const { controller } = mountLocal([daemonProject("p-root", "m-1", "/work/root")]);

    fireEvent.change(screen.getByLabelText("project path"), { target: { value: "/work/docs" } });
    fireEvent.click(screen.getByRole("button", { name: "Add folder" }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/work/docs", "p-root"));
  });

  /*
    Removing a local project's root re-keys it: the daemon promotes the next folder to be the root
    (\`ProjectRegistry::remove\`), so the entry the route named is gone and another holds the rest. The
    panel follows it rather than telling the reader the project they are editing no longer exists.
  */
  it("follows the project when removing its root folder re-keys it", () => {
    const { store } = mountLocal([
      daemonProject("p-root", "m-1", "/work/root"),
      daemonProject("p-docs", "m-1", "/work/docs", "p-root"),
    ]);
    expect(within(screen.getByRole("list", { name: "folders on this machine" })).getAllByRole("listitem")).toHaveLength(2);

    act(() => {
      store.getState().applyEvent({ type: "project.list.result", projects: [daemonProject("p-docs", "m-1", "/work/docs")] });
    });

    const here = screen.getByRole("list", { name: "folders on this machine" });
    expect(within(here).getByText("/work/docs")).toBeTruthy();
    expect(screen.queryByText(/is no longer a project here/)).toBeNull();
  });

  /*
    A workspace project is keyed by its relay id, which nothing in the panel changes. When it goes,
    following one of its folders would land on whichever other project holds that folder now -- and
    the next edit would be made to a project the reader never opened.
  */
  it("does not follow a deleted workspace project to another project holding its folder", () => {
    resetWorkspacePage();
    const store = createSessionStore();
    store.getState().addServer({
      serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
    });
    const context = emptyContext("relay", SERVER_ID);
    context.relayUrl = RELAY_URL;
    context.identity = { userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me" };
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "w-1" });
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    store.getState().applyEvent({ type: "project.list.result", projects: [daemonProject("d-1", "m-1", "C:/work/cadre")] });
    const createdAt = "2026-06-25T00:00:00.000Z";
    const checkout = (projectId: string) => ({
      checkoutId: `co-${projectId}`, projectId, machineId: "m-1", path: "C:/work/cadre", daemonProjectId: "d-1", createdAt,
    });
    const tree = (projects: { id: string; name: string }[]): OrgTree => ({
      workspaces: [{
        workspaceId: "w-1", name: "Core", role: "owner", createdAt,
        projects: projects.map(({ id, name }) => ({ projectId: id, workspaceId: "w-1", name, createdAt, checkouts: [checkout(id)] })),
      }],
    });
    store.getState().setOrgTree(tree([{ id: "op-1", name: "cadre" }]), SERVER_ID);
    openProjectSettings({ entryKey: `${ORG_PROJECT_PREFIX}op-1`, projectName: "cadre" });
    render(
      <AppProvider value={{ store, controller: folderController() }}>
        <ProjectSettingsPage route={getWorkspaceDialog() as ProjectSettingsRoute} />
      </AppProvider>,
    );
    expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("cadre");

    act(() => { store.getState().setOrgTree(tree([{ id: "op-2", name: "other" }]), SERVER_ID); });

    expect(screen.getByText(/cadre is no longer a project here/)).toBeTruthy();
    expect(screen.queryByLabelText("project name")).toBeNull();
  });

  /*
    A project whose only folder was moved into another project (from another surface) is gone; the
    project now holding that folder is somebody else's, and the panel must not quietly become it.
  */
  it("does not follow a folder moved into another local project", () => {
    const { store } = mountLocal([
      daemonProject("p-root", "m-1", "/work/root"),
      daemonProject("p-other", "m-1", "/work/other"),
    ]);

    act(() => {
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [daemonProject("p-other", "m-1", "/work/other"), daemonProject("p-root", "m-1", "/work/root", "p-other")],
      });
    });

    expect(screen.getByText(/root is no longer a project here/)).toBeTruthy();
  });

  it("says so when the project really has gone", () => {
    const { store } = mountLocal([daemonProject("p-root", "m-1", "/work/root")]);

    act(() => {
      store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project: daemonProject("p-root", "m-1", "/work/root") });
    });

    expect(screen.getByText(/root is no longer a project here/)).toBeTruthy();
  });
});

/**
 * Taking a folder out of its project, beside removing it from the machine. The two used to be one
 * button, so taking a folder out of a project made the machine forget it.
 */
describe("the edit-project panel: taking a folder out of its project", () => {
  function mountLocalPanel(projects: ProjectInfo[]) {
    resetWorkspacePage();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    store.getState().applyEvent({ type: "project.list.result", projects });
    openProjectSettings({ entryKey: "p-root", projectName: "root", section: "folders" });
    const controller = folderController();
    render(
      <AppProvider value={{ store, controller }}>
        <ProjectSettingsPage route={getWorkspaceDialog() as ProjectSettingsRoute} />
      </AppProvider>,
    );
    return { store, controller };
  }

  it("retracts only a workspace folder's checkout, and leaves the machine's record alone", async () => {
    const controller = folderController();
    const { store, view } = mount(spannedEntry(), controller);
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectEditPanel entry={spannedEntry()} machineId="m-1" machineName="studio" section="folders" onSection={() => {}} />
      </AppProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "take C:/work/cadre out of the project" }));

    await waitFor(() => expect(controller.deleteCheckout).toHaveBeenCalledWith("co-1"));
    expect(controller.removeProject).not.toHaveBeenCalled();
    expect(controller.removeDaemonProject).not.toHaveBeenCalled();
    expect(await screen.findByText("C:/work/cadre is no longer in cadre. It is still registered on this machine.")).toBeTruthy();
  });

  /*
    A checkout this machine never registered: the relay row is its whole record, so its one control is
    the unfile, and the notice must not claim a registration that does not exist. Found by review.
  */
  it("takes a checkout-only folder out without claiming it is still on the machine", async () => {
    const createdAt = "2026-06-25T00:00:00.000Z";
    const checkoutOnly: ProjectEntry = {
      ...spannedEntry(),
      checkouts: [],
      orgProject: {
        projectId: "op-1", workspaceId: "w-1", name: "cadre", createdAt,
        checkouts: [{ checkoutId: "co-1", projectId: "op-1", machineId: "m-1", path: "C:/work/cadre", daemonProjectId: null, createdAt }],
      },
    };
    const controller = folderController();
    const { store, view } = mount(checkoutOnly, controller);
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectEditPanel entry={checkoutOnly} machineId="m-1" machineName="studio" section="folders" onSection={() => {}} />
      </AppProvider>,
    );
    const here = screen.getByRole("list", { name: "folders on this machine" });
    expect(within(here).queryByRole("button", { name: /from this machine/ })).toBeNull();

    fireEvent.click(await within(here).findByRole("button", { name: "take C:/work/cadre out of the project" }));

    await waitFor(() => expect(controller.deleteCheckout).toHaveBeenCalledWith("co-1"));
    expect(await screen.findByText("C:/work/cadre is no longer in cadre.")).toBeTruthy();
  });

  /*
    The removal landed and the re-registration did not: the folder is off the machine now, and its row
    has just disappeared. The error says so, and how to put it back. Found by review.
  */
  it("says a local folder is off the machine when it could not be registered again", async () => {
    const { controller } = mountLocalPanel([
      daemonProject("p-root", "m-1", "/work/root"),
      daemonProject("p-docs", "m-1", "/work/docs", "p-root"),
    ]);
    controller.addDaemonProject.mockRejectedValueOnce(new Error("no connection to this machine"));

    fireEvent.click(screen.getByRole("button", { name: "take /work/docs out of the project" }));

    expect(await screen.findByText(
      "/work/docs was removed from the project but could not be registered on this machine again: no connection to this machine. Add it again with Add folder.",
    )).toBeTruthy();
  });

  /*
    A local folder is filed by the daemon's `parentProjectId`, which the registry cannot clear -- so it
    is removed and registered again with **no parent**, and only once the removal has landed.
  */
  it("makes a local project's filed folder a project of its own", async () => {
    const { controller } = mountLocalPanel([
      daemonProject("p-root", "m-1", "/work/root"),
      daemonProject("p-docs", "m-1", "/work/docs", "p-root"),
    ]);

    fireEvent.click(screen.getByRole("button", { name: "take /work/docs out of the project" }));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/work/docs"));
    expect(controller.removeDaemonProject).toHaveBeenCalledWith("p-docs");
    expect(controller.removeDaemonProject.mock.invocationCallOrder[0])
      .toBeLessThan(controller.addDaemonProject.mock.invocationCallOrder[0]!);
    expect(controller.removeProject).not.toHaveBeenCalled();
    expect(await screen.findByText("/work/docs is a project of its own now.")).toBeTruthy();
  });

  // The only folder of a local project *is* the project: taking it out would leave it where it is.
  it("offers no way to take the only folder of a local project out of it", () => {
    mountLocalPanel([daemonProject("p-root", "m-1", "/work/root")]);
    const here = screen.getByRole("list", { name: "folders on this machine" });
    expect(within(here).queryByRole("button", { name: /out of the project/ })).toBeNull();
    expect(within(here).getByRole("button", { name: "remove /work/root from this machine" })).toBeTruthy();
  });

  it("says why a local folder could not be taken out, and does not re-register it", async () => {
    const { controller } = mountLocalPanel([
      daemonProject("p-root", "m-1", "/work/root"),
      daemonProject("p-docs", "m-1", "/work/docs", "p-root"),
    ]);
    controller.removeDaemonProject.mockRejectedValueOnce(new Error("only the machine's owner can change its projects"));

    fireEvent.click(screen.getByRole("button", { name: "take /work/docs out of the project" }));

    expect(await screen.findByText(/Could not take \/work\/docs out of the project: only the machine's owner/)).toBeTruthy();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });
});

describe("the edit-project panel: deleting the project", () => {
  it("deletes a workspace project on the relay, after a confirm that says what is kept", async () => {
    const controller = folderController();
    mount(orgEntry(), controller);

    fireEvent.click(screen.getByRole("button", { name: "delete project" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/No machine's folders are unregistered, and no file is touched\./)).toBeTruthy();
    expect(controller.deleteOrgProject).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete project" }));

    await waitFor(() => expect(controller.deleteOrgProject).toHaveBeenCalledWith("op-1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("disables the delete for a workspace member, with the reason on the control", () => {
    mount(orgEntry(), folderController(), "member");
    const button = screen.getByRole("button", { name: "delete project" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const why = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(why?.textContent).toMatch(/can delete it/);
  });

  it("reports a relay refusal as a permission, not as a missing project", async () => {
    const controller = folderController();
    controller.deleteOrgProject.mockRejectedValueOnce(new RelayOrgError("delete project", 401, { error: "unauthorized" }));
    mount(orgEntry(), controller);

    fireEvent.click(screen.getByRole("button", { name: "delete project" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete project" }));

    const alert = await screen.findByRole("alert", { name: "delete project error" });
    expect(alert.textContent).toMatch(/cadre was not deleted: Only this workspace's owner and admins/);
  });

  // An inferred folder is a project only until somebody registers it: there is nothing to delete.
  it("offers nothing to delete for a folder no project holds", () => {
    mount(inferredEntry());
    expect(screen.queryByRole("button", { name: "delete project" })).toBeNull();
  });

  /*
    A local project: its filed folders, then its root, each removal landed before the next, and then
    its name -- so a folder registered at that root later is not named after a project the user
    deleted. The panel then says the project has gone.
  */
  it("deletes a local project's folders and its name, and the panel says it has gone", async () => {
    resetWorkspacePage();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "m-1", name: "studio", capabilities: [], online: true, lastSeenAt: "" }]);
    const root = daemonProject("p-root", "m-1", "/work/root");
    const docs = daemonProject("p-docs", "m-1", "/work/docs", "p-root");
    store.getState().applyEvent({ type: "project.list.result", projects: [root, docs] });
    store.getState().renameLocalProject("m-1:p-root", "Cadre Platform");
    openProjectSettings({ entryKey: "p-root", projectName: "Cadre Platform" });
    const controller = folderController();
    // The daemon's answer: the removal lands in the roster, as `project.lifecycle{removed}` does.
    controller.removeDaemonProject.mockImplementation(async (projectId: string) => {
      const gone = [root, docs].find((project) => project.projectId === projectId)!;
      act(() => { store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project: gone }); });
    });
    render(
      <AppProvider value={{ store, controller }}>
        <ProjectSettingsPage route={getWorkspaceDialog() as ProjectSettingsRoute} />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "delete project" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Cadre Platform?" });
    expect(within(dialog).getByText(/Its 2 folders are removed from this machine's projects\./)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete project" }));

    expect(await screen.findByText(/Cadre Platform is no longer a project here/)).toBeTruthy();
    expect(controller.removeDaemonProject.mock.calls.map(([id]) => id)).toEqual(["p-docs", "p-root"]);
    expect(store.getState().localProjectNames).toEqual({});
  });
});

it("adds to this computer's binding, not to the machine selected in the sidebar", async () => {
  const entry = spannedEntry();
  const controller = folderController();
  const { store, view } = mount(entry, controller);
  store.getState().setOrgTree({
    workspaces: orgTree("owner").workspaces.map((workspace) => ({ ...workspace, projects: [entry.orgProject!] })),
  }, SERVER_ID);
  store.getState().setMachines([
    { machineId: "m-1", name: "this computer", capabilities: [], online: true, lastSeenAt: "" },
    { machineId: "m-2", name: "remote", capabilities: [], online: true, lastSeenAt: "" },
  ]);
  store.getState().setActiveMachineId("m-2");
  openProjectSettings({ entryKey: entry.key, projectName: entry.name, section: "folders" });
  view.rerender(
    <AppProvider value={{ store, controller }}>
      <ProjectSettingsPage route={getWorkspaceDialog() as ProjectSettingsRoute} />
    </AppProvider>,
  );
  expect(within(screen.getByRole("group", { name: "folders on remote" })).queryByRole("button")).toBeNull();
  expect(screen.queryByLabelText("project path")).toBeNull();
  act(() => {
    store.getState().setDaemonBindings([{ relayUrl: RELAY_URL, workspaceId: "w-1", machineId: "m-1" }]);
  });
  fireEvent.change(await screen.findByLabelText("project path"), { target: { value: "C:/work/local-docs" } });
  fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
  await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "C:/work/local-docs"));
  expect(controller.createCheckout).toHaveBeenCalledWith("op-1", expect.objectContaining({ machineId: "m-1" }));
});
