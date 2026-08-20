import type { OrgTree, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsButton } from "../MachineSettingsButton.js";
import { MachineSettingsModal } from "./MachineSettingsModal.js";

/**
 * Machine settings, from the gear down to the one route that registers a folder.
 *
 * The gear's own case is here rather than in a `MachineSettingsButton.test.tsx` of its own, because
 * "the gear opens the modal" and "the modal registers a folder" are one behaviour split across two
 * files, and a test that only proved the button changed state would not have caught the stub.
 */

function project(over: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    projectId: "p-1",
    machineId: "m-1",
    name: "cadre",
    path: "C:/work/cadre",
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
    ...over,
  } as ProjectInfo;
}

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    cwd: "D:/scratch/api",
    name: "",
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive",
    ...over,
  } as SessionSummary;
}

function stubController(over: Partial<Controller> = {}): Controller {
  return {
    removeProject: vi.fn(),
    addDaemonProject: vi.fn(async (machineId: string, path: string) => ({ projectId: "p-new", path })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-new" })),
    deleteCheckout: vi.fn(async () => {}),
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_m: string, path: string) => ({
      machineId: "m-1",
      path,
      parent: path === "/" ? null : "/",
      entries: [{ name: "alpha", path: `${path === "/" ? "" : path}/alpha`, isDir: true }],
    })),
    ...over,
  } as unknown as Controller;
}

function seed(options: { projects?: ProjectInfo[]; sessions?: SessionSummary[]; org?: OrgTree } = {}) {
  const store = createSessionStore();
  /*
    The roster, always. `ChatListModel.discovered` offers a folder only on a machine the roster names,
    because `project.add` has to have somewhere to go -- so a store with sessions and no machine
    reports nothing to register. That is not reachable from the product: this modal opens from a gear
    on a machine row, and those rows are built from the roster.
  */
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ]);
  if (options.projects) {
    store.getState().applyEvent({ type: "project.list.result", projects: options.projects });
  }
  if (options.sessions) {
    store.getState().applyEvent({ type: "session.list.result", sessions: options.sessions });
  }
  if (options.org) store.getState().setOrgTree(options.org);
  return store;
}

function renderModal(store: ReturnType<typeof createSessionStore>, controller: Controller) {
  return render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsModal open machineId="m-1" machineName="Studio" onClose={vi.fn()} />
    </AppProvider>,
  );
}

describe("MachineSettingsButton", () => {
  it("opens machine settings", async () => {
    const store = seed();
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <MachineSettingsButton machineId="m-1" name="Studio" />
      </AppProvider>,
    );
    const gear = screen.getByLabelText("settings for Studio") as HTMLButtonElement;
    // The stub this replaced rendered `disabled`, so the click below could not happen at all.
    expect(gear.disabled).toBe(false);
    await userEvent.click(gear);
    // The rail, not the section heading: "Local folders" is both, and asserting on the text alone
    // would match twice.
    expect(await screen.findByLabelText("machine settings sections")).toBeTruthy();
    expect(screen.getByText("The folders you work in on Studio.")).toBeTruthy();
  });
});

