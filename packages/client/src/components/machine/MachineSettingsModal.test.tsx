import type { MachineModel, OrgTree, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsButton } from "../MachineSettingsButton.js";
import { MachineSettingsModal } from "./MachineSettingsModal.js";
import { stubPathTree } from "../../test-support/path-tree-stub.js";

/*
  The picker's tree is VS Code's `AsyncDataTree`, which renders zero rows under jsdom -- it is
  virtualized and jsdom has no layout. Only the widget is stood in for; the dialog around it, the
  `Select` button and the path it hands back are the real component, which is what these cases are
  about. See `test-support/path-tree-stub.ts`.
*/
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
    readMachineModels: vi.fn(async () => [] as MachineModel[]),
    writeMachineModels: vi.fn(async () => [] as MachineModel[]),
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

function seed(options: { projects?: ProjectInfo[]; sessions?: SessionSummary[]; org?: OrgTree; online?: boolean } = {}) {
  const store = createSessionStore();
  /*
    The roster, always. `ChatListModel.discovered` offers a folder only on a machine the roster names,
    because `project.add` has to have somewhere to go -- so a store with sessions and no machine
    reports nothing to register. That is not reachable from the product: this modal opens from a gear
    on a machine row, and those rows are built from the roster.
  */
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: options.online ?? true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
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

/** The same modal opened straight onto the Models page, which is what a caller's `initialSection` does. */
function renderModels(store: ReturnType<typeof createSessionStore>, controller: Controller) {
  return render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsModal open machineId="m-1" machineName="Studio" initialSection="models" onClose={vi.fn()} />
    </AppProvider>,
  );
}

function model(over: Partial<MachineModel> & Pick<MachineModel, "vendor" | "id">): MachineModel {
  return { label: over.id, source: "vendor", ...over };
}

/**
 * Claude with a harvested list and one id of the user's, gemini with only a custom id, codex with
 * nothing -- the three cases the section has to say different things about, in one fixture.
 */
const MODELS: MachineModel[] = [
  model({ vendor: "claude", id: "claude-opus-4", label: "Opus 4", description: "Most capable" }),
  model({ vendor: "claude", id: "claude-sonnet-4", label: "Sonnet 4" }),
  model({ vendor: "claude", id: "claude-next-preview", source: "custom" }),
  model({ vendor: "gemini", id: "gemini-3-pro", source: "custom" }),
];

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

  /*
    The silent no-op this section shipped with.

    `ProjectRegistry::add` resolves whatever it is handed to its **vcs root** and, when that root is
    already registered, answers with the project that holds it -- verified against a real daemon: an
    add of `<repo>/packages/client` comes back as `<repo>` with the *same* `projectId`. The store then
    writes that project over itself, so the Registered list cannot change, and the outcome used to be
    discarded, so nothing was said either. Browsing into any folder under a repo you already had gave
    a closed dialog, an unchanged list and silence.
  */
  it("says the folder belongs to a project already registered when the daemon resolves it there", async () => {
    const controller = stubController({
      // The daemon's answer for a subfolder of `C:/work/cadre`: the project that already holds it.
      addDaemonProject: vi.fn(async () => ({ projectId: "p-1", path: "C:/work/cadre" })),
    });
    renderModal(seed({ projects: [project()] }), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    expect(await screen.findByText("/home/u belongs to cadre (C:/work/cadre), which is already registered.")).toBeTruthy();
  });

  it("names the repository it registered when that is not the folder that was picked", async () => {
    const controller = stubController({
      // A repo root nothing holds yet: a real add, but not of the folder the user chose.
      addDaemonProject: vi.fn(async () => ({ projectId: "p-new", path: "/home/u/repo" })),
    });
    renderModal(seed(), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    expect(await screen.findByText("Registered repo (/home/u/repo), the repository that contains /home/u.")).toBeTruthy();
  });

  /*
    **Registering a folder in a workspace files it under a project, not just on the machine.**

    This section called `addFolder` with no `orgProject`, and `addFolder` short-circuits on exactly
    that -- so in a relay context the folder was registered with the daemon and *no checkout was ever
    created*. Three symptoms, one cause: it appeared in Registered immediately (the daemon's
    lifecycle event), it vanished on restart (the client rebuilds from the org tree, which had never
    heard of it), and no sessions attached (a mirrored session is matched to a project by its `cwd`
    against **checkout** paths).

    Which project is not a new decision: `DraftPanel` already files a spawn under
    `useChatListModel().active?.orgProject`, the entry the window is scoped to. Reading the same
    answer from the same place is what keeps this from becoming a second opinion about "the current
    project".
  */
  it("files the folder under the active org project, so it survives a restart", async () => {
    const controller = stubController();
    const org = {
      workspaces: [
        {
          workspaceId: "ws-1",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [
            { projectId: "op-1", name: "api", createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] },
          ],
        },
      ],
    } as unknown as OrgTree;
    renderModal(seed({ org }), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/home/u"));
    // The checkout is the half that was missing, and `daemonProjectId` is what links the two.
    await waitFor(() => expect(controller.createCheckout).toHaveBeenCalledWith("op-1", {
      machineId: "m-1",
      path: "/home/u",
      daemonProjectId: "p-new",
    }));
  });

  /** A local context has no org project to file under, and must keep behaving exactly as it did. */
  it("registers with the daemon alone when there is no workspace", async () => {
    const controller = stubController();
    renderModal(seed(), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    await waitFor(() => expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/home/u"));
    expect(controller.createCheckout).not.toHaveBeenCalled();
  });

  /*
    A folder the **active** project already holds is not a move, and must not ask.

    This used to prompt, because the section named no target project: `addFolder` saw a folder held
    by *some* org project and no project to compare it against, so every org claim looked like a
    collision. Now that the target is named, "already filed exactly where you are asking for it" is
    the no-op it always was.
  */
  it("says nothing and sends nothing when this project already holds the folder", async () => {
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
              checkouts: [{ checkoutId: "co-1", machineId: "m-1", path: "/home/u", daemonProjectId: "p-1" }],
            },
          ],
        },
      ],
    } as unknown as OrgTree;
    renderModal(seed({ org }), controller);
    await userEvent.click(screen.getByText("Browse…"));
    await screen.findByText("Browse m-1");
    await userEvent.click(screen.getByText("Select"));

    await waitFor(() => expect(screen.queryByText("Move this folder?")).toBeNull());
    expect(controller.createCheckout).not.toHaveBeenCalled();
    expect(controller.deleteCheckout).not.toHaveBeenCalled();
  });

  it("confirms before moving a folder another project holds, and cancelling sends nothing", async () => {
    const controller = stubController();
    // Two projects: the one this window is on, and the one that actually holds the folder. The
    // holder has to be a *different* project for this to be a move at all.
    const org = {
      workspaces: [
        {
          workspaceId: "ws-1",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [
            { projectId: "op-1", name: "api", createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] },
            {
              projectId: "op-2",
              name: "web",
              createdAt: "2026-06-25T00:00:01.000Z",
              checkouts: [{ checkoutId: "co-2", machineId: "m-1", path: "/home/u", daemonProjectId: null }],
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

/**
 * The Models section: the second page design 2026-08-21 §3.4 asks for, and the only route to a custom
 * model id anywhere in the product.
 *
 * Every case below reads the list through the controller rather than off the machine roster, because
 * that is what the component does -- the roster's copy arrives once per connection and would not move
 * after a write, so the surface doing the editing cannot be the one reading a boot-time snapshot.
 */
describe("MachineSettingsModal - models", () => {
  it("offers the Models page from the rail", async () => {
    renderModal(seed(), stubController({ readMachineModels: vi.fn(async () => MODELS) }));
    const rail = screen.getByLabelText("machine settings sections");
    await userEvent.click(screen.getByText((_text, node) => node?.parentElement === rail && node.textContent === "Models"));
    expect(await screen.findByText("The models Studio can start each agent with.")).toBeTruthy();
  });

  it("shows the vendor's list read-only and badged, beside the ids the user added", async () => {
    renderModels(seed(), stubController({ readMachineModels: vi.fn(async () => MODELS) }));
    expect(await screen.findByText("Opus 4")).toBeTruthy();
    expect(screen.getByText("Most capable")).toBeTruthy();
    // Two vendor rows for claude, each saying where it came from - and no Remove on either, because
    // the row is the vendor's statement rather than a setting.
    expect(screen.getAllByText("from Claude")).toHaveLength(2);
    // *Every* vendor row, not just the first: an implementation that made the second one removable
    // would otherwise pass a test called "read-only". (Raised by an independent review.)
    for (const id of ["claude-opus-4", "claude-sonnet-4"]) {
      expect(screen.queryByLabelText(`remove ${id} from Claude`)).toBeNull();
    }
    // The custom one is removable, and is *not* promoted to the vendor list.
    expect(screen.getByLabelText("remove claude-next-preview from Claude")).toBeTruthy();
  });

  it("names each vendor's Add control distinctly", async () => {
    renderModels(seed(), stubController({ readMachineModels: vi.fn(async () => MODELS) }));
    // Three buttons all reading "Add". Without a per-vendor accessible name a screen reader's button
    // list holds three indistinguishable controls, and nothing says which agent each one adds to.
    const names = (await screen.findAllByText("Add")).map((node) => node.closest("button")?.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(3);
    expect(names).toContain("add the Gemini model id");
  });

  it("says a vendor has harvested nothing yet rather than showing an empty list as a fact", async () => {
    renderModels(seed(), stubController({ readMachineModels: vi.fn(async () => MODELS) }));
    // Codex is in the fixture's answer not at all. Absent is "not harvested yet", never "runs no
    // models": the list comes from a real session's `initialize` reply, so a machine that has not
    // started codex has nothing to say about it.
    expect(await screen.findByText(/Nothing harvested yet\. Codex reports its models/)).toBeTruthy();
  });

  it("says Gemini's list can never be read, not that it has not been read yet", async () => {
    renderModels(seed(), stubController({ readMachineModels: vi.fn(async () => MODELS) }));
    expect(await screen.findByText(/CADRE cannot read Gemini's model list/)).toBeTruthy();
    // The other sentence would promise a list that will never arrive and send the reader off to start
    // a session instead of adding an id.
    expect(screen.queryByText(/Nothing harvested yet\. Gemini/)).toBeNull();
    // And the custom id it does have is listed, because that is the only route to a gemini model.
    expect(screen.getByLabelText("remove gemini-3-pro from Gemini")).toBeTruthy();
  });

  it("adds an id by sending the whole list for that vendor", async () => {
    const controller = stubController({
      readMachineModels: vi.fn(async () => MODELS),
      writeMachineModels: vi.fn(async () => [...MODELS, model({ vendor: "claude", id: "claude-next-2", source: "custom" })]),
    });
    renderModels(seed(), controller);
    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "claude-next-2");
    // By accessible name, not by position: all three buttons read "Add", and the label is what tells
    // them apart for a screen reader and for this test alike.
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    // The existing custom id travels with the new one: the command replaces, so sending only the new
    // one would delete the old.
    await waitFor(() =>
      expect(controller.writeMachineModels).toHaveBeenCalledWith("m-1", "claude", ["claude-next-preview", "claude-next-2"]),
    );
    // Rendered from the daemon's answer rather than from what was sent.
    expect(await screen.findByLabelText("remove claude-next-2 from Claude")).toBeTruthy();
  });

  it("removes an id by sending the list without it", async () => {
    const controller = stubController({
      readMachineModels: vi.fn(async () => [
        ...MODELS,
        model({ vendor: "claude", id: "claude-keep", source: "custom" }),
      ]),
      writeMachineModels: vi.fn(async () => MODELS),
    });
    renderModels(seed(), controller);
    await userEvent.click(await screen.findByLabelText("remove claude-next-preview from Claude"));
    await waitFor(() => expect(controller.writeMachineModels).toHaveBeenCalledWith("m-1", "claude", ["claude-keep"]));
  });

  it("says so rather than re-adding an id that is already listed", async () => {
    const controller = stubController({ readMachineModels: vi.fn(async () => MODELS) });
    renderModels(seed(), controller);
    // The *vendor's* id, not the custom one: the daemon drops a custom id the vendor reported, so
    // sending it would look like a change that silently did nothing.
    await userEvent.type(await screen.findByLabelText("add a Claude model id"), "claude-opus-4");
    // By accessible name, not by position: all three buttons read "Add", and the label is what tells
    // them apart for a screen reader and for this test alike.
    await userEvent.click(screen.getByLabelText("add the Claude model id"));
    expect(await screen.findByText("claude-opus-4 is already listed for Claude.")).toBeTruthy();
    expect(controller.writeMachineModels).not.toHaveBeenCalled();
  });

  it("reports a read that failed, and re-reads on retry", async () => {
    const readMachineModels = vi
      .fn<[string], Promise<MachineModel[]>>()
      .mockRejectedValueOnce(new Error("machine.models.read m-1 timeout"))
      .mockResolvedValueOnce(MODELS);
    renderModels(seed(), stubController({ readMachineModels } as unknown as Partial<Controller>));
    expect(await screen.findByText(/machine\.models\.read m-1 timeout/)).toBeTruthy();
    // The hint is the likeliest cause and the one the timeout cannot distinguish itself: a daemon
    // older than the command answers nothing at all.
    expect(screen.getByText(/A daemon older than this feature does not answer/)).toBeTruthy();
    await userEvent.click(screen.getByText("Try again"));
    expect(await screen.findByText("Opus 4")).toBeTruthy();
    expect(readMachineModels).toHaveBeenCalledTimes(2);
  });

  it("reports a write that failed and keeps the list it had", async () => {
    const controller = stubController({
      readMachineModels: vi.fn(async () => MODELS),
      writeMachineModels: vi.fn(async () => { throw new Error("owner role is required"); }),
    });
    renderModels(seed(), controller);
    await userEvent.click(await screen.findByLabelText("remove claude-next-preview from Claude"));
    expect(await screen.findByText("The change was not saved: owner role is required")).toBeTruthy();
    // Not optimistic: the row is still there, because the daemon never confirmed it was gone.
    expect(screen.getByLabelText("remove claude-next-preview from Claude")).toBeTruthy();
  });

  it("does not read an offline machine, and says why", async () => {
    const controller = stubController({ readMachineModels: vi.fn(async () => MODELS) });
    renderModels(seed({ online: false }), controller);
    expect(await screen.findByText("Studio is offline, so its model list cannot be read or changed.")).toBeTruthy();
    // Nothing to ask and nothing to write to. A read would only spend the full timeout to say so.
    expect(controller.readMachineModels).not.toHaveBeenCalled();
  });
});