describe("MachineSettingsModal - local folders", () => {
  it("lists this machine's registered folders and nobody else's", () => {
    const store = seed({
      projects: [project(), project({ projectId: "p-2", machineId: "m-2", name: "elsewhere", path: "C:/other" })],
    });
    renderModal(store, stubController());
    expect(screen.getByText("C:/work/cadre")).toBeTruthy();
    expect(screen.queryByText("C:/other")).toBeNull();
  });

  it("removes a registered folder through the controller", async () => {
    const controller = stubController();
    renderModal(seed({ projects: [project()] }), controller);
    await userEvent.click(screen.getByLabelText("stop tracking C:/work/cadre"));
    expect(controller.removeProject).toHaveBeenCalledWith("p-1");
  });

  it("quick-adds a discovered folder and drops it from the discovered list", async () => {
    const controller = stubController();
    const store = seed({ sessions: [session()] });
    renderModal(store, controller);

    const add = screen.getByLabelText("register D:/scratch/api");
    await userEvent.click(add);
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "D:/scratch/api"));
    // The row disables only *its own* Add while that add is in flight, and re-enables when it
    // settles - so a second folder stays clickable throughout.
    await waitFor(() => expect((screen.getByLabelText("register D:/scratch/api") as HTMLButtonElement).disabled).toBe(false));

    // The list is a projection of the store, so the row leaves when the daemon confirms the project
    // rather than because the click removed it optimistically.
    // `act`, because this is a store write arriving from outside React - the same shape as the
    // `project.list.result` the daemon really sends once the add lands.
    act(() => {
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [project({ projectId: "p-new", name: "api", path: "D:/scratch/api" })],
      });
    });
    await waitFor(() => expect(screen.queryByLabelText("register D:/scratch/api")).toBeNull());
    expect(screen.getByText("Every folder with a session in it is already registered.")).toBeTruthy();
  });

  it("sends one registration when two routes reach the same folder at once", async () => {
    let release = () => {};
    const controller = stubController({
      addDaemonProject: vi.fn(async (_m: string, path: string) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { projectId: "p-new", path };
      }),
      // Browse lands on the very folder the Discovered row offers, which is how the two routes
      // collide: the row's Add is disabled while its own add is in flight, and Browse is not.
      browseRoots: vi.fn(async () => ({ home: "D:/scratch/api", roots: [{ name: "D:", path: "D:" }], separator: "/" })),
    } as unknown as Partial<Controller>);
    renderModal(seed({ sessions: [session()] }), controller);

    const add = () => screen.getByLabelText("register D:/scratch/api") as HTMLButtonElement;
    await userEvent.click(add());
    await waitFor(() => expect(add().disabled).toBe(true));

    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    release();
    await waitFor(() => expect(add().disabled).toBe(false));
    // Both claim-check against the same `allProjects` snapshot, so both would see `free`:
    // `addFolder` cannot catch this and the synchronous in-flight guard has to.
    expect(controller.addDaemonProject).toHaveBeenCalledTimes(1);
  });

  it("opens the path picker from Browse and registers what it returns", async () => {
    const controller = stubController();
    renderModal(seed(), controller);
    await userEvent.click(screen.getByText("Browse…"));
    // `PathPicker`, not a native dialog (D8): it browses the *machine* over the protocol.
    await waitFor(() => expect(controller.browseRoots).toHaveBeenCalledWith("m-1", { signal: expect.anything() }));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));
    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/home/u"));
  });

  it("says so rather than re-adding a folder that is already registered", async () => {
    const controller = stubController();
    // Same folder, spelled the other way: the guard compares through `normalizePath`.
    renderModal(seed({ projects: [project({ path: "/home/U/" })] }), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));
    expect(await screen.findByText("/home/u is already registered here.")).toBeTruthy();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("confirms before moving a folder another project holds, and cancelling sends nothing", async () => {
    const controller = stubController();
    const org = {
      workspaces: [
        {
          workspaceId: "ws-1",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [
            {
              projectId: "op-1",
              name: "api",
              createdAt: "2026-06-25T00:00:00.000Z",
              checkouts: [{ checkoutId: "co-1", machineId: "m-1", path: "/home/u", daemonProjectId: null }],
            },
          ],
        },
      ],
    } as unknown as OrgTree;
    renderModal(seed({ org }), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    expect(await screen.findByText("Move this folder?")).toBeTruthy();
    await userEvent.click(screen.getByText("Cancel"));
    // `waitFor` rather than a bare assertion: declining resolves the promise `addFolder` is parked
    // on, and the state it settles afterwards lands outside the click's own `act`.
    await waitFor(() => expect(screen.queryByText("Move this folder?")).toBeNull());
    expect(controller.deleteCheckout).not.toHaveBeenCalled();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });
});
